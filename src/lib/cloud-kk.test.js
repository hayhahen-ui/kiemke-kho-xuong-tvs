import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ExcelJS from 'exceljs';
import {
  ConflictError,
  RlsError,
  TABLE_BY_TYPE,
  TYPES,
  assignRowUidsByVariant,
  deterministicUuid,
  ensureMigrated,
  friendlyErrorMessage,
  isValidUuid,
  keyFor,
  kkEntityKey,
  loadKkRecords,
  materialIssueRowUid,
  migrateLegacyRecords,
  recordToRow,
  resolveLegacyWorkspaceId,
  rowToRecord,
  samePayload,
  saveKkRecords,
  startKkPolling,
  stateFingerprint,
  updateBomAsDinhMuc,
  workshopCountRowUid,
} from './cloud.js';
import { migrateLegacy } from './migrate.js';
import { applyManualCount, compareSnapshotCounts, readWorkshopCounts } from './inventory-snapshot.js';

// Fake Supabase client in-memory (CHỈ mô phỏng logic client; RLS/trigger thật test riêng trên Postgres/Supabase)
function createMemoryKkClient(opts = {}) {
  const db = new Map();
  const rlsDeny = new Set(opts.rlsDeny || []);
  const deletedTables = [];
  const updateBodies = [];
  let role = opts.role ?? 'he_thong';
  let uid = opts.uid ?? '00000000-0000-0000-0000-000000000001';
  let failOn = opts.failOn || null;
  let forceInsertError = opts.forceInsertError || null;
  let missingTables = new Set(opts.missingTables || []);

  function rowsOf(table) {
    if (!db.has(table)) db.set(table, []);
    return db.get(table);
  }

  const client = {
    db,
    rlsDeny,
    deletedTables,
    updateBodies,
    setRole(next) { role = next; },
    setFailOn(fn) { failOn = fn; },
    setForceInsertError(err) { forceInsertError = err; },
    setMissingTables(names) { missingTables = new Set(names); },
    auth: {
      async getUser() {
        return { data: { user: uid ? { id: uid } : null }, error: null };
      },
    },
    from(table) {
      const state = {
        table,
        op: null,
        payload: null,
        filters: [],
        orders: [],
        range: null,
        selectOpts: null,
        selectCols: '*',
        single: false,
        onConflict: null,
        limitN: null,
      };
      const api = {
        select(cols = '*', selOpts = null) {
          state.selectCols = cols;
          state.selectOpts = selOpts;
          if (!state.op) state.op = 'select';
          return api;
        },
        insert(rows) {
          state.op = 'insert';
          state.payload = Array.isArray(rows) ? rows : [rows];
          return api;
        },
        upsert(rows, upOpts = {}) {
          state.op = 'upsert';
          state.payload = Array.isArray(rows) ? rows : [rows];
          state.onConflict = upOpts.onConflict || null;
          return api;
        },
        update(row) {
          state.op = 'update';
          state.payload = row;
          return api;
        },
        delete() {
          state.op = 'delete';
          return api;
        },
        eq(col, val) { state.filters.push([col, val]); return api; },
        order(col, { ascending = true } = {}) { state.orders.push({ col, ascending }); return api; },
        range(from, to) { state.range = [from, to]; return api; },
        limit(n) { state.limitN = n; return api; },
        maybeSingle() { state.single = true; return api; },
        then(resolve, reject) {
          Promise.resolve().then(() => exec(state)).then(resolve, reject);
        },
      };
      return api;
    },
  };

  function match(row, filters) {
    return filters.every(([col, val]) => row[col] === val);
  }

  function exec(st) {
    if (failOn) {
      const err = failOn(st);
      if (err) return { data: null, error: err };
    }
    if (missingTables.has(st.table)) {
      return { data: null, count: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${st.table}' in the schema cache` } };
    }
    const rows = rowsOf(st.table);

    if (st.op === 'select') {
      if (st.table === 'kk_user_roles' && st.filters.length === 1 && st.filters[0][0] === 'user_id') {
        const hit = rows.find((r) => r.user_id === st.filters[0][1]) || (role ? { user_id: uid, role, warehouse_ids: [] } : null);
        return { data: st.single ? hit : (hit ? [hit] : []), error: null };
      }
      if (rlsDeny.has(`${st.table}:select`)) {
        return { data: null, error: { code: '42501', message: 'permission denied' } };
      }
      let out = rows.filter((r) => match(r, st.filters));
      if (st.selectOpts?.head && st.selectOpts?.count === 'exact') {
        return { data: null, count: out.length, error: null };
      }
      for (const { col, ascending } of [...st.orders].reverse()) {
        out = [...out].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          if (av < bv) return ascending ? -1 : 1;
          if (av > bv) return ascending ? 1 : -1;
          return 0;
        });
      }
      if (st.range) out = out.slice(st.range[0], st.range[1] + 1);
      if (st.limitN !== null) out = out.slice(0, st.limitN);
      if (st.single) return { data: out[0] ?? null, error: null };
      return { data: out, error: null };
    }

    if (st.op === 'insert') {
      if (forceInsertError) {
        const err = forceInsertError;
        forceInsertError = null;
        return { data: null, error: err };
      }
      if (rlsDeny.has(`${st.table}:insert`)) {
        return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
      }
      const inserted = [];
      for (const r of st.payload) {
        if (r.entity_key && rows.some((x) => x.workspace_id === r.workspace_id && x.entity_key === r.entity_key)) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        const now = new Date().toISOString();
        const row = {
          id: r.id ?? crypto.randomUUID(),
          version: r.version ?? 1,
          created_at: now,
          updated_at: now,
          payload: {},
          ...r,
        };
        rows.push(row);
        inserted.push(row);
      }
      return { data: inserted, error: null };
    }

    if (st.op === 'update') {
      updateBodies.push({ table: st.table, body: { ...st.payload }, filters: [...st.filters] });
      if (rlsDeny.has(`${st.table}:update`)) {
        return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
      }
      const updated = [];
      for (const r of rows) {
        if (!match(r, st.filters)) continue;
        Object.assign(r, st.payload);
        r.version = Number(r.version ?? 1) + 1;
        r.updated_at = new Date().toISOString();
        updated.push(r);
      }
      return {
        data: st.single ? (updated[0] ?? null) : updated,
        error: null,
      };
    }

    if (st.op === 'upsert') {
      const keyCols = (st.onConflict || '').split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      for (const r of st.payload) {
        const idx = keyCols.length
          ? rows.findIndex((x) => keyCols.every((c) => x[c] === r[c]))
          : -1;
        if (idx >= 0) {
          Object.assign(rows[idx], r);
          out.push(rows[idx]);
        } else {
          rows.push({ ...r });
          out.push(r);
        }
      }
      return { data: out, error: null };
    }

    if (st.op === 'delete') {
      deletedTables.push(st.table);
      const kept = rows.filter((r) => !match(r, st.filters));
      db.set(st.table, kept);
      return { data: [], error: null };
    }

    return { data: null, error: { code: 'UNKNOWN', message: 'unsupported op' } };
  }

  return client;
}

