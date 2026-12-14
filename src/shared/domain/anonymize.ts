/**
 * Anonymisation of customer messages before they leave the database as an eval transcript (`pnpm evals:export-transcript`).
 * Personal data becomes a stable placeholder: the same value is always the same placeholder within one transcript
 * ("[TELEFONE_1]" every time), so the conversation still reads coherently and the replay behaves like the real one.
 *
 * Best effort, not a guarantee: free text can carry personal data no pattern recognises (a street, a birthday, a nickname),
 * so the exported file must always be reviewed by a person before it is committed.
 */

export type PlaceholderKind = 'NOME' | 'TELEFONE' | 'EMAIL' | 'DOCUMENTO' | 'CEP' | 'URL' | 'PEDIDO' | 'USUARIO';

const stripAccents = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function canonical(kind: PlaceholderKind, value: string): string {
  switch (kind) {
    case 'TELEFONE': {
      const digits = value.replace(/\D/g, '');
      return digits.length >= 12 && digits.startsWith('55') ? digits.slice(2) : digits;
    }
    case 'DOCUMENTO':
    case 'CEP':
      return value.replace(/\D/g, '');
    case 'PEDIDO':
    case 'NOME':
      return stripAccents(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    default:
      return value.trim().toLowerCase();
  }
}

/** Hands out `[KIND_n]` placeholders: the same value (however it is written) always gets the same one. */
export class Placeholders {
  private readonly seen = new Map<PlaceholderKind, Map<string, number>>();

  label(kind: PlaceholderKind, value: string): string {
    const values = this.seen.get(kind) ?? new Map<string, number>();
    this.seen.set(kind, values);
    const key = canonical(kind, value);
    let index = values.get(key);
    if (index === undefined) {
      index = values.size + 1;
      values.set(key, index);
    }
    return `[${kind}_${index}]`;
  }

  /** How many distinct values of each kind were replaced. */
  counts(): Partial<Record<PlaceholderKind, number>> {
    return Object.fromEntries([...this.seen].map(([kind, values]) => [kind, values.size]));
  }
}

const TRAILING_PUNCTUATION = /[.,;:!?)\]}"'…]+$/;

/** Replaces the match without swallowing the punctuation that closes the sentence ("veja www.loja.com.br."). */
function replaceKeepingTail(text: string, pattern: RegExp, replace: (match: string) => string): string {
  return text.replace(pattern, (match) => {
    const tail = TRAILING_PUNCTUATION.exec(match)?.[0] ?? '';
    return `${replace(match.slice(0, match.length - tail.length))}${tail}`;
  });
}

export function maskEmails(text: string, placeholders: Placeholders): string {
  return text.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, (match) => placeholders.label('EMAIL', match));
}

const BARE_DOMAIN = /(?<![\p{L}\p{N}@._-])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|app|io|me|ly|gl|link|shop|store|site|dev|ai|co|br)(?:\.br)?(?![\p{L}\p{N}@])(?:\/[^\s<>"']*)?/giu;

export function maskUrls(text: string, placeholders: Placeholders): string {
  const withScheme = replaceKeepingTail(text, /\b(?:https?:\/\/|www\.)[^\s<>"']+/giu, (match) => placeholders.label('URL', match));
  return replaceKeepingTail(withScheme, BARE_DOMAIN, (match) => placeholders.label('URL', match));
}

/** `@someone` (Instagram and the like), once e-mails are gone. */
export function maskHandles(text: string, placeholders: Placeholders): string {
  return text.replace(/(?<![\p{L}\p{N}_@])@[\p{L}\p{N}_.]{2,30}/gu, (match) => placeholders.label('USUARIO', match));
}

export function isValidCpf(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) return false;
  const check = (length: number) => {
    const sum = [...digits.slice(0, length)].reduce((total, digit, index) => total + Number(digit) * (length + 1 - index), 0);
    return ((sum * 10) % 11) % 10;
  };
  return check(9) === Number(digits[9]) && check(10) === Number(digits[10]);
}

/** CPF and CNPJ: formatted ones always, bare digits when they are a valid CPF or 14 digits, and whatever follows the word "CPF"/"CNPJ". */
export function maskDocuments(text: string, placeholders: Placeholders): string {
  const label = (match: string) => placeholders.label('DOCUMENTO', match);
  return text
    .replace(/\b(cnpj|cpf)(\W{0,3})(\d[\d.\-/ ]{8,17}\d)/giu, (_all, word: string, glue: string, number: string) => `${word}${glue}${label(number)}`)
    .replace(/(?<!\d)\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}(?!\d)/g, label)
    .replace(/(?<!\d)\d{3}\.\d{3}\.\d{3}-\d{2}(?!\d)/g, label)
    .replace(/(?<![\d.,-])\d{14}(?!\d)/g, label)
    .replace(/(?<![\d.,-])\d{11}(?!\d)/g, (match) => (isValidCpf(match) ? label(match) : match));
}

export function maskPostalCodes(text: string, placeholders: Placeholders): string {
  const label = (match: string) => placeholders.label('CEP', match);
  return text.replace(/\bcep(\W{0,3})(\d{5}-?\d{3})(?!\d)/giu, (_all, glue: string, code: string) => `CEP${glue}${label(code)}`).replace(/(?<![\d.,-])\d{5}-\d{3}(?!\d)/g, label);
}

const HAS_DIGIT = /\d/;
const ORDER_WORD = /\b(pedido|ordem|refer[eê]ncia|ref|protocolo|c[oó]digo|rastreio|rastreamento|order|tracking)(\W{0,4}(?:n[º°o]?\.?\s*)?#?\s*)([A-Z0-9-]{6,})/giu;

/** Order references, tracking codes and ids: UUIDs, "pedido A1B2C3D4", "#A1B2C3D4", "BR123456789BR". */
export function maskIdentifiers(text: string, placeholders: Placeholders): string {
  const label = (match: string) => placeholders.label('PEDIDO', match);
  return text
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, label)
    .replace(ORDER_WORD, (all, word: string, glue: string, code: string) => (HAS_DIGIT.test(code) ? `${word}${glue}${label(code)}` : all))
    .replace(/#[A-Za-z0-9]{6,}\b/g, label)
    .replace(/\b[A-Z]{2}\d{9}[A-Z]{2}\b/g, label)
    .replace(/(?<![A-Z0-9])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{8}(?![A-Z0-9])/g, label);
}

/** Brazilian numbers (with or without +55, DDD, spaces, dots, dashes, parentheses) and international ones (+country code). */
export function maskPhones(text: string, placeholders: Placeholders): string {
  const label = (match: string) => placeholders.label('TELEFONE', match);
  return text
    .replace(/(?<![\d.,\w])(?:\+?55[\s.-]?)?(?:\(\d{2}\)|\d{2})[\s.-]?9?\d{4}[\s.-]?\d{4}(?!\d|[.,]\d)/g, label)
    .replace(/(?<![\d.,\w])9?\d{4}-\d{4}(?!\d)/g, label)
    .replace(/(?<![\d\w])\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,5}){2,4}(?!\d)/g, label);
}

const NAME_STOPWORDS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'the', 'and']);

