// Fake SMTP server + HTTP inbox: the e-mail sink of the e2e stack.
//   node --import tsx stack/fake-smtp.ts <smtpPort> <httpPort> <user> <pass>
// The API is pointed at it with SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS (EMAIL_PROVIDERS=smtp). It speaks just enough SMTP
// (EHLO, AUTH PLAIN/LOGIN, MAIL, RCPT, DATA, QUIT), keeps every message and serves them on
// GET /__messages[?to=<address>] (decoded: from, to, subject, replyTo, text, html), POST /__reset.
import { createServer as createHttpServer } from 'node:http';
import { createServer, type Socket } from 'node:net';

const [smtpPortArg, httpPortArg, user = 'smtp-user', pass = 'smtp-pass'] = process.argv.slice(2);
const smtpPort = Number(smtpPortArg ?? 3308);
const httpPort = Number(httpPortArg ?? 3309);

interface Message {
  receivedAt: string;
  envelopeFrom: string;
  envelopeTo: string[];
  from: string;
  to: string;
  subject: string;
  replyTo: string | null;
  headers: Record<string, string>;
  text: string;
  html: string;
}

const messages: Message[] = [];

function decodeQuotedPrintable(input: string): Buffer {
  const bytes: number[] = [];
  const text = input.replace(/=\r?\n/g, '');
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(index + 1, index + 3))) {
      bytes.push(Number.parseInt(text.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(...Buffer.from(char, 'utf8'));
    }
  }
  return Buffer.from(bytes);
}

function decodeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_match, _charset: string, encoding: string, payload: string) =>
      encoding.toUpperCase() === 'B' ? Buffer.from(payload, 'base64').toString('utf8') : decodeQuotedPrintable(payload.replace(/_/g, ' ')).toString('utf8'),
    );
}

function splitMessage(raw: string): { headers: Record<string, string>; body: string } {
  const separator = raw.search(/\r?\n\r?\n/);
  const head = separator === -1 ? raw : raw.slice(0, separator);
  const body = separator === -1 ? '' : raw.slice(separator).replace(/^\r?\n\r?\n/, '');
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { headers, body };
}

function collectParts(raw: string, into: { text: string; html: string }): void {
  const { headers, body } = splitMessage(raw);
  const type = headers['content-type'] ?? 'text/plain';
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (/^multipart\//i.test(type) && boundary) {
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith('--')) break;
      collectParts(part.replace(/^\r?\n/, ''), into);
    }
    return;
  }
  const encoding = (headers['content-transfer-encoding'] ?? '').toLowerCase();
  const bytes = encoding === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : encoding === 'quoted-printable' ? decodeQuotedPrintable(body) : Buffer.from(body, 'utf8');
  const decoded = bytes.toString('utf8');
  if (/^text\/html/i.test(type)) into.html += decoded;
  else if (/^text\/plain/i.test(type)) into.text += decoded;
}

function parseMessage(raw: string, envelopeFrom: string, envelopeTo: string[]): Message {
  const { headers } = splitMessage(raw);
  const content = { text: '', html: '' };
  collectParts(raw, content);
  return {
    receivedAt: new Date().toISOString(),
    envelopeFrom,
    envelopeTo,
    from: decodeWords(headers.from ?? ''),
    to: decodeWords(headers.to ?? ''),
    subject: decodeWords(headers.subject ?? ''),
    replyTo: headers['reply-to'] ? decodeWords(headers['reply-to']) : null,
    headers,
    ...content,
  };
}

createServer((socket: Socket) => {
  let buffer = '';
  let from = '';
  let rcpts: string[] = [];
  let inData = false;
  let authStep: 'user' | 'pass' | null = null;
  socket.write('220 e2e-sink ESMTP ready\r\n');
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      if (inData) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end === -1) return;
        const raw = buffer.slice(0, end).replace(/\r\n\.\./g, '\r\n.');
        buffer = buffer.slice(end + 5);
        inData = false;
        messages.push(parseMessage(raw, from, rcpts));
        from = '';
        rcpts = [];
        socket.write('250 queued\r\n');
        continue;
      }
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd === -1) return;
      const line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(lineEnd + 2);

      if (authStep === 'user') {
        authStep = 'pass';
        socket.write(`334 ${Buffer.from('Password:').toString('base64')}\r\n`);
        continue;
      }
      if (authStep === 'pass') {
        authStep = null;
        socket.write(Buffer.from(line, 'base64').toString('utf8') === pass ? '235 ok\r\n' : '535 bad credentials\r\n');
        continue;
      }

      const command = line.split(' ')[0]!.toUpperCase();
      const argument = line.slice(command.length + 1);
      if (command === 'EHLO' || command === 'HELO') socket.write('250-e2e-sink\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
      else if (command === 'AUTH') {
        const [mechanism = '', token = ''] = argument.split(' ');
        if (mechanism.toUpperCase() === 'LOGIN' && !token) {
          authStep = 'user';
          socket.write(`334 ${Buffer.from('Username:').toString('base64')}\r\n`);
        } else {
          const [, name = '', secret = ''] = Buffer.from(token, 'base64').toString('utf8').split('\0');
          socket.write(name === user && secret === pass ? '235 ok\r\n' : '535 bad credentials\r\n');
        }
      } else if (command === 'MAIL') {
        from = argument;
        socket.write('250 ok\r\n');
      } else if (command === 'RCPT') {
        rcpts.push(argument.replace(/^TO:\s*<?|>?\s*$/gi, ''));
        socket.write('250 ok\r\n');
      } else if (command === 'DATA') {
        inData = true;
        socket.write('354 go ahead\r\n');
      } else if (command === 'QUIT') {
        socket.end('221 bye\r\n');
        return;
      } else socket.write('250 ok\r\n');
    }
  });
  socket.on('error', () => undefined);
}).listen(smtpPort, () => console.log(`fake SMTP on ${smtpPort}`));

createHttpServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const json = (body: unknown) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  if (url.pathname === '/health') return json({ ok: true });
  if (request.method === 'POST' && url.pathname === '/__reset') {
    messages.length = 0;
    return json({ ok: true });
  }
  if (url.pathname === '/__messages') {
    const to = url.searchParams.get('to')?.toLowerCase();
    return json(to ? messages.filter((message) => message.envelopeTo.some((address) => address.toLowerCase() === to)) : messages);
  }
  response.writeHead(404);
  response.end();
}).listen(httpPort, () => console.log(`fake SMTP inbox on ${httpPort}`));
