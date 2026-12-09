import test from 'node:test';
import assert from 'node:assert/strict';
import { keyFor, loadWorkspaceRecords, saveWorkspaceRecords } from './cloud.js';

function createMemorySupabase(initialRows = []) {
  const store = new Map();
  for (const row of initialRows) {
    store.set(`${row.workspace_id}|${row.entity_type}|${row.entity_key}`, { ...row });
  }
  return {
    store,
    from(table) {
      assert.equal(table, 'workspace_records');
      return {
        select() {
          const filters = {};
          const builder = {
            eq(col, val) { filters[col] = val; return builder; },
            order() { return builder; },
            async range(from, to) {
              const matched = [...store.values()]
                .filter((r) => Object.entries(filters).every(([c, v]) => r[c] === v))
                .sort((a, b) => a.entity_type.localeCompare(b.entity_type) || a.entity_key.localeCompare(b.entity_key));
              return { data: matched.slice(from, to + 1), error: null };
            },
          };
          return builder;
        },
        async upsert(rows) {
          for (const row of rows) {
            store.set(`${row.workspace_id}|${row.entity_type}|${row.entity_key}`, { ...row });
          }
          return { error: null };
        },
        delete() {
          const filters = {};
          const builder = {
            eq(col, val) { filters[col] = val; return builder; },
            async in(col, vals) {
              const set = new Set(vals);
              for (const [k, row] of [...store.entries()]) {
                const matchEq = Object.entries(filters).every(([c, v]) => row[c] === v);
                if (matchEq && set.has(row[col])) store.delete(k);
              }
              return { error: null };
            },
          };
          return builder;
        },
      };
    },
  };
}

test('keyFor workshop_count separates different materialColor values for same warehouse/code/unit', () => {
  const k1 = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'AETF' });
  const k2 = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'A0QM' });
  assert.notEqual(k1, k2);
  assert.equal(k1, 'LAF|003420|MÉT|AETF');
  assert.equal(k2, 'LAF|003420|MÉT|A0QM');
});

test('keyFor workshop_count returns identical key for same warehouse/code/unit/color', () => {
  const k1 = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'LC1783' });
  const k2 = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'LC1783' });
  assert.equal(k1, k2);
});

test('keyFor handles empty/undefined/null materialColor safely with trailing delimiter and never collides with colored key', () => {
  const kEmpty = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '001', unit: 'mét', materialColor: '' });
  const kUndef = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '001', unit: 'mét' });
  const kNull = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '001', unit: 'mét', materialColor: null });
  const kColored = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '001', unit: 'mét', materialColor: 'BLK' });
  assert.equal(kEmpty, 'LAF|001|mét|');
  assert.equal(kUndef, kEmpty);
  assert.equal(kNull, kEmpty);
  assert.notEqual(kEmpty, kColored);

  const iEmpty = keyFor('material_issue', { warehouseId: 'LAF', po: 'PO1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT' });
  const iColored = keyFor('material_issue', { warehouseId: 'LAF', po: 'PO1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: 'AETF' });
  assert.equal(iEmpty, 'LAF|PO1|CHẶT|003420|MÉT|');
  assert.equal(iColored, 'LAF|PO1|CHẶT|003420|MÉT|AETF');
  assert.notEqual(iEmpty, iColored);
});

test('keyFor normalizes materialColor case, whitespace, and Vietnamese diacritics via normalizeJoinKey', () => {
  const a = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'LC1783' });
  const b = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: ' lc1783 ' });
  assert.equal(a, b);

  const c = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'Đen   đậm' });
  const d = keyFor('workshop_count', { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'DEN DAM' });
  assert.equal(c, d);
  assert.equal(c, 'LAF|003420|MÉT|DEN DAM');

  const ia = keyFor('material_issue', { warehouseId: 'LAF', po: 'PO1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: ' lc1783 ' });
  const ib = keyFor('material_issue', { warehouseId: 'LAF', po: 'PO1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: 'LC1783' });
  assert.equal(ia, ib);
});

test('saveWorkspaceRecords migrates legacy 3-segment workshop_count keys and allows multiple colors without duplicate error', async () => {
  const client = createMemorySupabase([
    {
      workspace_id: 'ws-1',
      entity_type: 'workshop_count',
      entity_key: 'LAF|003420|MÉT',
      payload: { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', quantity: 10 },
    },
  ]);

  await saveWorkspaceRecords(client, 'ws-1', 'u-1', {
    workshopCounts: {
      rows: [
        { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 12 },
        { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'AETF', quantity: 45 },
        { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'A0QM', quantity: 90 },
      ],
    },
  }, ['workshop_count']);

  assert.equal(client.store.has('ws-1|workshop_count|LAF|003420|MÉT'), false);
  assert.equal(client.store.size, 3);

  const loaded = await loadWorkspaceRecords(client, 'ws-1');
  assert.equal(loaded.workshopCounts.rows.length, 3);
  const byColor = new Map(loaded.workshopCounts.rows.map((r) => [r.materialColor || '', r.quantity]));
  assert.equal(byColor.get(''), 12);
  assert.equal(byColor.get('AETF'), 45);
  assert.equal(byColor.get('A0QM'), 90);
});

test('loadWorkspaceRecords deduplicates coexisting legacy and canonical keys in favor of canonical row', async () => {
  const client = createMemorySupabase([
    {
      workspace_id: 'ws-1',
      entity_type: 'workshop_count',
      entity_key: 'LAF|003420|MÉT',
      payload: { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', quantity: 10 },
    },
    {
      workspace_id: 'ws-1',
      entity_type: 'workshop_count',
      entity_key: 'LAF|003420|MÉT|',
      payload: { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 12 },
    },
    {
      workspace_id: 'ws-1',
      entity_type: 'workshop_count',
      entity_key: 'LAF|009999|CÁI',
      payload: { warehouseId: 'LAF', materialCode: '009999', unit: 'CÁI', quantity: 5 },
    },
  ]);

  const loaded = await loadWorkspaceRecords(client, 'ws-1');
  assert.equal(loaded.workshopCounts.rows.length, 2);
  const r3420 = loaded.workshopCounts.rows.find((r) => r.materialCode === '003420');
  const r9999 = loaded.workshopCounts.rows.find((r) => r.materialCode === '009999');
  assert.equal(r3420.quantity, 12);
  assert.equal(r9999.quantity, 5);
});

test('saveWorkspaceRecords migrates legacy 5-segment material_issue keys and keeps distinct colors separate', async () => {
  const client = createMemorySupabase([
    {
      workspace_id: 'ws-1',
      entity_type: 'material_issue',
      entity_key: 'LAF|PO-1|CHẶT|003420|MÉT',
      payload: { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', issuedQty: 5 },
    },
  ]);

  await saveWorkspaceRecords(client, 'ws-1', 'u-1', {
    materialIssues: [
      { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: '', issuedQty: 8 },
      { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: 'AETF', issuedQty: 20 },
      { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: 'A0QM', issuedQty: 30 },
    ],
  }, ['material_issue']);

  assert.equal(client.store.has('ws-1|material_issue|LAF|PO-1|CHẶT|003420|MÉT'), false);
  assert.equal(client.store.size, 3);

  const loaded = await loadWorkspaceRecords(client, 'ws-1');
  assert.equal(loaded.materialIssues.length, 3);
  const byColor = new Map(loaded.materialIssues.map((r) => [r.materialColor || '', r.issuedQty]));
  assert.equal(byColor.get(''), 8);
  assert.equal(byColor.get('AETF'), 20);
  assert.equal(byColor.get('A0QM'), 30);
});
