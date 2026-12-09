import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIT_ACTIONS, AUDIT_FIELD_ALLOWLIST, actorLabelOf, changedFields, createdFields, deletedFields, fieldChanges, maskEmail, sanitizeChanges, toAuditRecord } from './audit';
import { auditLogsToCsv, csvCell } from './csv';
import { parseAuditFilter, parsePaging } from '../application/audit';
import { ValidationError } from '../../../shared/domain/errors';

describe('sanitizeChanges', () => {
  it('keeps only allowlisted scalar fields of the entity and drops everything else', () => {
    const kept = sanitizeChanges('store', {
      name: 'Loja',
      contactEmail: 'dono@example.com',
      notifyBuyersOnRefund: false,
      allowedOrigins: ['https://a.example.com'],
      secretKey: 'sk_live_0123456789abcdef',
      nested: { a: 1 },
    });
    assert.deepEqual(kept, { name: { after: 'Loja' }, notifyBuyersOnRefund: { after: false }, allowedOrigins: { after: ['https://a.example.com'] } });
  });

  it('records before and after of what changed, only after on creates and only before on deletes', () => {
    const before = { name: 'A', slug: 'a', active: true, retailPriceCents: 1000 };
    const after = { name: 'B', slug: 'a', active: true, retailPriceCents: 1200 };
    const updated = sanitizeChanges('product', fieldChanges(before, after, ['name', 'active', 'retailPriceCents']));
    assert.deepEqual(updated, { name: { before: 'A', after: 'B' }, retailPriceCents: { before: 1000, after: 1200 } });
    assert.deepEqual(sanitizeChanges('product', createdFields(after, ['name', 'active'])), { name: { after: 'B' }, active: { after: true } });
    assert.deepEqual(sanitizeChanges('product', deletedFields(before, ['name', 'active'])), { name: { before: 'A' }, active: { before: true } });
    assert.equal(sanitizeChanges('product', fieldChanges(before, before, ['name', 'active'])), null, 'nothing changed, nothing recorded');
  });

  it('caps long values and keeps no text of long prompts and descriptions, only the truncated flag', () => {
    const long = 'texto longo '.repeat(75);
    const changes = sanitizeChanges('agent', { systemPrompt: { before: 'curto', after: long }, name: { before: 'a', after: long } })!;
    assert.deepEqual(changes.systemPrompt, { truncated: true });
    const name = changes.name as { before: string; after: string; truncated: boolean };
    assert.equal(name.before, 'a');
    assert.equal(name.after.length, 200);
    assert.equal(name.truncated, true);
    assert.deepEqual(sanitizeChanges('agent', { systemPrompt: { before: 'curto', after: 'novo prompt curto' } }), { systemPrompt: { before: 'curto', after: 'novo prompt curto' } });
  });

  it('names, without values, the changed fields that are personal and not allowlisted', () => {
    const changes = sanitizeChanges('order', {
      status: { before: 'pending_payment', after: 'paid' },
      shippingAddress: { before: { street: 'Rua A' }, after: { street: 'Rua B' } },
      notes: { before: 'x', after: 'y' },
    })!;
    assert.deepEqual(changes, { status: { before: 'pending_payment', after: 'paid' }, redactedFields: ['shippingAddress', 'notes'] });
    assert.ok(!JSON.stringify(changes).includes('Rua'));
  });

  it('never keeps a field called like a secret, even when it is nested in a before/after pair', () => {
    const changes = sanitizeChanges('store', {
      name: { before: 'A', after: 'B' },
      apiSecret: { before: 'old', after: 'sk_live_0123456789abcdef' },
      webhookToken: { after: 'tok_123' },
      password: { before: 'a', after: 'b' },
      secretKey: { after: 'sk_test_abcdef123456' },
    })!;
    assert.deepEqual(changes, { name: { before: 'A', after: 'B' } });
    assert.ok(!/secret|token|password|sk_/i.test(JSON.stringify(changes)));
  });

  it('never lets credentials, tokens or message bodies through, whatever the field is called', () => {
    assert.equal(sanitizeChanges('gateway_credentials', { provider: 'pagarme', secretKey: 'sk_test_abcdef123456', webhookPassword: 'x', token: 'y' })?.secretKey, undefined);
    assert.deepEqual(sanitizeChanges('gateway_credentials', { provider: 'pagarme', secretKey: 'sk_test_abcdef123456' }), { provider: { after: 'pagarme' } });
    assert.equal(sanitizeChanges('conversation', { status: 'human', body: 'oi, meu telefone é 5545999990001' })?.body, undefined);
    assert.equal(sanitizeChanges('unknown_entity', { name: 'x' }), null, 'an entity without an allowlist keeps nothing');
    assert.equal(sanitizeChanges('store', {}), null);
    assert.equal(sanitizeChanges('store', null), null);
  });

  it('scrubs secret-looking text inside allowed fields, flattens line breaks and truncates', () => {
    const changes = sanitizeChanges('product', { name: `Capinha sk_live_0123456789abcdef\nlinha 2 ${'palavra '.repeat(80)}` })!;
    const name = (changes.name as { after: string; truncated?: boolean });
    assert.ok(!name.after.includes('sk_live_'));
    assert.ok(!name.after.includes('\n'));
    assert.ok(name.after.length <= 200);
    assert.equal(name.truncated, true);
  });

  it('keeps no allowlisted field that is called like a secret', () => {
    for (const [entity, fields] of Object.entries(AUDIT_FIELD_ALLOWLIST)) {
      assert.ok(fields.every((field) => !/(secret|password|token|ciphertext)/i.test(field)), entity);
    }
  });
});

