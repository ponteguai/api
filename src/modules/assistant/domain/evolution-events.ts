import { phoneFromJid } from './phone';

export type EvolutionEvent =
  | {
      kind: 'message';
      providerMessageId: string;
      contactPhone: string;
      contactName: string | null;
      /** null for media without a caption, stickers, audio, etc. */
      text: string | null;
    }
  | { kind: 'connection'; state: 'open' | 'connecting' | 'close' }
  | { kind: 'ignored' };

export const MAX_INBOUND_TEXT = 2000;

const IGNORED: EvolutionEvent = { kind: 'ignored' };

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);

function extractText(message: Record<string, unknown>): string | null {
  const candidates = [
    message.conversation,
    record(message.extendedTextMessage).text,
    record(message.imageMessage).caption,
    record(message.videoMessage).caption,
    record(message.documentMessage).caption,
  ];
  for (const candidate of candidates) {
    const text = str(candidate);
    if (text) return text.trim().slice(0, MAX_INBOUND_TEXT);
  }
  return null;
}

/**
 * Interprets an Evolution API webhook delivery. Only direct, incoming, non-system messages
 * and connection updates matter; groups, broadcasts, own messages, reactions and protocol noise are ignored.
 */
export function parseEvolutionEvent(payload: unknown): EvolutionEvent {
  const body = record(payload);
  const event = (str(body.event) ?? '').toLowerCase().replace(/_/g, '.');
  const data = record(body.data);

  if (event === 'connection.update') {
    const state = str(data.state);
    return state === 'open' || state === 'connecting' || state === 'close' ? { kind: 'connection', state } : IGNORED;
  }

  if (event !== 'messages.upsert') return IGNORED;

  const key = record(data.key);
  if (key.fromMe === true) return IGNORED;
  const providerMessageId = str(key.id);
  if (!providerMessageId) return IGNORED;

  // Newer WhatsApp versions may address contacts by LID; the real number then comes in an alternative field
  const contactPhone = [key.remoteJid, key.remoteJidAlt, key.senderPn, data.senderPn]
    .map(phoneFromJid)
    .find((phone): phone is string => phone !== null);
  if (!contactPhone) return IGNORED;

  const message = record(data.message);
  if ('reactionMessage' in message || 'protocolMessage' in message || Object.keys(message).length === 0) return IGNORED;

  return {
    kind: 'message',
    providerMessageId,
    contactPhone,
    contactName: str(data.pushName)?.trim().slice(0, 100) ?? null,
    text: extractText(message),
  };
}
