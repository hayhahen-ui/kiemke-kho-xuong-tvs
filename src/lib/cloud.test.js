import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { keyFor, loadWorkspaceRecords, saveWorkspaceRecords } from './cloud.js';
import { applyManualCount, createCountTemplate, readCountWorkbook, readWorkshopCounts } from './inventory-snapshot.js';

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

test('readWorkshopCounts preserves catalog colors separately and round-trips through saveWorkspaceRecords/loadWorkspaceRecords', async () => {
  const wb = new ExcelJS.Workbook();
  const cat = wb.addWorksheet('1_Danh_Muc_Va_Ma_Tran_BOM');
  // STT 149 & 150 share materialCode 008961 + unit mét in LAF, differing only in column E (C5)
  cat.getRow(6).values = [149, 'LAF', '008961', 'VẢI COTTON FY020', '4854 - BLACK (A0QM)', 'mét'];
  cat.getRow(7).values = [150, 'LAF', '008961', 'VẢI COTTON FY020', '3862 - DARK BROWN (AETF)', 'mét'];
  // STT 214 uses shared placeholder -> materialColor must be ''
  cat.getRow(8).values = [214, 'LAF', '009474', 'MỰC TPU 102', 'Dùng chung theo BOM', 'KÍ'];

  for (const name of ['2_Kho_Hoa_Mau', '3_Kho_Xuong_LAF', '4_Kho_Xuong_LVF']) {
    const s = wb.addWorksheet(name);
    s.getCell('B16').value = 'STT danh mục';
    s.getCell('M16').value = 'Kiểm kê thực tế';
  }
  const laf = wb.getWorksheet('3_Kho_Xuong_LAF');
  laf.getCell('B17').value = 149; laf.getCell('E17').value = '4854 - BLACK (A0QM)'; laf.getCell('M17').value = 4581.95;
  laf.getCell('B18').value = 150; laf.getCell('E18').value = '3862 - DARK BROWN (AETF)'; laf.getCell('M18').value = 168.45;
  laf.getCell('B19').value = 214; laf.getCell('E19').value = 'Tất cả ĐH ở Bảng A'; laf.getCell('M19').value = 30;

  const buf = await wb.xlsx.writeBuffer();
  const parsed = await readWorkshopCounts({ arrayBuffer: async () => buf });
  assert.equal(parsed.rows.length, 3);

  const a0qm = parsed.rows.find((r) => r.materialCode === '008961' && r.materialColor === 'BLACK (A0QM)');
  const aetf = parsed.rows.find((r) => r.materialCode === '008961' && r.materialColor === 'DARK BROWN (AETF)');
  const colorless = parsed.rows.find((r) => r.materialCode === '009474');
  assert.ok(a0qm);
  assert.ok(aetf);
  assert.ok(colorless);
  assert.equal(a0qm.quantity, 4581.95);
  assert.equal(aetf.quantity, 168.45);
  assert.equal(colorless.materialColor, '');
  assert.equal(colorless.quantity, 30);
  assert.deepEqual(a0qm.sourceRows, ['3_Kho_Xuong_LAF!M17 (STT 149)']);
  assert.deepEqual(aetf.sourceRows, ['3_Kho_Xuong_LAF!M18 (STT 150)']);

  const client = createMemorySupabase();
  await saveWorkspaceRecords(client, 'ws-real', 'u-1', { workshopCounts: parsed }, ['workshop_count']);
  assert.equal(client.store.size, 3);
  assert.equal(client.store.has('ws-real|workshop_count|LAF|008961|mét|BLACK (A0QM)'), true);
  assert.equal(client.store.has('ws-real|workshop_count|LAF|008961|mét|DARK BROWN (AETF)'), true);
  assert.equal(client.store.has('ws-real|workshop_count|LAF|009474|KÍ|'), true);

  const loaded = await loadWorkspaceRecords(client, 'ws-real');
  assert.equal(loaded.workshopCounts.rows.length, 3);
});

