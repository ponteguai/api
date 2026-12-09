import type { StoredAuditLog } from '../application/audit';

export const CSV_COLUMNS = ['occurredAt', 'actorType', 'actorId', 'actorLabel', 'action', 'entityType', 'entityId', 'storeId', 'summary', 'changes', 'requestId', 'ip', 'userAgent'] as const;

/**
 * One CSV cell. Quoted when needed (RFC 4180) and neutralised against spreadsheet formula injection: a cell that starts
 * with `=`, `+`, `-`, `@`, tab or carriage return (after any leading blanks) gets a leading apostrophe, so Excel and
 * Sheets show it as text instead of running it. Applied to every cell, whoever wrote the value.
 */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'string') return value;
  return typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' ? value.toString() : '';
}

export function csvCell(value: unknown): string {
  let text = cellText(value);
  if (/^[\s]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function auditLogsToCsv(rows: readonly StoredAuditLog[]): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of rows) lines.push(CSV_COLUMNS.map((column) => csvCell(row[column])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
