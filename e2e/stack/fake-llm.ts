// Fake OpenAI-compatible endpoint used by the API's "design with AI" feature.
//   node --import tsx stack/fake-llm.ts <port>
// POST /v1/chat/completions answers with N valid store designs; GET /__requests lists what the API sent, POST /__reset clears it.
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 3304);

const base = {
  version: 1,
  density: 'comfortable',
  sections: ['featured', 'about', 'contact'],
  about: 'Importamos direto do Paraguai e enviamos para todo o Brasil.',
  benefits: [{ title: 'Envio para o Brasil', text: 'Rastreio informado pela loja' }],
};

const designs = [
  {
    name: 'Noite elétrica',
    rationale: 'Fundo escuro e destaque azul para uma vitrine de eletrônicos.',
    theme: {
      ...base,
      palette: { primary: '#2563eb', accent: '#f59e0b', background: '#0f172a', surface: '#1e293b', text: '#f8fafc', muted: '#cbd5e1' },
      fontPair: 'tech',
      radius: 'sm',
      layout: { header: 'left', hero: 'banner', grid: 'grid-4', card: 'bordered', footer: 'columns' },
      hero: { headline: 'Eletrônicos importados', subheadline: 'Tecnologia com envio para todo o Brasil', ctaLabel: 'Ver produtos' },
    },
  },
  {
    name: 'Linho claro',
    rationale: 'Tons quentes e tipografia clássica para um visual acolhedor.',
    theme: {
      ...base,
      palette: { primary: '#9a3412', accent: null, background: '#fffaf5', surface: '#ffffff', text: '#292524', muted: '#57534e' },
      fontPair: 'classic-serif',
      radius: 'lg',
      layout: { header: 'centered', hero: 'centered', grid: 'grid-3', card: 'shadow', footer: 'simple' },
      hero: { headline: 'Seleção da semana', subheadline: null, ctaLabel: 'Comprar agora' },
    },
  },
  {
    name: 'Verde vivo',
    rationale: 'Cores vibrantes e cantos arredondados para um público jovem.',
    theme: {
      ...base,
      palette: { primary: '#047857', accent: '#db2777', background: '#ffffff', surface: '#f0fdf4', text: '#052e16', muted: '#3f6212' },
      fontPair: 'rounded',
      radius: 'full',
      layout: { header: 'minimal', hero: 'split', grid: 'grid-2', card: 'flat', footer: 'simple' },
      hero: { headline: 'Novidades que chegam todo mês', subheadline: 'Produtos selecionados', ctaLabel: 'Explorar' },
    },
  },
];

const requests: unknown[] = [];

function readBody(request: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const send = (response: import('node:http').ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (request.method === 'GET' && url.pathname === '/__requests') return send(response, 200, requests);
  if (request.method === 'POST' && url.pathname === '/__reset') {
    requests.length = 0;
    return send(response, 200, { ok: true });
  }
  if (request.method === 'GET' && url.pathname === '/health') return send(response, 200, { ok: true });

  if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const raw = await readBody(request);
    const parsed = JSON.parse(raw || '{}') as { messages?: { role: string; content: unknown }[] };
    requests.push({ authorization: request.headers.authorization ?? null, body: parsed });
    const user = parsed.messages?.find((message) => message.role === 'user');
    const text = JSON.stringify(user?.content ?? '');
    const count = Math.min(Math.max(Number(/Return exactly (\d+) suggestion/.exec(text)?.[1] ?? 3), 1), 3);
    const content = JSON.stringify({ suggestions: designs.slice(0, count) });
    return send(response, 200, { id: 'chatcmpl-e2e', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  }
  send(response, 404, { error: { message: 'not found' } });
}).listen(port, () => console.log(`fake LLM on ${port}`));