test('workshopCountRowUid & assignRowUidsByVariant keep colorless duplicates distinct and order-independent', () => {
  const a = { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 10 };
  const b = { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 25 };
  const p1 = assignRowUidsByVariant('workshop_count', [a, b], 'ws-1');
  const p2 = assignRowUidsByVariant('workshop_count', [b, a], 'ws-1');

  assert.equal(p1.length, 2);
  assert.notEqual(p1[0].row_uid, p1[1].row_uid);
  assert.ok(isValidUuid(p1[0].row_uid));
  assert.ok(isValidUuid(p1[1].row_uid));
  // Thứ tự đảo ngược vẫn gán cùng row_uid cho cùng nội dung
  const map1 = new Map(p1.map((r) => [r.quantity, r.row_uid]));
  const map2 = new Map(p2.map((r) => [r.quantity, r.row_uid]));
  assert.equal(map1.get(10), map2.get(10));
  assert.equal(map1.get(25), map2.get(25));
  assert.notEqual(kkEntityKey('workshop_count', p1[0]), kkEntityKey('workshop_count', p1[1]));
});

test('L12/L15: single-row variant gets ordinal 0 even inside larger mixed batch', () => {
  const target = { warehouseId: 'LAF', materialCode: 'M99', unit: 'CÁI', materialColor: '', quantity: 3 };
  const mixed = [
    { warehouseId: 'LAF', materialCode: 'M01', unit: 'MÉT', materialColor: 'RED', quantity: 1 },
    { warehouseId: 'LAF', materialCode: 'M02', unit: 'MÉT', materialColor: '', quantity: 2 },
    target,
  ];
  const assignedMixed = assignRowUidsByVariant('workshop_count', mixed, 'ws-1');
  const assignedSolo = assignRowUidsByVariant('workshop_count', [target], 'ws-1');
  assert.equal(
    assignedMixed.find((r) => r.materialCode === 'M99').row_uid,
    assignedSolo[0].row_uid,
  );
});

