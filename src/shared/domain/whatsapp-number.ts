/**
 * A buyer's phone as WhatsApp wants it: digits with the country code. A number written with `+` is taken as international;
 * a bare 10-11 digit number (area code + number) is Brazilian. Anything that cannot be read as a number is null.
 */
export function toWhatsappNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = raw.trim();
  const digits = text.replace(/\D/g, '');
  if (!digits) return null;
  if (text.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? digits : null;
  // Leading zeros are a trunk or international-call prefix ("045 99999-0000", "0055 45 ...")
  const national = digits.replace(/^0+/, '');
  if (national.length === 10 || national.length === 11) return `55${national}`;
  if (national.length >= 12 && national.length <= 15) return national;
  return null;
}
