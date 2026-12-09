import { ValidationError } from '../../../shared/domain/errors';

/** Digits only, 8-15 long (E.164 maximum). */
export function normalizePhone(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('phone must be a string');
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) throw new ValidationError('phone must have 8 to 15 digits');
  return digits;
}

const USER_JID = /^(\d{8,15})(?::\d+)?@s\.whatsapp\.net$/;

/** `5545999990000@s.whatsapp.net` -> `5545999990000`. Groups, broadcasts and LID ids are not phone numbers. */
export function phoneFromJid(jid: unknown): string | null {
  if (typeof jid !== 'string') return null;
  const match = USER_JID.exec(jid.trim());
  return match ? match[1]! : null;
}