describe('audit record helpers', () => {
  it('diffs only what changed', () => {
    const before = { name: 'A', slug: 'a', active: true };
    const after = { name: 'B', slug: 'a', active: false };
    assert.deepEqual(changedFields(before, after, ['name', 'slug', 'active']), ['name', 'active']);
    assert.deepEqual(fieldChanges(before, after, ['name', 'slug', 'active']), { name: { before: 'A', after: 'B' }, active: { before: true, after: false } });
  });

  it('masks e-mail addresses and snapshots the actor label without the address', () => {
    assert.equal(maskEmail('maria@example.com'), 'm***@example.com');
    assert.equal(actorLabelOf({ name: ' Maria ', email: 'maria@example.com' }), 'Maria');
    assert.equal(actorLabelOf({ name: null, email: 'maria@example.com' }), 'm***@example.com');
    assert.equal(actorLabelOf({ name: null, email: null }), null);
  });

  it('builds the stored row from the entry and the request context, truncating and cleaning each field', () => {
    const now = new Date('2026-03-01T12:00:00Z');
    const record = toAuditRecord(
      { tenantId: 't', action: AUDIT_ACTIONS.productUpdated, entityType: 'product', entityId: 'p1', summary: 'Produto\natualizado', changes: { name: 'X', secretKey: 'nope' } },
      { actor: { type: 'user', id: 'u1', label: 'Maria' }, requestId: 'req-12345678', ip: '203.0.113.9', userAgent: `curl/8\r\n${'z'.repeat(400)}` },
      now,
    );
    assert.deepEqual([record.actorType, record.actorId, record.actorLabel, record.action, record.requestId, record.ip], ['user', 'u1', 'Maria', 'product.updated', 'req-12345678', '203.0.113.9']);
    assert.equal(record.summary, 'Produto atualizado');
    assert.deepEqual(record.changes, { name: { after: 'X' } });
    assert.ok(record.userAgent!.length <= 200 && !record.userAgent!.includes('\n'));
    const overridden = toAuditRecord({ tenantId: null, action: AUDIT_ACTIONS.tenantSuspended, entityType: 'tenant', summary: 's', actor: { type: 'webhook', id: 'pagarme', label: null } }, { actor: { type: 'user', id: 'u1', label: 'Maria' }, requestId: null, ip: null, userAgent: null }, now);
    assert.deepEqual([overridden.actorType, overridden.actorId], ['webhook', 'pagarme']);
  });

  it('names the MCP tool in the summary of an AI client\'s changes (and only of those), always within the length cap', () => {
    const now = new Date('2026-03-01T12:00:00Z');
    const entry = { tenantId: 't', action: AUDIT_ACTIONS.productCreated, entityType: 'product', summary: 'Product "Capinha" created' };
    const viaAi = toAuditRecord(entry, { actor: { type: 'mcp', id: 'user_abc', label: 'm***@example.com via client_claude' }, requestId: null, ip: null, userAgent: null, tool: 'create_product' }, now);
    assert.equal(viaAi.actorType, 'mcp');
    assert.equal(viaAi.summary, 'Product "Capinha" created [MCP tool: create_product]');
    const long = toAuditRecord({ ...entry, summary: 'palavra '.repeat(80) }, { actor: { type: 'mcp', id: 'u', label: null }, requestId: null, ip: null, userAgent: null, tool: 'update_store_settings' }, now);
    assert.equal(long.summary.length, 300);
    assert.ok(long.summary.endsWith('[MCP tool: update_store_settings]'));
    const person = toAuditRecord(entry, { actor: { type: 'user', id: 'u1', label: 'Maria' }, requestId: null, ip: null, userAgent: null, tool: 'create_product' }, now);
    assert.equal(person.summary, 'Product "Capinha" created', 'a tool name is only recorded for MCP actors');
    const hostile = toAuditRecord(entry, { actor: { type: 'mcp', id: 'u', label: null }, requestId: null, ip: null, userAgent: null, tool: 'x\nsecret=1' }, now);
    assert.equal(hostile.summary, 'Product "Capinha" created');
  });
});

