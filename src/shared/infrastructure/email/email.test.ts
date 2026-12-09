import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import nodemailer, { type Transporter } from 'nodemailer';
import type { EmailMessage } from '../../application/email-sender.port';
import { FailoverEmailSender } from './failover-email-sender';
import { buildSmtpConfigs, parseProviderOrder } from './provider-config';
import { SmtpEmailProvider, safeHeaders, type EmailProvider } from './smtp-provider';

const message: EmailMessage = { to: 'maria@example.com', subject: 'Olá', html: '<p>oi</p>', text: 'oi' };

describe('buildSmtpConfigs', () => {
  const all = {
    BREVO_SMTP_USER: 'b-user', BREVO_SMTP_PASS: 'b-pass',
    MAILJET_API_KEY: 'mj-key', MAILJET_SECRET_KEY: 'mj-secret',
    RESEND_API_KEY: 're_123',
    SENDPULSE_SMTP_USER: 'sp-user', SENDPULSE_SMTP_PASS: 'sp-pass',
    SMTP_HOST: 'smtp.company.com', SMTP_USER: 'u', SMTP_PASS: 'p',
  };

  it('follows the default failover order and maps each provider to its SMTP settings', () => {
    const configs = buildSmtpConfigs(all);
    assert.deepEqual(configs.map((c) => c.name), ['brevo', 'mailjet', 'resend', 'sendpulse', 'smtp']);
    assert.deepEqual(configs[0], { name: 'brevo', host: 'smtp-relay.brevo.com', port: 587, secure: false, user: 'b-user', pass: 'b-pass' });
    assert.deepEqual(configs[1], { name: 'mailjet', host: 'in-v3.mailjet.com', port: 587, secure: false, user: 'mj-key', pass: 'mj-secret' });
    assert.deepEqual(configs[2], { name: 'resend', host: 'smtp.resend.com', port: 465, secure: true, user: 'resend', pass: 're_123' });
    assert.deepEqual(configs[3], { name: 'sendpulse', host: 'smtp.sendpulse.com', port: 465, secure: true, user: 'sp-user', pass: 'sp-pass' });
    assert.deepEqual(configs[4], { name: 'smtp', host: 'smtp.company.com', port: 587, secure: false, user: 'u', pass: 'p' });
  });

  it('skips providers without credentials, so any subset can be enabled', () => {
    assert.deepEqual(buildSmtpConfigs({}), []);
    assert.deepEqual(buildSmtpConfigs({ RESEND_API_KEY: 're_1', BREVO_SMTP_USER: 'only-user' }).map((c) => c.name), ['resend']);
  });

  it('honors a custom order, drops duplicates and ignores providers left out', () => {
    assert.deepEqual(buildSmtpConfigs({ ...all, EMAIL_PROVIDERS: 'resend, brevo,resend' }).map((c) => c.name), ['resend', 'brevo']);
    assert.deepEqual(parseProviderOrder(' '), ['brevo', 'mailjet', 'resend', 'sendpulse', 'smtp']);
  });

  it('rejects unknown providers and bad ports', () => {
    assert.throws(() => parseProviderOrder('brevo,sendgrid'), /sendgrid/);
    assert.throws(() => buildSmtpConfigs({ BREVO_SMTP_USER: 'u', BREVO_SMTP_PASS: 'p', BREVO_SMTP_PORT: 'abc' }), /BREVO_SMTP_PORT/);
    assert.throws(() => buildSmtpConfigs({ BREVO_SMTP_USER: 'u', BREVO_SMTP_PASS: 'p', BREVO_SMTP_PORT: '70000' }), /BREVO_SMTP_PORT/);
  });

  it('infers TLS for the generic SMTP server from the port unless told otherwise', () => {
    const smtp = (extra: object) => buildSmtpConfigs({ SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p', ...extra })[0]!;
    assert.equal(smtp({ SMTP_PORT: '465' }).secure, true);
    assert.equal(smtp({ SMTP_PORT: '587' }).secure, false);
    assert.equal(smtp({ SMTP_PORT: '2525', SMTP_SECURE: 'true' }).secure, true);
    assert.equal(smtp({ SMTP_PORT: '465', SMTP_SECURE: 'false' }).secure, false);
  });
});

describe('SmtpEmailProvider', () => {
  function provider(defaults = { from: 'loja@example.com', fromName: 'Loja Foz', replyTo: 'suporte@example.com' }) {
    let captured: any;
    const real = nodemailer.createTransport({ jsonTransport: true });
    const transport = {
      sendMail: async (options: any) => {
        const info = await real.sendMail(options);
        captured = JSON.parse(info.message);
        return info;
      },
    } as unknown as Transporter;
    const smtp = new SmtpEmailProvider({ name: 'brevo', host: 'h', port: 587, secure: false, user: 'u', pass: 'p' }, defaults, () => transport);
    return { smtp, captured: () => captured };
  }

  it('sends from the verified address with the configured name and reply-to', async () => {
    const { smtp, captured } = provider();
    await smtp.send(message);
    assert.deepEqual(captured().from, { address: 'loja@example.com', name: 'Loja Foz' });
    assert.deepEqual(captured().to, [{ address: 'maria@example.com', name: '' }]);
    assert.deepEqual(captured().replyTo, [{ address: 'suporte@example.com', name: '' }]);
    assert.equal(captured().subject, 'Olá');
    assert.equal(captured().html, '<p>oi</p>');
    assert.equal(captured().text, 'oi');
  });

  it('lets a message override the sender name and reply-to', async () => {
    const { smtp, captured } = provider();
    await smtp.send({ ...message, fromName: 'Outra Loja', replyTo: 'vendas@example.com' });
    assert.equal(captured().from.name, 'Outra Loja');
    assert.equal(captured().replyTo[0].address, 'vendas@example.com');
  });

  it('cannot be tricked into header injection through subject, name or headers', async () => {
    const { smtp, captured } = provider();
    await smtp.send({ ...message, subject: 'Oi\r\nBcc: attacker@evil.com', fromName: 'X\r\nBcc: a@b.co', headers: { 'List-Unsubscribe': '<https://x.com/u>\r\nBcc: z@z.zz', Bcc: 'attacker@evil.com', 'X-Bad Name': 'v' } });
    const raw = JSON.stringify(captured());
    assert.ok(!/attacker@evil\.com/.test(raw.replace(/\\r\\n/g, '')) || !captured().bcc, 'no Bcc recipient');
    assert.equal(captured().bcc, undefined);
    assert.ok(!captured().subject.includes('\n'));
    assert.ok(captured().headers['List-Unsubscribe'] && !captured().headers['List-Unsubscribe'].includes('\n'));
    assert.equal(captured().headers.Bcc, undefined);
    assert.equal(captured().headers['X-Bad Name'], undefined);
  });

  it('filters forbidden headers', () => {
    assert.deepEqual(safeHeaders({ 'List-Unsubscribe': '<mailto:u@x.com>', To: 'a@b.co', 'reply-to': 'a@b.co' }), { 'List-Unsubscribe': '<mailto:u@x.com>' });
    assert.equal(safeHeaders({ Bcc: 'a@b.co' }), undefined);
    assert.equal(safeHeaders(undefined), undefined);
  });
});

describe('real SMTP delivery (local server)', () => {
  interface Delivery { user: string; from: string; rcpts: string[]; data: string }

  // A minimal SMTP server: EHLO, AUTH PLAIN, MAIL, RCPT, DATA, QUIT
  function smtpServer(credentials: { user: string; pass: string }) {
    const deliveries: Delivery[] = [];
    const server: Server = createServer((socket: Socket) => {
      let buffer = '';
      let current: Delivery = { user: '', from: '', rcpts: [], data: '' };
      let inData = false;
      socket.write('220 localhost ESMTP ready\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (;;) {
          if (inData) {
            const end = buffer.indexOf('\r\n.\r\n');
            if (end === -1) return;
            current.data = buffer.slice(0, end);
            buffer = buffer.slice(end + 5);
            inData = false;
            deliveries.push(current);
            current = { ...current, from: '', rcpts: [], data: '' };
            socket.write('250 queued\r\n');
            continue;
          }
          const lineEnd = buffer.indexOf('\r\n');
          if (lineEnd === -1) return;
          const line = buffer.slice(0, lineEnd);
          buffer = buffer.slice(lineEnd + 2);
          const [command = '', arg = ''] = [line.split(' ')[0]!.toUpperCase(), line.slice(line.indexOf(' ') + 1)];
          if (command === 'EHLO' || command === 'HELO') socket.write('250-localhost\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
          else if (command === 'AUTH') {
            const [, token = ''] = line.split(' ').slice(1);
            const [, user = '', pass = ''] = Buffer.from(token, 'base64').toString('utf8').split('\0');
            if (user === credentials.user && pass === credentials.pass) { current.user = user; socket.write('235 authenticated\r\n'); }
            else socket.write('535 bad credentials\r\n');
          } else if (command === 'MAIL') { current.from = arg; socket.write('250 ok\r\n'); }
          else if (command === 'RCPT') { current.rcpts.push(arg); socket.write('250 ok\r\n'); }
          else if (command === 'DATA') { inData = true; socket.write('354 go ahead\r\n'); }
          else if (command === 'QUIT') { socket.end('221 bye\r\n'); return; }
          else socket.write('250 ok\r\n');
        }
      });
      socket.on('error', () => undefined);
    });
    return { server, deliveries };
  }

  const credentials = { user: 'smtp-user', pass: 'smtp-pass' };
  const good = smtpServer(credentials);
  let port = 0;
  before(async () => {
    await new Promise<void>((resolve) => good.server.listen(0, '127.0.0.1', resolve));
    port = (good.server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((resolve) => good.server.close(() => resolve())));

  const defaults = { from: 'loja@example.com', fromName: 'Loja Foz', replyTo: 'suporte@example.com' };
  const config = (name: 'brevo' | 'smtp', over: Partial<{ port: number; pass: string }> = {}) =>
    ({ name, host: '127.0.0.1', port, secure: false, user: credentials.user, pass: credentials.pass, ...over });

  it('delivers a multipart message through nodemailer with SMTP authentication', async () => {
    const sender = new FailoverEmailSender([new SmtpEmailProvider(config('smtp'), defaults)], () => undefined);
    const result = await sender.send({ to: 'maria@example.com', subject: 'Pedido 123 recebido', html: '<p>Obrigado!</p>', text: 'Obrigado!', headers: { 'List-Unsubscribe': '<https://x.com/u>' } });
    assert.deepEqual(result, { success: true, provider: 'smtp' });

    const delivery = good.deliveries.at(-1)!;
    assert.equal(delivery.user, 'smtp-user');
    assert.match(delivery.from, /<loja@example\.com>/);
    assert.deepEqual(delivery.rcpts.map((r) => r.replace(/^TO:\s*/i, '')), ['<maria@example.com>']);
    assert.match(delivery.data, /From: "?Loja Foz"? <loja@example\.com>/);
    assert.match(delivery.data, /Reply-To: suporte@example\.com/);
    assert.match(delivery.data, /Subject: Pedido 123 recebido/);
    assert.match(delivery.data, /List-Unsubscribe: <https:\/\/x\.com\/u>/);
    assert.match(delivery.data, /multipart\/alternative/);
    assert.match(delivery.data, /text\/plain/);
    assert.match(delivery.data, /text\/html/);
  });

  it('fails over from a provider that refuses the connection or the credentials to one that works', async () => {
    const logs: string[] = [];
    const sender = new FailoverEmailSender(
      [
        new SmtpEmailProvider(config('brevo', { port: 1 }), defaults), // nothing listens here
        new SmtpEmailProvider(config('smtp'), defaults),
      ],
      (message) => logs.push(message),
    );
    const before = good.deliveries.length;
    assert.deepEqual(await sender.send({ ...message, to: 'joao@example.com' }), { success: true, provider: 'smtp' });
    assert.equal(good.deliveries.length, before + 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /brevo failed/);
    assert.ok(!logs[0]!.includes('joao@example.com'));
  });

  it('reports every provider failing, including rejected credentials, without throwing', async () => {
    const sender = new FailoverEmailSender(
      [new SmtpEmailProvider(config('brevo', { port: 1 }), defaults), new SmtpEmailProvider(config('smtp', { pass: 'wrong' }), defaults)],
      () => undefined,
    );
    const result = await sender.send(message);
    assert.equal(result.success, false);
    assert.equal(result.provider, 'none');
    assert.match(result.error ?? '', /brevo, smtp/);
  });
});

describe('FailoverEmailSender', () => {
  const fake = (name: string, behavior: 'ok' | 'fail', calls: string[]): EmailProvider => ({
    name,
    send: async () => {
      calls.push(name);
      if (behavior === 'fail') throw new Error(`${name} is down for maria@example.com`);
    },
  });

  it('uses the first provider that works and stops there', async () => {
    const calls: string[] = [];
    const sender = new FailoverEmailSender([fake('brevo', 'ok', calls), fake('mailjet', 'ok', calls)], () => undefined);
    assert.deepEqual(await sender.send(message), { success: true, provider: 'brevo' });
    assert.deepEqual(calls, ['brevo']);
  });

  it('fails over in order and reports which provider delivered', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const sender = new FailoverEmailSender([fake('brevo', 'fail', calls), fake('mailjet', 'fail', calls), fake('resend', 'ok', calls)], (m) => logs.push(m));
    assert.deepEqual(await sender.send(message), { success: true, provider: 'resend' });
    assert.deepEqual(calls, ['brevo', 'mailjet', 'resend']);
    assert.equal(logs.length, 2);
  });

  it('puts a recently failed provider last, and retries it after the cool-down', async () => {
    const calls: string[] = [];
    let now = 0;
    const sender = new FailoverEmailSender([fake('brevo', 'fail', calls), fake('resend', 'ok', calls)], () => undefined, () => now, 60_000);
    await sender.send(message);
    calls.length = 0;
    now = 10_000;
    await sender.send(message);
    assert.deepEqual(calls, ['resend'], 'the broken provider is not tried first again');
    calls.length = 0;
    now = 120_000;
    await sender.send(message);
    assert.deepEqual(calls, ['brevo', 'resend'], 'after the cool-down it gets another chance');
  });

  it('still tries recently failed providers when they are all that is left', async () => {
    const calls: string[] = [];
    const sender = new FailoverEmailSender([fake('brevo', 'fail', calls)], () => undefined);
    await sender.send(message);
    await sender.send(message);
    assert.deepEqual(calls, ['brevo', 'brevo']);
  });

  it('reports failure instead of throwing when every provider fails or none is configured', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const failing = new FailoverEmailSender([fake('brevo', 'fail', calls), fake('resend', 'fail', calls)], (m) => logs.push(m));
    const result = await failing.send(message);
    assert.equal(result.success, false);
    assert.equal(result.provider, 'none');
    assert.match(result.error ?? '', /brevo, resend/);

    assert.deepEqual(await new FailoverEmailSender([], () => undefined).send(message), { success: false, provider: 'none', error: 'no e-mail provider is configured' });
  });

  it('rejects invalid or excessive recipients before contacting any provider', async () => {
    const calls: string[] = [];
    const sender = new FailoverEmailSender([fake('brevo', 'ok', calls)], () => undefined);
    for (const to of ['nope', 'a@b', 'a@b.co, c@d.co', 'x@y.zz\r\nBcc: z@z.zz', [], Array.from({ length: 21 }, (_, i) => `u${i}@example.com`)]) {
      assert.equal((await sender.send({ ...message, to })).success, false, JSON.stringify(to).slice(0, 40));
    }
    assert.deepEqual(calls, []);
    assert.equal((await sender.send({ ...message, to: ['a@example.com', 'b@example.com'] })).success, true);
  });
});