test('createCountTemplate includes Code màu and readCountWorkbook allows distinct colors while rejecting identical color duplicates', async () => {
  const tplBuf = await createCountTemplate();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(tplBuf);
  const s = wb.getWorksheet('KiemDem');
  const headers = [1, 2, 3, 4, 5, 6].map((c) => s.getRow(1).getCell(c).value);
  assert.deepEqual(headers, ['Kho', 'Mã vật tư', 'Tên vật tư', 'Code màu', 'Đơn vị', 'Số đếm thực tế']);

  s.addRow(['Kho xưởng LAF', '003420', 'Vải cotton', 'AETF', 'MÉT', 45]);
  s.addRow(['Kho xưởng LAF', '003420', 'Vải cotton', 'A0QM', 'MÉT', 90]);
  s.addRow(['Kho xưởng LAF', '009474', 'Mực TPU', '', 'KÍ', 30]);
  const validBuf = await wb.xlsx.writeBuffer();
  const rows = await readCountWorkbook({ arrayBuffer: async () => validBuf });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].materialColor, 'AETF');
  assert.equal(rows[1].materialColor, 'A0QM');
  assert.equal(rows[2].materialColor, '');

  // Exact duplicate (same warehouse, code, normalized color, unit) must still throw
  s.addRow(['Kho xưởng LAF', '003420', 'Vải cotton', ' aetf ', 'MÉT', 12]);
  const dupBuf = await wb.xlsx.writeBuffer();
  await assert.rejects(() => readCountWorkbook({ arrayBuffer: async () => dupBuf }), /Trùng kho\/mã vật tư\/code màu\/đơn vị/);
});

test('readCountWorkbook remains backward-compatible with legacy 5-column Mau_Kiem_Dem files without Code màu column', async () => {
  const wb = new ExcelJS.Workbook();
  const s = wb.addWorksheet('KiemDem');
  s.addRow(['Kho', 'Mã vật tư', 'Tên vật tư', 'Đơn vị', 'Số đếm thực tế']);
  s.addRow(['Kho xưởng LAF', '009910', 'Giấy Roki', 'TỜ', 1762.72]);
  const buf = await wb.xlsx.writeBuffer();
  const rows = await readCountWorkbook({ arrayBuffer: async () => buf });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].materialColor, '');
  assert.equal(rows[0].quantity, 1762.72);
});

test('applyManualCount updates only the matching materialColor variant, blocks merged multi-code rows, and saves cleanly', async () => {
  const initial = [
    { warehouseId: 'LAF', materialCode: '003420', materialName: 'Vải cotton', materialColor: 'AETF', unit: 'MÉT', quantity: 40 },
    { warehouseId: 'LAF', materialCode: '003420', materialName: 'Vải cotton', materialColor: 'A0QM', unit: 'MÉT', quantity: 80 },
  ];
  const updated = applyManualCount(initial, 'LAF', {
    materialCode: '003420',
    materialCodes: ['003420'],
    materialName: 'Vải cotton',
    materialColor: 'AETF',
    unit: 'MÉT',
  }, '55.5');
  assert.equal(updated.error, undefined);
  assert.equal(updated.rows.length, 2);
  assert.equal(updated.rows.find((r) => r.materialColor === 'A0QM').quantity, 80);
  assert.equal(updated.rows.find((r) => r.materialColor === 'AETF').quantity, 55.5);

  const blocked = applyManualCount(updated.rows, 'LAF', {
    materialCode: '003362 / 009218',
    materialCodes: ['003362', '009218'],
    materialName: 'CAO SU 3L',
    materialColor: '',
    unit: 'KÍ',
  }, '100');
  assert.match(blocked.error, /gộp 2 mã/);

  const client = createMemorySupabase();
  await saveWorkspaceRecords(client, 'ws-manual', 'u-1', { workshopCounts: { rows: updated.rows } }, ['workshop_count']);
  assert.equal(client.store.size, 2);
});