describe('CSV export', () => {
  it('neutralises spreadsheet formulas in every cell, whoever wrote them', () => {
    for (const evil of ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '\t=cmd', ' =1+1', '\r=1']) {
      const cell = csvCell(evil);
      assert.ok(cell.replace(/^"/, '').startsWith("'"), `${JSON.stringify(evil)} -> ${cell}`);
    }
    assert.equal(csvCell('texto normal'), 'texto normal');
    assert.equal(csvCell('a, "b"'), '"a, ""b"""');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell({ a: 1 }), '"{""a"":1}"');
  });

  it('writes a header, one line per entry and CRLF line ends', () => {
    const csv = auditLogsToCsv([
      {
        id: 'i1', tenantId: 't', storeId: null, occurredAt: new Date('2026-03-01T12:00:00Z'), actorType: 'user', actorId: 'u1', actorLabel: '=EVIL()', action: 'order.created',
        entityType: 'order', entityId: 'o1', summary: 'ok', changes: { totalCents: 100 }, requestId: 'r', ip: '1.1.1.1', userAgent: 'ua',
      },
    ]);
    const lines = csv.split('\r\n');
    assert.equal(lines[0], 'occurredAt,actorType,actorId,actorLabel,action,entityType,entityId,storeId,summary,changes,requestId,ip,userAgent');
    assert.match(lines[1]!, /^2026-03-01T12:00:00.000Z,user,u1,'=EVIL\(\),order.created,order,o1,,ok,"\{""totalCents"":100\}",r,1.1.1.1,ua$/);
    assert.equal(lines[2], '');
  });
});

describe('audit query parsing', () => {
  it('validates filters and paging', () => {
    const filter = parseAuditFilter({ actor: 'user-1', actorType: 'user', action: 'order.', entityType: 'order', from: '2026-01-01', to: '2026-02-01T00:00:00Z' });
    assert.deepEqual([filter.actorId, filter.actorType, filter.actionPrefix, filter.entityType, filter.from?.toISOString()], ['user-1', 'user', 'order.', 'order', '2026-01-01T00:00:00.000Z']);
    for (const bad of [{ actorType: 'bot' }, { action: 'Order%' }, { entityType: 'x y' }, { from: 'yesterday' }, { storeId: 'nope' }, { from: '2026-02-01', to: '2026-01-01' }]) {
      assert.throws(() => parseAuditFilter(bad), ValidationError, JSON.stringify(bad));
    }
    assert.deepEqual(parsePaging({}), { limit: 50, offset: 0 });
    assert.deepEqual(parsePaging({ limit: '500', offset: '-3' }), { limit: 200, offset: 0 });
    assert.throws(() => parsePaging({ limit: 'x' }), ValidationError);
  });
});