test('L14 & L40: recordToRow rejects missing or malformed row_uid', () => {
  assert.throws(
    () => recordToRow('kk_workshop_count', 'ws-1', { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT' }),
    /row_uid bắt buộc/,
  );
  assert.throws(
    () => recordToRow('kk_workshop_count', 'ws-1', { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', row_uid: '------------------------------------' }),
    /row_uid bắt buộc/,
  );
  assert.equal(isValidUuid('------------------------------------'), false);
  assert.equal(isValidUuid(deterministicUuid('seed')), true);
});

test('L16: recordToRow omits payload when empty and preserves null quantity (blank count != 0)', () => {
  const partialRow = recordToRow('kk_material', 'ws-1', { catalogNo: 1, version: 2 });
  assert.equal('payload' in partialRow, true); // catalogNo là field nghiệp vụ
  // Record hoàn toàn rỗng ngoài meta keys
  const emptyRec = { id: 'abc', version: 2 };
  const emptyRow = recordToRow('kk_order', 'ws-1', emptyRec, { entityKey: 'k1', warehouseId: 'LAF' });
  assert.equal('payload' in emptyRow, false);

  const uid = deterministicUuid('blank-qty');
  const blankRow = recordToRow('kk_workshop_count', 'ws-1', {
    warehouseId: 'LAF',
    materialCode: 'M1',
    unit: 'MÉT',
    materialColor: '',
    quantity: null,
    row_uid: uid,
  });
  assert.equal(blankRow.qty, null);
  const back = rowToRecord('kk_workshop_count', blankRow);
  assert.equal(back.quantity, null);
});

test('P7/P18: material_issue preserves legacy 6-segment key + row_uid through save/load round-trip', async () => {
  const client = createMemoryKkClient();
  const issues = [
    { warehouseId: 'HOA_MAU_LAF', po: '', stage: 'CÁN VẢI', materialCode: '002', unit: 'KÍ', materialColor: '', issuedQty: 5 },
    { warehouseId: 'HOA_MAU_LAF', po: '', stage: 'CÁN VẢI', materialCode: '002', unit: 'KÍ', materialColor: '', issuedQty: 9 },
  ];
  const saved = await saveKkRecords(client, 'ws-1', { materialIssues: issues }, { changedTypes: ['material_issue'] });
  assert.equal(saved.results.length, 2);
  assert.equal(saved.results[0].entityKey.split('|').length, 7);

  const loaded = await loadKkRecords(client, 'ws-1');
  assert.equal(loaded.materialIssues.length, 2);
  assert.ok(loaded.materialIssues.every((r) => isValidUuid(r.row_uid)));
  assert.notEqual(loaded.materialIssues[0].row_uid, loaded.materialIssues[1].row_uid);
  // keyFor() giữ đúng 6 segment theo hợp đồng cũ của repo (giữ dấu ở stage)
  assert.equal(keyFor('material_issue', loaded.materialIssues[0]), 'HOA_MAU_LAF||CÁN VẢI|002|KÍ|');
});

test('real-data-bundle.json maps cleanly to unique kk_* entity keys with zero collisions', () => {
  const bundle = JSON.parse(readFileSync(new URL('../../public/real-data-bundle.json', import.meta.url), 'utf8'));
  const checks = [
    ['material', bundle.materials],
    ['bom', bundle.bom],
    ['norm', bundle.norms],
    ['production_order', bundle.productionOrders],
    ['inventory', Object.values(bundle.inventory)],
    ['import_meta', Object.values(bundle.importMeta)],
    ['workshop_count', bundle.workshopCounts.rows],
    ['material_issue', bundle.materialIssues],
  ];
  for (const [type, list] of checks) {
    const table = TABLE_BY_TYPE[type];
    const prepared = assignRowUidsByVariant(type, list, 'ws-real');
    const seen = new Set();
    for (const rec of prepared) {
      const row = recordToRow(table, 'ws-real', rec);
      assert.equal(seen.has(row.entity_key), false, `Trùng entity_key ở ${table}: ${row.entity_key}`);
      seen.add(row.entity_key);
    }
    assert.equal(seen.size, list.length, `${table} phải giữ đủ ${list.length} dòng`);
  }
});

test('saveKkRecords: optimistic locking inserts v1, updates v1->v2 with version in fallback body, rejects stale v1', async () => {
  const client = createMemoryKkClient();
  const ins = await saveKkRecords(client, 'ws-1', {
    materials: [{ catalogNo: 10, materialCode: 'M10', unit: 'MÉT' }],
  }, { changedTypes: ['material'] });
  assert.equal(ins.results[0].version, 1);

  const upd = await saveKkRecords(client, 'ws-1', {
    materials: [{ catalogNo: 10, materialCode: 'M10', unit: 'MÉT', note: 'v2', version: 1 }],
  }, { changedTypes: ['material'] });
  assert.equal(upd.results[0].version, 2);
  // P0-4: fallback path phải gửi version = expectedVersion để DB trigger kk_bump_version kiểm tra 40001
  assert.equal(client.updateBodies[0].body.version, 1);

  await assert.rejects(
    () => saveKkRecords(client, 'ws-1', {
      materials: [{ catalogNo: 10, materialCode: 'M10', unit: 'MÉT', note: 'stale', version: 1 }],
    }, { changedTypes: ['material'] }),
    (err) => err instanceof ConflictError && err.actualVersion === 2 && err.expectedVersion === 1,
  );
  const friendly = friendlyErrorMessage(new ConflictError('kk_material', '10', 1, 2));
  assert.match(friendly, /bị người khác sửa/);
});

test('saveKkRecords: blocks duplicate explicit keys, maps 23505 to ConflictError, maps 42501 viewer to Vietnamese RlsError', async () => {
  const client = createMemoryKkClient();
  const dupUid = deterministicUuid('same-uid');
  await assert.rejects(
    () => saveKkRecords(client, 'ws-1', {
      workshopCounts: {
        rows: [
          { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 1, row_uid: dupUid },
          { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 2, row_uid: dupUid },
        ],
      },
    }, { changedTypes: ['workshop_count'] }),
    /Trùng khóa/,
  );

  client.setForceInsertError({ code: '23505', message: 'duplicate key' });
  await assert.rejects(
    () => saveKkRecords(client, 'ws-1', { materials: [{ catalogNo: 99, materialCode: 'M99', unit: 'MÉT' }] }, { changedTypes: ['material'] }),
    (err) => err instanceof ConflictError,
  );

  const viewerClient = createMemoryKkClient({ role: 'viewer', rlsDeny: ['kk_material:insert'] });
  let caught = null;
  try {
    await saveKkRecords(viewerClient, 'ws-1', { materials: [{ catalogNo: 1, materialCode: 'M1', unit: 'MÉT' }] }, { changedTypes: ['material'] });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof RlsError);
  assert.match(friendlyErrorMessage(caught), /không có quyền ghi/);
  assert.match(friendlyErrorMessage(caught), /kk_material/);
});

test('updateBomAsDinhMuc sends only allowed columns (+version) and rowToRecord overlays typed columns over payload', async () => {
  const client = createMemoryKkClient();
  const bom = { catalogNo: 1, plant: 'LAF', warehouseId: 'LAF', productKey: 'MOD_BLK', rate: 1.5 };
  await saveKkRecords(client, 'ws-1', { bom: [bom] }, { changedTypes: ['bom'] });
  const ek = keyFor('bom', bom);
  await updateBomAsDinhMuc(client, 'ws-1', ek, 1, {
    rate: 2.25,
    receivedWarehouseId: 'LAF',
    congDoan: 'Chặt',
    materialCode: 'MUST_BE_IGNORED',
  });
  const lastUpdate = client.updateBodies.at(-1).body;
  assert.deepEqual(Object.keys(lastUpdate).sort(), ['cong_doan', 'rate', 'received_warehouse_id', 'version']);

  const loaded = await loadKkRecords(client, 'ws-1');
  assert.equal(loaded.bom[0].rate, 2.25);
  assert.equal(loaded.bom[0].receivedWarehouseId, 'LAF');
  assert.equal(loaded.bom[0].congDoan, 'Chặt');
  assert.equal(loaded.bom[0].version, 2);
});

test('loadKkRecords paginates > 1000 rows, reconstructs real app shape, and throws on DB error', async () => {
  const client = createMemoryKkClient();
  const many = Array.from({ length: 1205 }, (_, i) => ({ catalogNo: i + 1, materialCode: `M-${i}`, unit: 'MÉT' }));
  await saveKkRecords(client, 'ws-1', {
    materials: many,
    inventory: { 'LAF|1': { plant: 'LAF', catalogNo: 1, received: 10, actual: 8 } },
    importMeta: {
      'workshop-counts': { taskId: 'workshop-counts', warnings: ['w1'], dates: { LAF: '2026-12-29' } },
      'order-mapping': { taskId: 'order-mapping', orderMappings: [{ sourceOrderNo: 'A', targetOrderNo: 'B' }] },
    },
    workshopCounts: {
      rows: [
        { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 10 },
        { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 20 },
      ],
    },
  });

  const state = await loadKkRecords(client, 'ws-1');
  assert.equal(state.materials.length, 1205);
  assert.equal(state.__meta.pages.material, 2);
  assert.equal(Array.isArray(state.importMeta), false);
  assert.equal(state.importMeta['workshop-counts'].dates.LAF, '2026-12-29');
  assert.equal(state.orderMappings.length, 1);
  assert.equal(state.inventory['LAF|1'].received, 10);
  assert.equal(state.workshopCounts.rows.length, 2);
  assert.deepEqual(state.workshopCounts.warnings, ['w1']);

  client.setFailOn((st) => (st.table === 'kk_bom' ? { code: 'NET', message: 'timeout' } : null));
  await assert.rejects(() => loadKkRecords(client, 'ws-1'), /timeout/);
});

test('migrateLegacyRecords preserves workspace_records, handles duplicates (P8) and material_issue row_uid (P18)', async () => {
  const client = createMemoryKkClient();
  client.db.set('workspace_records', [
    { workspace_id: 'ws-1', entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1', unit: 'MÉT' } },
    { workspace_id: 'ws-1', entity_type: 'material', entity_key: '1-dup', payload: { catalogNo: 1, materialCode: 'M1', unit: 'MÉT' } },
    { workspace_id: 'ws-1', entity_type: 'workshop_count', entity_key: 'LAF|M1|MÉT|', payload: { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 4 } },
    { workspace_id: 'ws-1', entity_type: 'workshop_count', entity_key: 'LAF|M1|MÉT', payload: { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 7 } },
    { workspace_id: 'ws-1', entity_type: 'material_issue', entity_key: 'LAF|PO1|CHẶT|M1|MÉT|', payload: { warehouseId: 'LAF', po: 'PO1', stage: 'CHẶT', materialCode: 'M1', unit: 'MÉT', issuedQty: 12 } },
  ]);

  const s1 = await migrateLegacyRecords(client, 'ws-1');
  assert.equal(s1.entities.material.source, 2);
  assert.equal(s1.entities.material.uniqueSource, 1);
  assert.equal(s1.entities.material.target, 1);
  assert.equal(s1.entities.material.done, true);
  assert.equal(s1.entities.workshop_count.target, 2);
  assert.equal(s1.entities.material_issue.target, 1);
  // Chạy lại idempotent (không trùng khóa material_issue nhờ P18)
  const s2 = await migrateLegacyRecords(client, 'ws-1');
  assert.equal(s2.errors.length, 0);
  assert.equal(s2.entities.material_issue.target, 1);
  // TUYỆT ĐỐI KHÔNG xóa workspace_records
  assert.equal(client.deletedTables.includes('workspace_records'), false);
  assert.equal(client.db.get('workspace_records').length, 5);
});

test('ensureMigrated skips non-he_thong (P12) and marks done when workspace_records missing (P10/P13)', async () => {
  const viewer = createMemoryKkClient({ role: 'viewer' });
  const r1 = await ensureMigrated(viewer, 'ws-1');
  assert.deepEqual(r1, { skipped: true, reason: 'not_he_thong' });

  const admin = createMemoryKkClient({ role: 'he_thong', missingTables: ['workspace_records'] });
  const r2 = await ensureMigrated(admin, 'ws-1');
  assert.deepEqual(r2, { skipped: true, reason: 'no_legacy_table' });
  assert.equal(admin.db.get('kk_migration_log').length, TYPES.length);
  assert.ok(admin.db.get('kk_migration_log').every((l) => l.done === true && l.source_count === 0));

  // Transient error MUST NOT mark done=true
  const adminErr = createMemoryKkClient({ role: 'he_thong' });
  adminErr.setFailOn((st) => (st.table === 'workspace_records' ? { code: '503', message: 'service unavailable' } : null));
  const r3 = await ensureMigrated(adminErr, 'ws-1');
  assert.equal(r3.skipped, true);
  assert.equal(r3.reason, 'legacy_probe_error');
  assert.equal((adminErr.db.get('kk_migration_log') || []).length, 0);
});

test('L35: stateFingerprint detects mid-array edits and version bumps', () => {
  const base = {
    materials: [
      { id: '1', version: 1, updatedAt: 't1' },
      { id: '2', version: 1, updatedAt: 't1' },
      { id: '3', version: 1, updatedAt: 't1' },
    ],
  };
  const editedMid = {
    materials: [
      { id: '1', version: 1, updatedAt: 't1' },
      { id: '2', version: 2, updatedAt: 't2' },
      { id: '3', version: 1, updatedAt: 't1' },
    ],
  };
  assert.notEqual(stateFingerprint(base), stateFingerprint(editedMid));
});

test('startKkPolling prevents overlap, backs off on error, and respects stop()', async () => {
  const client = createMemoryKkClient();
  let calls = 0;
  let errors = 0;
  client.setFailOn(() => {
    calls += 1;
    return { code: 'NET', message: 'offline' };
  });
  const backoffs = [];
  const handle = startKkPolling(client, 'ws-1', null, () => {}, {
    intervalMs: 15,
    maxBackoffMs: 60,
    onError: (_e, info) => {
      errors += 1;
      backoffs.push(info.nextBackoffMs);
    },
  });
  await new Promise((r) => setTimeout(r, 85));
  handle.stop();
  const afterStop = calls;
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(errors >= 2);
  assert.equal(backoffs[0], 30);
  assert.equal(backoffs[1], 60);
  assert.equal(calls, afterStop);
});

test('property test: 200 shuffled batches of colorless & colored rows never collide or drop', () => {
  const base = [
    { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 1 },
    { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 2 },
    { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 2 },
    { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: 'AETF', quantity: 3 },
    { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: ' aetf ', quantity: 4 },
    { warehouseId: 'LVF', materialCode: '003420', unit: 'MÉT', materialColor: '', quantity: 5 },
  ];
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const refSet = new Set(
    assignRowUidsByVariant('workshop_count', base, 'ws-fuzz').map((r) => kkEntityKey('workshop_count', r)),
  );
  assert.equal(refSet.size, base.length);
  for (let trial = 0; trial < 200; trial += 1) {
    const shuffled = [...base].sort(() => rand() - 0.5);
    const out = assignRowUidsByVariant('workshop_count', shuffled, 'ws-fuzz');
    assert.equal(out.length, base.length);
    const keySet = new Set(out.map((r) => kkEntityKey('workshop_count', r)));
    assert.deepEqual(keySet, refSet);
  }
});

test('P0-7: migrateLegacyRecords NEVER marks done=true when write fails even if target already has rows', async () => {
  const client = createMemoryKkClient();
  client.db.set('workspace_records', [
    { workspace_id: 'ws-1', entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1', unit: 'MÉT' } },
    { workspace_id: 'ws-1', entity_type: 'material', entity_key: '2', payload: { catalogNo: 2, materialCode: 'M2', unit: 'MÉT' } },
  ]);
  // Target đã có 2 dòng khác -> count >= source, nhưng dòng khóa '2' chưa có và ghi lỗi!
  client.db.set('kk_material', [
    { id: 'x1', workspace_id: 'ws-1', warehouse_id: '', entity_key: '10', payload: { catalogNo: 10 }, version: 1 },
    { id: 'x2', workspace_id: 'ws-1', warehouse_id: '', entity_key: '11', payload: { catalogNo: 11 }, version: 1 },
  ]);
  client.setForceInsertError({ code: '500', message: 'disk full' });

  const summary = await migrateLegacyRecords(client, 'ws-1', { types: ['material'] });
  assert.equal(summary.entities.material.writeFailed, true);
  assert.equal(summary.entities.material.done, false);
  const logRow = client.db.get('kk_migration_log').find((r) => r.entity_type === 'material');
  assert.equal(logRow.done, false);
  assert.equal(logRow.migrated_at, null);
});

test('P0-8: migrateLegacyRecords rerun is insert-only and NEVER overwrites newer cloud records', async () => {
  const client = createMemoryKkClient();
  client.db.set('workspace_records', [
    { workspace_id: 'ws-1', entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1', note: 'OLD-LEGACY' } },
    { workspace_id: 'ws-1', entity_type: 'material', entity_key: '2', payload: { catalogNo: 2, materialCode: 'M2', note: 'NEW-FROM-LEGACY' } },
  ]);
  client.db.set('kk_material', [
    { id: 'c1', workspace_id: 'ws-1', warehouse_id: '', entity_key: '1', material_code: 'M1', payload: { catalogNo: 1, materialCode: 'M1', note: 'CLOUD-EDITED-V5' }, version: 5 },
  ]);

  const summary = await migrateLegacyRecords(client, 'ws-1', { types: ['material'] });
  assert.equal(summary.entities.material.skippedExisting, 1);
  assert.equal(summary.entities.material.inserted, 1);
  assert.equal(summary.entities.material.done, true);

  const row1 = client.db.get('kk_material').find((r) => r.entity_key === '1');
  assert.equal(row1.version, 5);
  assert.equal(row1.payload.note, 'CLOUD-EDITED-V5');
  const row2 = client.db.get('kk_material').find((r) => r.entity_key === '2');
  assert.equal(row2.payload.note, 'NEW-FROM-LEGACY');
});

test('P0-4 RPC & P0-5 period lock error mapping', async () => {
  const calls = [];
  const rpcClient = createMemoryKkClient();
  rpcClient.rpc = async (name, args) => {
    calls.push({ name, args });
    if (args.p_expected_version === 1) {
      return { data: null, error: { code: '40001', message: 'kk_version_conflict' } };
    }
    return { data: [{ id: 'r1', entity_key: args.p_entity_key, version: args.p_expected_version + 1 }], error: null };
  };
  await assert.rejects(
    () => saveKkRecords(rpcClient, 'ws-1', { materials: [{ catalogNo: 1, materialCode: 'M1', version: 1 }] }, { changedTypes: ['material'] }),
    (err) => err instanceof ConflictError,
  );
  assert.equal(calls[0].name, 'kk_update_versioned');

  const ok = await saveKkRecords(rpcClient, 'ws-1', { materials: [{ catalogNo: 1, materialCode: 'M1', version: 2 }] }, { changedTypes: ['material'] });
  assert.equal(ok.results[0].version, 3);

  const lockErr = new RlsError('kk_workshop_count', 'insert', '42501', 'kk_period_locked: kỳ kiểm kê hiện tại của kho LAF đang khóa');
  assert.match(friendlyErrorMessage(lockErr), /đang khóa/);
});

test('P0-9: startKkPolling reports status failure/recovery and stateFingerprint tracks inventory version & dates', async () => {
  const s1 = { inventory: { 'LAF|1': { id: 'a', version: 1 } }, workshopCounts: { rows: [], dates: { LAF: '2026-12-01' }, warnings: [] } };
  const s2 = { inventory: { 'LAF|1': { id: 'a', version: 2 } }, workshopCounts: { rows: [], dates: { LAF: '2026-12-01' }, warnings: [] } };
  const s3 = { inventory: { 'LAF|1': { id: 'a', version: 1 } }, workshopCounts: { rows: [], dates: { LAF: '2026-12-02' }, warnings: [] } };
  assert.notEqual(stateFingerprint(s1), stateFingerprint(s2));
  assert.notEqual(stateFingerprint(s1), stateFingerprint(s3));

  const client = createMemoryKkClient();
  let fail = true;
  client.setFailOn(() => (fail ? { code: 'NET', message: 'net down' } : null));
  const statuses = [];
  const handle = startKkPolling(client, 'ws-1', null, () => {}, {
    intervalMs: 15,
    maxBackoffMs: 40,
    onStatusChange: (st) => statuses.push(st.ok),
  });
  await new Promise((r) => setTimeout(r, 30));
  fail = false;
  await new Promise((r) => setTimeout(r, 55));
  handle.stop();
  assert.equal(statuses[0], false);
  assert.equal(statuses.at(-1), true);
  assert.equal(handle.getStatus().consecutiveErrors, 0);
});

test('PR3: samePayload deep compares objects and arrays regardless of key order', () => {
  assert.equal(samePayload({ a: 1, b: { c: 2, d: [3, 4] } }, { b: { d: [3, 4], c: 2 }, a: 1 }), true);
  assert.equal(samePayload({ a: 1, b: 2 }, { a: 1, b: 3 }), false);
  assert.equal(samePayload({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(samePayload([1, 2], { 0: 1, 1: 2 }), false);
  assert.equal(samePayload(null, {}), false);
});

test('PR3: loadKkRecords handles PostgREST max-rows < 1000 via exact count and throws on count drift', async () => {
  const makePagedClient = ({ maxRows, drift }) => {
    const allMaterials = Array.from({ length: 1200 }, (_, i) => ({
      id: `id-${String(i).padStart(4, '0')}`,
      workspace_id: 'ws-1',
      warehouse_id: '',
      entity_key: String(i + 1),
      material_code: `M${i}`,
      unit: 'MÉT',
      payload: { catalogNo: i + 1 },
      version: 1,
    }));
    let materialCalls = 0;
    return {
      from(table) {
        const st = { table, range: [0, 999] };
        const api = {
          select() { return api; },
          eq() { return api; },
          order() { return api; },
          range(a, b) { st.range = [a, b]; return api; },
          then(resolve, reject) {
            Promise.resolve().then(() => {
              if (st.table !== 'kk_material') return { data: [], count: 0, error: null };
              materialCalls += 1;
              const start = st.range[0];
              const end = Math.min(st.range[1] + 1, start + maxRows);
              const count = drift && materialCalls > 1 ? allMaterials.length + 1 : allMaterials.length;
              return { data: allMaterials.slice(start, end), count, error: null };
            }).then(resolve, reject);
          },
        };
        return api;
      },
    };
  };

  const loaded = await loadKkRecords(makePagedClient({ maxRows: 250, drift: false }), 'ws-1');
  assert.equal(loaded.materials.length, 1200);
  assert.equal(loaded.__meta.pages.material, 5);

  await assert.rejects(
    () => loadKkRecords(makePagedClient({ maxRows: 500, drift: true }), 'ws-1'),
    /số dòng thay đổi trong lúc tải/,
  );
});

test('PR3: workshopCountRowUid distinguishes colorless rows by sourceRowStt with valid UUIDs', () => {
  const r1 = { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', sourceRowStt: '12' };
  const r2 = { warehouseId: 'LAF', materialCode: '003420', unit: 'MÉT', materialColor: '', sourceRowStt: '19' };
  const uid1 = workshopCountRowUid(r1, 0, 1, 'ws-1');
  const uid2 = workshopCountRowUid(r2, 0, 1, 'ws-1');
  assert.equal(isValidUuid(uid1), true);
  assert.equal(isValidUuid(uid2), true);
  assert.notEqual(uid1, uid2);
  assert.equal(uid1, workshopCountRowUid({ ...r1 }, 5, 1, 'ws-1'));
});

test('PR3: migrateLegacy validates expectedTotalCount, requirePristine, payloadMismatch, sourceChanged, and already-matched rerun', async () => {
  const legacyUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  // 1. expectedTotalCount mismatch
  {
    const client = createMemoryKkClient();
    client.db.set('workspace_members', [{ workspace_id: legacyUuid }]);
    client.db.set('workspace_records', [
      { workspace_id: legacyUuid, entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1' } },
    ]);
    await assert.rejects(
      () => migrateLegacy(client, 'ws-1', { expectedTotalCount: 2, types: ['material'] }),
      /expectedTotalCount/,
    );
  }

  // 2. requirePristine rejects non-empty target
  {
    const client = createMemoryKkClient();
    client.db.set('workspace_members', [{ workspace_id: legacyUuid }]);
    client.db.set('workspace_records', [
      { workspace_id: legacyUuid, entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1' } },
    ]);
    client.db.set('kk_material', [
      { id: 'old', workspace_id: 'ws-1', warehouse_id: '', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1' }, version: 1 },
    ]);
    await assert.rejects(
      () => migrateLegacy(client, 'ws-1', { expectedTotalCount: 1, requirePristine: true, types: ['material'] }),
      /requirePristine/,
    );
  }

  // 3. Successful migrate then already-matched rerun
  {
    const client = createMemoryKkClient();
    client.db.set('workspace_members', [{ workspace_id: legacyUuid }]);
    client.db.set('workspace_records', [
      { workspace_id: legacyUuid, entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1' } },
    ]);
    const first = await migrateLegacy(client, 'ws-1', { expectedTotalCount: 1, requirePristine: true, types: ['material'] });
    assert.equal(first.status, 'migrated');
    assert.equal(first.sourceWorkspaceId, legacyUuid);
    assert.equal(first.totalInserted, 1);
    const second = await migrateLegacy(client, 'ws-1', { expectedTotalCount: 1, types: ['material'] });
    assert.equal(second.status, 'already-matched');
    assert.equal(second.totalInserted, 0);
    assert.equal(second.totalSkippedExisting, 1);
  }

  // 4. payloadMismatch detected during read-back
  {
    const db = { workspace_records: [{ workspace_id: 'ws-1', entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1' } }], kk_material: [], kk_migration_log: [] };
    const client = {
      from(table) {
        const st = { table, op: 'select', payload: null };
        const api = {
          select() { return api; },
          eq() { return api; },
          order() { return api; },
          range() { return api; },
          insert(rows) {
            st.op = 'insert';
            // Corrupted payload persisted to target!
            db.kk_material.push(...rows.map((r) => ({ ...r, id: 'm1', payload: { ...r.payload, materialCode: 'CORRUPTED' } })));
            return api;
          },
          upsert(row) { st.op = 'upsert'; db.kk_migration_log.push(row); return api; },
          then(resolve, reject) {
            Promise.resolve().then(() => {
              if (st.op === 'insert') return { data: db.kk_material.map((r) => ({ id: r.id, version: 1, entity_key: r.entity_key })), error: null };
              if (st.op === 'upsert') return { data: null, error: null };
              return { data: db[st.table] || [], error: null };
            }).then(resolve, reject);
          },
        };
        return api;
      },
    };
    const summary = await migrateLegacyRecords(client, 'ws-1', { types: ['material'], expectedTotalCount: 1 });
    assert.equal(summary.entities.material.payloadMismatch, 1);
    assert.equal(summary.entities.material.done, false);
  }

  // 5. sourceChanged detected on legacy re-read
  {
    let legacyReads = 0;
    const target = [];
    const client = {
      from(table) {
        const st = { table, op: 'select' };
        const api = {
          select() { return api; },
          eq() { return api; },
          order() { return api; },
          range() { return api; },
          insert(rows) { st.op = 'insert'; target.push(...rows.map((r) => ({ ...r, id: 'm1' }))); return api; },
          upsert() { st.op = 'upsert'; return api; },
          then(resolve, reject) {
            Promise.resolve().then(() => {
              if (st.op === 'insert') return { data: target.map((r) => ({ id: r.id, version: 1, entity_key: r.entity_key })), error: null };
              if (st.op === 'upsert') return { data: null, error: null };
              if (st.table === 'workspace_records') {
                legacyReads += 1;
                return {
                  data: [{
                    workspace_id: 'ws-1',
                    entity_type: 'material',
                    entity_key: '1',
                    payload: { catalogNo: 1, materialCode: legacyReads === 1 ? 'M1' : 'M1-CHANGED' },
                  }],
                  error: null,
                };
              }
              return { data: target, error: null };
            }).then(resolve, reject);
          },
        };
        return api;
      },
    };
    const summary = await migrateLegacyRecords(client, 'ws-1', { types: ['material'], expectedTotalCount: 1 });
    assert.equal(summary.sourceChanged, true);
    assert.equal(summary.entities.material.done, false);
  }
});

test('PR3: compareSnapshotCounts sums duplicate counts (preserving null), exposes countColor, and applyManualCount rejects ambiguous matches while keeping row_uid', () => {
  const result = {
    hasSource: true,
    orderCount: 1,
    unmapped: [],
    summary: [
      { materialCode: 'M1', materialColor: '', unit: 'MÉT', quantity: 10 },
      { materialCode: 'M2', materialColor: '', unit: 'MÉT', quantity: 5 },
    ],
  };
  const counts = [
    { warehouseId: 'LAF', materialCode: 'M1', materialColor: '', unit: 'MÉT', quantity: 4, row_uid: '11111111-1111-4111-8111-111111111111' },
    { warehouseId: 'LAF', materialCode: 'M1', materialColor: '', unit: 'MÉT', quantity: 7, row_uid: '22222222-2222-4222-8222-222222222222' },
    { warehouseId: 'LAF', materialCode: 'M2', materialColor: '', unit: 'MÉT', quantity: null, row_uid: '33333333-3333-4333-8333-333333333333' },
    { warehouseId: 'LAF', materialCode: 'M2', materialColor: '', unit: 'MÉT', quantity: null, row_uid: '44444444-4444-4444-8444-444444444444' },
  ];
  const compared = compareSnapshotCounts(result, counts, 'LAF');
  const m1 = compared.find((r) => r.materialCode === 'M1');
  const m2 = compared.find((r) => r.materialCode === 'M2');
  assert.equal(m1.actual, 11);
  assert.equal(m1.countColor, '');
  assert.equal(m2.actual, null);

  // Ambiguous duplicate matches blocked
  const dupRes = applyManualCount(counts, 'LAF', { materialCode: 'M1', materialColor: '', unit: 'MÉT' }, '12');
  assert.match(dupRes.error, /Nhiều dòng đếm/);

  // Single match preserves row_uid
  const single = [{ warehouseId: 'LAF', materialCode: 'M1', materialColor: '', unit: 'MÉT', quantity: 4, row_uid: '11111111-1111-4111-8111-111111111111' }];
  const updated = applyManualCount(single, 'LAF', { materialCode: 'M1', materialColor: '', unit: 'MÉT' }, '9');
  assert.equal(updated.rows[0].quantity, 9);
  assert.equal(updated.rows[0].row_uid, '11111111-1111-4111-8111-111111111111');
});

test('PR3: readWorkshopCounts keeps colorless rows separated by sourceRowStt', async () => {
  const wb = new ExcelJS.Workbook();
  const cat = wb.addWorksheet('1_Danh_Muc_Va_Ma_Tran_BOM');
  cat.getCell(6, 1).value = 1;
  cat.getCell(6, 3).value = '003420';
  cat.getCell(6, 4).value = 'Vải test';
  cat.getCell(6, 5).value = 'Dùng chung';
  cat.getCell(6, 6).value = 'MÉT';
  cat.getCell(7, 1).value = 2;
  cat.getCell(7, 3).value = '003420';
  cat.getCell(7, 4).value = 'Vải test';
  cat.getCell(7, 5).value = 'Dùng chung';
  cat.getCell(7, 6).value = 'MÉT';

  for (const sheetName of ['2_Kho_Hoa_Mau', '3_Kho_Xuong_LAF', '4_Kho_Xuong_LVF']) {
    const s = wb.addWorksheet(sheetName);
    s.getCell(16, 2).value = 'STT DANH MỤC';
    s.getCell(16, 13).value = 'KIỂM KÊ THỰC TẾ';
    if (sheetName === '3_Kho_Xuong_LAF') {
      s.getCell(17, 2).value = 1;
      s.getCell(17, 13).value = 10;
      s.getCell(18, 2).value = 2;
      s.getCell(18, 13).value = 25;
    }
  }
  const buf = await wb.xlsx.writeBuffer();
  const fakeFile = { arrayBuffer: async () => buf };
  const parsed = await readWorkshopCounts(fakeFile);
  assert.equal(parsed.rows.length, 2);
  assert.deepEqual(parsed.rows.map((r) => r.sourceRowStt).sort(), ['1', '2']);
  assert.deepEqual(parsed.rows.map((r) => r.quantity).sort((a, b) => a - b), [10, 25]);
});

test('resolveLegacyWorkspaceId maps text kk_* workspace_id to legacy UUID from workspace_members and handles errors', async () => {
  const legacyUuid = '11111111-2222-4333-8444-555555555555';
  const secondUuid = '66666666-7777-4888-9999-000000000000';

  // Explicit valid / invalid
  const expOk = await resolveLegacyWorkspaceId({}, 'tvs-default', legacyUuid);
  assert.equal(expOk.workspaceId, legacyUuid);
  assert.equal(expOk.error, null);
  const expBad = await resolveLegacyWorkspaceId({}, 'tvs-default', 'not-a-uuid');
  assert.equal(expBad.workspaceId, null);
  assert.equal(expBad.error.reason, 'legacy_workspace_invalid');

  // Single member discovered automatically
  const singleClient = createMemoryKkClient();
  singleClient.db.set('workspace_members', [{ workspace_id: legacyUuid, created_at: '2026-01-01T00:00:00Z' }]);
  const rSingle = await resolveLegacyWorkspaceId(singleClient, 'tvs-default');
  assert.equal(rSingle.workspaceId, legacyUuid);
  assert.equal(rSingle.source, 'single_member');

  // Multiple members -> ambiguous
  const multiClient = createMemoryKkClient();
  multiClient.db.set('workspace_members', [
    { workspace_id: legacyUuid, created_at: '2026-01-01T00:00:00Z' },
    { workspace_id: secondUuid, created_at: '2026-01-02T00:00:00Z' },
  ]);
  const rMulti = await resolveLegacyWorkspaceId(multiClient, 'tvs-default');
  assert.equal(rMulti.workspaceId, null);
  assert.equal(rMulti.error.reason, 'legacy_workspace_ambiguous');
  assert.deepEqual(rMulti.candidates, [legacyUuid, secondUuid]);

  // Zero members + text target -> clear error instead of 11x 22P02
  const emptyClient = createMemoryKkClient();
  emptyClient.db.set('workspace_members', []);
  const rEmpty = await resolveLegacyWorkspaceId(emptyClient, 'tvs-default');
  assert.equal(rEmpty.workspaceId, null);
  assert.equal(rEmpty.error.reason, 'legacy_workspace_not_found');

  // Missing workspace_members table -> fallback to targetWorkspaceId (legacy fake clients)
  const noMembersClient = createMemoryKkClient({ missingTables: ['workspace_members'] });
  const rFallback = await resolveLegacyWorkspaceId(noMembersClient, 'ws-1');
  assert.equal(rFallback.workspaceId, 'ws-1');
  assert.equal(rFallback.error, null);
});

test('ensureMigrated discovers legacy UUID from workspace_members, migrates all 11 types insert-only into tvs-default, and reports detailed errors', async () => {
  const legacyUuid = '11111111-2222-4333-8444-555555555555';
  const client = createMemoryKkClient({ role: 'he_thong' });
  client.db.set('workspace_members', [{ workspace_id: legacyUuid, user_id: '00000000-0000-0000-0000-000000000001', role: 'owner' }]);
  client.db.set('workspace_records', [
    { workspace_id: legacyUuid, entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1', unit: 'MÉT', extra: { nested: 1, undef: undefined } } },
    { workspace_id: legacyUuid, entity_type: 'bom', entity_key: '1|LAF||P||||', payload: { catalogNo: 1, plant: 'LAF', productKey: 'P', rate: 1.5 } },
    { workspace_id: legacyUuid, entity_type: 'order', entity_key: 'ORD-1', payload: { orderNo: 'ORD-1', model: 'MOD', color: 'BLK', plant: 'LAF' } },
    { workspace_id: legacyUuid, entity_type: 'inventory', entity_key: 'LAF|1', payload: { catalogNo: 1, plant: 'LAF', received: 10, actual: 5 } },
    { workspace_id: legacyUuid, entity_type: 'norm', entity_key: '1|P|7||', payload: { catalogNo: 1, productKey: 'P', size: '7', process: '', rate: 0.2 } },
    { workspace_id: legacyUuid, entity_type: 'production_order', entity_key: 'b1|PO1|MOD|BLK', payload: { batchId: 'b1', orderNo: 'PO1', model: 'MOD', color: 'BLK', plannedQty: 100 } },
    { workspace_id: legacyUuid, entity_type: 'product_mapping', entity_key: 'P1', payload: { sourceProductCode: 'P1', productKey: 'MOD_BLK' } },
    { workspace_id: legacyUuid, entity_type: 'chemical_norm', entity_key: 'HOA_MAU_LAF|b1|1', payload: { warehouseId: 'HOA_MAU_LAF', batchId: 'b1', sourceRow: 1, materialCode: 'CHEM1', unit: 'KÍ' } },
    { workspace_id: legacyUuid, entity_type: 'import_meta', entity_key: 'workshop-bundle', payload: { taskId: 'workshop-bundle', rowCount: 1 } },
    { workspace_id: legacyUuid, entity_type: 'workshop_count', entity_key: 'LAF|M1|MÉT|', payload: { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 7 } },
    { workspace_id: legacyUuid, entity_type: 'material_issue', entity_key: 'LAF|PO1|CHẶT|M1|MÉT|', payload: { warehouseId: 'LAF', po: 'PO1', stage: 'CHẶT', materialCode: 'M1', unit: 'MÉT', issuedQty: 12 } },
  ]);

  const mig = await ensureMigrated(client, 'tvs-default', { role: 'he_thong' });
  assert.equal(mig.sourceWorkspaceId, legacyUuid);
  assert.equal(mig.targetWorkspaceId, 'tvs-default');
  assert.equal(mig.summary.errors.length, 0);
  for (const t of TYPES) {
    assert.equal(mig.summary.entities[t].done, true, `${t} must be done`);
    assert.equal(mig.summary.entities[t].inserted, 1, `${t} must insert 1`);
    assert.equal(mig.summary.entities[t].target, 1, `${t} must have 1 row in kk_*`);
  }
  assert.equal(client.deletedTables.includes('workspace_records'), false);
  assert.equal(client.db.get('workspace_records').length, 11);

  // Second run skips immediately because all 11 types are marked done
  const mig2 = await ensureMigrated(client, 'tvs-default', { role: 'he_thong' });
  assert.equal(mig2.skipped, true);
  assert.deepEqual(mig2.pending, []);

  // Verify detailed error object when payloadMismatch occurs
  const badDb = { workspace_records: [{ workspace_id: legacyUuid, entity_type: 'material', entity_key: '1', payload: { catalogNo: 1, materialCode: 'M1' } }], kk_material: [], kk_migration_log: [] };
  const badClient = {
    from(table) {
      const st = { table, op: 'select' };
      const api = {
        select() { return api; },
        eq() { return api; },
        order() { return api; },
        range() { return api; },
        insert(rows) {
          st.op = 'insert';
          badDb.kk_material.push(...rows.map((r) => ({ ...r, id: 'm1', payload: { ...r.payload, materialCode: 'BAD' } })));
          return api;
        },
        upsert() { st.op = 'upsert'; return api; },
        then(resolve, reject) {
          Promise.resolve().then(() => {
            if (st.op === 'insert') return { data: [{ id: 'm1', version: 1, entity_key: '1' }], error: null };
            if (st.op === 'upsert') return { data: null, error: null };
            return { data: badDb[st.table] || [], error: null };
          }).then(resolve, reject);
        },
      };
      return api;
    },
  };
  const badSummary = await migrateLegacyRecords(badClient, 'tvs-default', { sourceWorkspaceId: legacyUuid, types: ['material'] });
  const mismatchErr = badSummary.errors.find((e) => e.phase === 'verify_payload');
  assert.ok(mismatchErr);
  assert.equal(mismatchErr.code, 'PAYLOAD_MISMATCH');
  assert.equal(mismatchErr.table, 'kk_material');
  assert.match(mismatchErr.sampleKeys[0], /materialCode/);
});