const ACCENT_VARIANTS: Record<string, string> = {
  a: 'aáàâãäÁÀÂÃÄ',
  e: 'eéèêëÉÈÊË',
  i: 'iíìîïÍÌÎÏ',
  o: 'oóòôõöÓÒÔÕÖ',
  u: 'uúùûüÚÙÛÜ',
  c: 'cçÇ',
  n: 'nñÑ',
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A pattern for the word that ignores case and accents ("joao" matches "João"). */
function wordPattern(word: string): string {
  return [...stripAccents(word).toLowerCase()].map((letter) => (ACCENT_VARIANTS[letter] ? `[${ACCENT_VARIANTS[letter]}]` : escapeRegExp(letter))).join('');
}

const wordsOf = (name: string) => name.split(/[^\p{L}'-]+/u).filter((word) => word.length >= 3 && !NAME_STOPWORDS.has(stripAccents(word).toLowerCase()));

/**
 * Replaces people's names (the contact's name, names the customer introduced). The full name and each of its words
 * (3+ letters, so "Maria Silva" also hides a lone "Maria") get the same placeholder.
 */
export function maskNames(text: string, names: readonly string[], placeholders: Placeholders): string {
  // People who share a word ("Carla Souza", "Carla S.") are one person and one placeholder, whichever way they are mentioned
  const groups: { key: string; words: string[] }[] = [];
  const people = names.map(wordsOf).filter((words) => words.length > 0).sort((a, b) => b.length - a.length);
  for (const words of people) {
    const known = new Set(words.map((word) => stripAccents(word).toLowerCase()));
    const group = groups.find((candidate) => candidate.words.some((word) => known.has(stripAccents(word).toLowerCase())));
    if (group) group.words.push(...words);
    else groups.push({ key: words.join(' '), words: [...words] });
  }

  const replaceAll = (input: string, pattern: string, key: string) =>
    input.replace(new RegExp(`(?<![\\p{L}\\p{N}\\[])${pattern}(?![\\p{L}\\p{N}])`, 'giu'), () => placeholders.label('NOME', key));

  let result = text;
  // Whole names first (longest first), so "Carla Souza" is one placeholder before "Carla" alone is replaced
  for (const words of people) {
    const group = groups.find((candidate) => candidate.words.includes(words[0]!))!;
    result = replaceAll(result, words.map(wordPattern).join('(?:\\s+(?:de|da|do|das|dos|e))?\\s+'), group.key);
  }
  for (const group of groups) for (const word of new Set(group.words)) result = replaceAll(result, wordPattern(word), group.key);
  return result;
}

const INTRODUCTION = /\b(?:meu nome (?:completo )?[eé]|me chamo|pode me chamar de|aqui [eé] (?:o|a)|sou (?:o|a)|my name is|i am|i'm)\s+/giu;
const INTRODUCED_NAME = /\p{Lu}[\p{L}'-]*(?:\s+(?:d[aeo]s?\s+)?\p{Lu}[\p{L}'-]*){0,3}/uy;

/** Names the customer gave about themselves ("meu nome é João Pereira", "sou a Maria"): only capitalised words after the introduction. */
export function introducedNames(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(INTRODUCTION)) {
    INTRODUCED_NAME.lastIndex = (match.index ?? 0) + match[0].length;
    const name = INTRODUCED_NAME.exec(text)?.[0];
    if (name) found.push(name);
  }
  return found;
}

export interface AnonymizedConversation {
  texts: string[];
  /** Distinct values replaced, by kind: shown to the person who reviews the file. */
  replaced: Partial<Record<PlaceholderKind, number>>;
}

/** The whole pipeline over the customer's messages of one conversation (shared placeholders, so a value stays recognisable across turns). */
export function anonymizeTexts(texts: readonly string[], options: { contactName?: string | null } = {}): AnonymizedConversation {
  const placeholders = new Placeholders();
  const names = [...(options.contactName ? [options.contactName] : []), ...texts.flatMap(introducedNames)];
  const anonymized = texts.map((text) =>
    maskNames(
      maskPhones(maskPostalCodes(maskIdentifiers(maskDocuments(maskHandles(maskUrls(maskEmails(text, placeholders), placeholders), placeholders), placeholders), placeholders), placeholders), placeholders),
      names,
      placeholders,
    ),
  );
  return { texts: anonymized, replaced: placeholders.counts() };
}
