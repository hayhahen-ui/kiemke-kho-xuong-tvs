import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { keyFor, loadWorkspaceRecords, saveWorkspaceRecords, readHead, headChanged, pages } from './cloud.js';
import { migrateLegacy } from './migrate.js';
import { applyManualCount, createCountTemplate, readCountWorkbook, readWorkshopCounts } from './inventory-snapshot.js';

function createMemorySupabase(legacy = []) {
  const store = new Map();
  let revision = 0;
  return {
    store, legacy,
    from(table) {
      const filters = {};
      return {
        select() { return this; },
        eq(col, val) { filters[col] = val; return this; },
        order() { return this; },
        async single() {
          if (table === 'kk_members') return { data: { role: 'he_thong' } };
          assert.equal(table, 'kk_periods');
          return { data: { period_id: 'T1', revision, locked: false } };
        },
        async range(from, to) {
          const all = table === 'workspace_records' ? legacy : [...store.values()].filter(row => row.table === table);
          const matched = all.filter(row => Object.entries(filters).every(([key, value]) => row[key] === value));
          return { data: matched.slice(from, to + 1), count: matched.length };
        },
      };
    },
    async rpc(name, params) {
      assert.equal(name, 'kk_apply');
      assert.equal(params.p_revision, revision);
      for (const [type, rows] of Object.entries(params.p_changes)) {
        for (const row of rows) {
          const key = [params.p_workspace, type, row.row_uid].join('|');
          assert.equal(row.version, store.get(key)?.version ?? 0);
          store.set(key, {
            ...row, table: 'kk_' + type, workspace_id: params.p_workspace, period_id: params.p_period,
            version: row.version + 1, active: !row.retire,
          });
        }
      }
      return { data: ++revision };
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

test('migrate preserves legacy 3-segment workshop_count key and subsequent write separates colors', async () => {
  const client = createMemorySupabase([
    {
      workspace_id: 'ws-1',
      entity_type: 'workshop_count',
      entity_key: 'LAF|003420|MÉT',
      payload: { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', quantity: 10 },
    },
  ]);

  await migrateLegacy(client, 'ws-1', 'T1', 1);
  await saveWorkspaceRecords(client, 'ws-1', 'u-1', {
    ...await loadWorkspaceRecords(client, 'ws-1'),
    workshopCounts: {
      rows: [
        { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 12 },
        { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'AETF', quantity: 45 },
        { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'A0QM', quantity: 90 },
      ],
    },
  }, ['workshop_count']);

  assert.equal(client.store.has('ws-1|workshop_count|LAF|003420|MÉT'), false);
  assert.equal(client.legacy[0].payload.quantity, 10);
  assert.equal(client.store.size, 3);

  const loaded = await loadWorkspaceRecords(client, 'ws-1');
  assert.equal(loaded.workshopCounts.rows.length, 3);
  const byColor = new Map(loaded.workshopCounts.rows.map((r) => [r.materialColor || '', r.quantity]));
  assert.equal(byColor.get(''), 12);
  assert.equal(byColor.get('AETF'), 45);
  assert.equal(byColor.get('A0QM'), 90);
});

test('migration stops on coexisting legacy and canonical keys before writing', async () => {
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

  await assert.rejects(migrateLegacy(client, 'ws-1', 'T1', 3), /Trùng/);
  assert.equal(client.store.size, 0);
  assert.equal(client.legacy.length, 3);
});

test('migrate preserves legacy 5-segment material_issue keys and keeps distinct colors separate', async () => {
  const client = createMemorySupabase([
    {
      workspace_id: 'ws-1',
      entity_type: 'material_issue',
      entity_key: 'LAF|PO-1|CHẶT|003420|MÉT',
      payload: { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', issuedQty: 5 },
    },
  ]);

  await migrateLegacy(client, 'ws-1', 'T1', 1);
  await saveWorkspaceRecords(client, 'ws-1', 'u-1', {
    ...await loadWorkspaceRecords(client, 'ws-1'),
    materialIssues: [
      { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: '', issuedQty: 8 },
      { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: 'AETF', issuedQty: 20 },
      { warehouseId: 'LAF', po: 'PO-1', stage: 'CHẶT', materialCode: '003420', unit: 'MÉT', materialColor: 'A0QM', issuedQty: 30 },
    ],
  }, ['material_issue']);

  assert.equal(client.store.has('ws-1|material_issue|LAF|PO-1|CHẶT|003420|MÉT'), false);
  assert.equal(client.legacy[0].payload.issuedQty, 5);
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
  await saveWorkspaceRecords(client, 'ws-real', 'u-1', { ...await loadWorkspaceRecords(client, 'ws-real'), workshopCounts: parsed }, ['workshop_count']);
  assert.equal(client.store.size, 3);
  assert.equal(client.store.has('ws-real|workshop_count|LAF|008961|mét|BLACK (A0QM)'), true);
  assert.equal(client.store.has('ws-real|workshop_count|LAF|008961|mét|DARK BROWN (AETF)'), true);
  assert.equal(client.store.has('ws-real|workshop_count|LAF|009474|KÍ|stt:214'), true);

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
  await saveWorkspaceRecords(client, 'ws-manual', 'u-1', { ...await loadWorkspaceRecords(client, 'ws-manual'), workshopCounts: { rows: updated.rows } }, ['workshop_count']);
  assert.equal(client.store.size, 2);
});

test('migration reports a failed transaction and rejects a false success without read-back', async () => {
  const client = createMemorySupabase([{ workspace_id: 'w', entity_type: 'material', payload: { catalogNo: 2 } }]);
  client.rpc = async () => ({ error: new Error('write failed') });
  await assert.rejects(migrateLegacy(client, 'w', 'T1', 1), /write failed/);
  client.rpc = async () => ({ data: 1 });
  await assert.rejects(migrateLegacy(client, 'w', 'T1', 1), /phiên bản/);
  assert.equal(client.store.size, 0);
});

test('poll uses the period revision for every entity and propagates network errors', async () => {
  const client = createMemorySupabase();
  const initial = await loadWorkspaceRecords(client, 'ws');
  await saveWorkspaceRecords(client, 'ws', 'u', { ...initial, norms: [{ catalogNo: 2, productKey: 'x', size: 3, process: 'A' }] }, ['norm']);
  const latest = await readHead(client, 'ws');
  assert.ok(headChanged(initial.cloud, latest));
  assert.ok(headChanged(latest, { ...latest, role: 'viewer' }));
  assert.ok(headChanged(latest, { ...latest, period: 'T2' }));
  client.from = () => { throw new Error('offline'); };
  await assert.rejects(readHead(client, 'ws'), /offline/);
});

test('exact pagination handles a low server cap and fails on truncated data', async () => {
  const data = [1, 2, 3];
  const rows = await pages(() => ({ range: async from => ({ data: data.slice(from, from + 1), count: 3 }) }));
  assert.deepEqual(rows, data);
  await assert.rejects(pages(() => ({ range: async () => ({ data: [], count: 3 }) })), /Số dòng/);
});

test('manual edit keeps colorless row_uid and refuses to collapse multiple source rows', () => {
  const item = { row_uid: 'LAF|001|kg|stt:1', warehouseId: 'LAF', materialCode: '001', unit: 'kg', quantity: 5 };
  const other = { ...item, row_uid: 'LAF|001|kg|stt:2' };
  assert.notEqual(keyFor('workshop_count', item), keyFor('workshop_count', other));
  assert.equal(applyManualCount([item], 'LAF', item, '0').rows[0].row_uid, item.row_uid);
  assert.ok(applyManualCount([item, other], 'LAF', item, '0').error);
});

test('empty arrays and objects cannot replace cloud data', async () => {
  const client = createMemorySupabase();
  const state = await loadWorkspaceRecords(client, 'ws');
  for (const materials of [[], [{}]]) {
    await assert.rejects(saveWorkspaceRecords(client, 'ws', 'u', { ...state, materials }, ['material']), /rỗng/);
  }
  assert.equal(client.store.size, 0);
});
