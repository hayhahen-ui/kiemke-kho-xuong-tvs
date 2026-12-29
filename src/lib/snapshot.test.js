import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { ConflictError, RlsError } from './cloud.js';
import { createSnapshotWorkbook } from './inventory-snapshot.js';
import {
  SNAPSHOT_DISCLAIMER,
  createSnapshot,
  exportSnapshotMeta,
  isCountEditable,
  latestSnapshotForWarehouse,
  lockSnapshot,
  lockedMessage,
  saveSnapshotCounts,
  uiError,
  unlockSnapshot,
} from './snapshot.js';

// Fake client mô phỏng trigger khóa kỳ + audit (trigger/RLS thật phải test trên Postgres/Supabase)
function createSnapshotFakeClient(initialRole = 'he_thong') {
  const db = new Map();
  let role = initialRole;
  let uid = '00000000-0000-0000-0000-000000000001';

  const rowsOf = (table) => {
    if (!db.has(table)) db.set(table, []);
    return db.get(table);
  };

  return {
    db,
    setRole(nextRole, nextUid) {
      role = nextRole;
      if (nextUid) uid = nextUid;
    },
    from(table) {
      const st = { table, op: null, payload: null, filters: [], orderBy: null, range: null, single: false };
      const api = {
        select() { if (!st.op) st.op = 'select'; return api; },
        insert(r) { st.op = 'insert'; st.payload = Array.isArray(r) ? r : [r]; return api; },
        update(r) { st.op = 'update'; st.payload = r; return api; },
        delete() { st.op = 'delete'; return api; },
        eq(c, v) { st.filters.push([c, v]); return api; },
        order(c, { ascending = true } = {}) { st.orderBy = { c, ascending }; return api; },
        range(a, b) { st.range = [a, b]; return api; },
        maybeSingle() { st.single = true; return api; },
        then(resolve, reject) { Promise.resolve().then(() => exec(st)).then(resolve, reject); },
      };
      return api;
    },
  };

  function exec(st) {
    const rows = rowsOf(st.table);
    const match = (r) => st.filters.every(([c, v]) => r[c] === v);

    if (st.op === 'select') {
      let out = rows.filter(match);
      if (st.orderBy) {
        const { c, ascending } = st.orderBy;
        out = [...out].sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (ascending ? 1 : -1));
      }
      if (st.range) out = out.slice(st.range[0], st.range[1] + 1);
      return { data: st.single ? (out[0] ?? null) : out, error: null };
    }

    if (st.op === 'insert') {
      if (st.table === 'kk_snapshot_counts') {
        const snapRows = rowsOf('kk_snapshots');
        for (const r of st.payload) {
          const snap = snapRows.find((s) => s.id === r.snapshot_id);
          if (snap && snap.status === 'locked') {
            return { data: null, error: { code: '42501', message: 'kk_snapshot_counts_guard_locked: kỳ đã khóa' } };
          }
        }
      }
      if (st.table === 'kk_snapshots' && role === 'viewer') {
        return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
      }
      const inserted = [];
      for (const r of st.payload) {
        if (st.table === 'kk_snapshots' && rows.some((x) => x.workspace_id === r.workspace_id && x.period_code === r.period_code)) {
          return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        const now = new Date().toISOString();
        const row = { id: r.id ?? crypto.randomUUID(), version: 1, created_at: now, updated_at: now, created_by: uid, ...r };
        rows.push(row);
        inserted.push(row);
      }
      return { data: st.single ? inserted[0] : inserted, error: null };
    }

    if (st.op === 'update') {
      if (st.table === 'kk_snapshot_counts') {
        const snapRows = rowsOf('kk_snapshots');
        for (const r of rows.filter(match)) {
          const snap = snapRows.find((s) => s.id === r.snapshot_id);
          if (snap && snap.status === 'locked') {
            return { data: null, error: { code: '42501', message: 'kk_snapshot_counts_guard_locked: kỳ đã khóa' } };
          }
        }
      }
      if (st.table === 'kk_snapshots' && role !== 'he_thong') {
        return { data: null, error: { code: '42501', message: 'kk_snapshots_guard_status: chỉ he_thong được khóa/mở kỳ' } };
      }
      const updated = [];
      for (const r of rows) {
        if (!match(r)) continue;
        const oldStatus = r.status;
        Object.assign(r, st.payload);
        r.version = Number(r.version ?? 1) + 1;
        r.updated_at = new Date().toISOString();
        if (st.table === 'kk_snapshots' && r.status !== oldStatus) {
          if (r.status === 'locked') {
            r.locked_by = uid;
            r.locked_at = r.updated_at;
          } else {
            r.unlocked_by = uid;
            r.unlocked_at = r.updated_at;
          }
          rowsOf('kk_audit_log').push({
            id: rowsOf('kk_audit_log').length + 1,
            workspace_id: r.workspace_id,
            table_name: 'kk_snapshots',
            op: r.status === 'locked' ? 'lock' : 'unlock',
            row_id: r.id,
            actor: uid,
            role,
            at: r.updated_at,
          });
        }
        updated.push(r);
      }
      return { data: st.single ? (updated[0] ?? null) : updated, error: null };
    }

    return { data: null, error: { code: 'UNKNOWN', message: 'unsupported' } };
  }
}

test('createSnapshot validates warehouseIds and baseQtySource, handles duplicate period', async () => {
  const client = createSnapshotFakeClient('he_thong');
  await assert.rejects(
    () => createSnapshot(client, { workspaceId: 'ws-1', periodCode: '2026-12', cutoffAt: '2026-12-29T00:00:00Z', warehouseIds: [], baseQtySource: 'don' }),
    /ít nhất 1 kho/,
  );
  await assert.rejects(
    () => createSnapshot(client, { workspaceId: 'ws-1', periodCode: '2026-12', cutoffAt: '2026-12-29T00:00:00Z', warehouseIds: ['LAF'], baseQtySource: 'invalid' }),
    /không hợp lệ/,
  );
  const created = await createSnapshot(client, {
    workspaceId: 'ws-1',
    periodCode: '2026-12-W4',
    cutoffAt: '2026-12-29T00:00:00Z',
    warehouseIds: ['HOA_MAU_LAF', 'HOA_MAU_LVF', 'LAF', 'LVF'],
    baseQtySource: 'don',
  });
  assert.equal(created.snapshot.status, 'open');
  assert.equal(created.disclaimer, SNAPSHOT_DISCLAIMER);

  await assert.rejects(
    () => createSnapshot(client, {
      workspaceId: 'ws-1',
      periodCode: '2026-12-W4',
      cutoffAt: '2026-12-29T00:00:00Z',
      warehouseIds: ['LAF'],
      baseQtySource: 'don',
    }),
    (err) => err instanceof ConflictError,
  );
});

test('locked snapshot blocks count inserts/updates and only he_thong can lock/unlock with audit', async () => {
  const client = createSnapshotFakeClient('he_thong');
  const { snapshot } = await createSnapshot(client, {
    workspaceId: 'ws-1',
    periodCode: 'KY-1',
    cutoffAt: '2026-12-29T08:00:00Z',
    warehouseIds: ['LAF', 'LVF'],
    baseQtySource: 'wip',
  });

  await saveSnapshotCounts(client, 'ws-1', snapshot.id, [
    { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 10, baseQty: 12 },
    { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: null, baseQty: 12 },
  ]);

  // viewer không thể khóa kỳ
  client.setRole('viewer', 'u-viewer');
  await assert.rejects(() => lockSnapshot(client, snapshot.id, 1), (err) => err instanceof RlsError);

  // he_thong khóa kỳ -> version 2 + audit 'lock'
  client.setRole('he_thong', 'u-admin');
  const locked = await lockSnapshot(client, snapshot.id, 1);
  assert.equal(locked.snapshot.status, 'locked');
  assert.equal(locked.snapshot.version, 2);
  assert.equal(isCountEditable(locked.snapshot), false);
  assert.match(lockedMessage(locked.snapshot), /đã khóa/);

  // thêm số đếm vào kỳ locked bị chặn
  await assert.rejects(
    () => saveSnapshotCounts(client, 'ws-1', snapshot.id, [{ warehouseId: 'LAF', materialCode: 'M2', unit: 'KÍ', quantity: 5 }]),
    (err) => err instanceof RlsError && /đã khóa/.test(uiError(err)),
  );

  // viewer không thể mở khóa
  client.setRole('viewer', 'u-viewer');
  await assert.rejects(() => unlockSnapshot(client, snapshot.id, 2), (err) => err instanceof RlsError);

  // he_thong mở khóa -> version 3 + audit 'unlock'
  client.setRole('he_thong', 'u-admin');
  const unlocked = await unlockSnapshot(client, snapshot.id, 2);
  assert.equal(unlocked.snapshot.status, 'open');
  assert.equal(unlocked.snapshot.version, 3);
  assert.equal(isCountEditable(unlocked.snapshot), true);

  // version cũ -> ConflictError
  await assert.rejects(() => unlockSnapshot(client, snapshot.id, 2), (err) => err instanceof ConflictError);

  const auditOps = client.db.get('kk_audit_log').map((a) => `${a.op}:${a.role}`);
  assert.deepEqual(auditOps, ['lock:he_thong', 'unlock:he_thong']);
});

test('exportSnapshotMeta paginates > 1000 rows, includes verbatim disclaimer, and handles L23 error', async () => {
  const client = createSnapshotFakeClient('he_thong');
  const { snapshot } = await createSnapshot(client, {
    workspaceId: 'ws-1',
    periodCode: 'KY-EXP',
    cutoffAt: '2026-12-29T10:00:00Z',
    warehouseIds: ['HOA_MAU_LAF', 'HOA_MAU_LVF', 'LAF', 'LVF'],
    baseQtySource: 'don',
    sourceFiles: [{ name: 'TIEN-DO-SX-DONHANG.xlsx', sha256: 'abc' }],
  });
  const many = Array.from({ length: 1050 }, (_, i) => ({
    warehouseId: 'LAF',
    materialCode: `M${i}`,
    unit: 'MÉT',
    materialColor: '',
    quantity: i,
    baseQty: i + 1,
  }));
  await saveSnapshotCounts(client, 'ws-1', snapshot.id, many);

  const meta = await exportSnapshotMeta(client, snapshot.id);
  assert.equal(meta.disclaimer, 'Tồn lý thuyết theo định mức × đơn dở dang — không chứng minh tồn sổ hay vật tư đã lĩnh thực tế');
  assert.equal(meta.countsCount, 1050);
  assert.equal(meta.counts.length, 1050);

  await assert.rejects(() => exportSnapshotMeta(client, 'missing-id'), /không tồn tại hoặc không có quyền đọc/);
});

test('createSnapshotWorkbook writes verbatim disclaimer into ThongTin sheet', async () => {
  const buf = await createSnapshotWorkbook(
    { stage: 'Chặt', summary: [], rows: [], unmapped: [] },
    { asOf: '2026-12-29T10:00', warehouse: 'Kho xưởng LAF', modeLabel: 'SL đơn hàng', productionOrders: [], materialIssues: [] },
  );
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const info = wb.getWorksheet('ThongTin');
  const texts = [];
  info.eachRow((row) => texts.push(String(row.getCell(2).value || '')));
  assert.ok(texts.includes(SNAPSHOT_DISCLAIMER));
});

test('P0-5: latestSnapshotForWarehouse picks latest period per warehouse', () => {
  const snaps = [
    { id: 's1', warehouse_ids: ['LAF', 'LVF'], cutoff_at: '2026-11-30T00:00:00Z', created_at: '2026-11-30T01:00:00Z', status: 'locked' },
    { id: 's2', warehouse_ids: ['LAF'], cutoff_at: '2026-12-15T00:00:00Z', created_at: '2026-12-15T01:00:00Z', status: 'open' },
  ];
  assert.equal(latestSnapshotForWarehouse(snaps, 'LAF').id, 's2');
  assert.equal(latestSnapshotForWarehouse(snaps, 'LAF').status, 'open');
  assert.equal(latestSnapshotForWarehouse(snaps, 'LVF').id, 's1');
  assert.equal(latestSnapshotForWarehouse(snaps, 'LVF').status, 'locked');
  assert.equal(latestSnapshotForWarehouse(snaps, 'HOA_MAU_LAF'), null);
});

test('P0-4/P0-6: lockSnapshot/unlockSnapshot use kk_set_snapshot_status RPC and map 40001 to ConflictError', async () => {
  const calls = [];
  const client = {
    async rpc(name, args) {
      calls.push({ name, args });
      if (args.p_expected_version === 1) {
        return { data: null, error: { code: '40001', message: 'kk_version_conflict' } };
      }
      return {
        data: [{ id: args.p_snapshot_id, status: args.p_target_status, version: args.p_expected_version + 1, period_code: 'KY-1' }],
        error: null,
      };
    },
  };
  await assert.rejects(() => lockSnapshot(client, 's1', 1, '   '), /lý do/);
  await assert.rejects(() => lockSnapshot(client, 's1', 1, 'Chốt thử v1'), (e) => e instanceof ConflictError);
  assert.equal(calls[0].name, 'kk_set_snapshot_status');
  assert.equal(calls[0].args.p_reason, 'Chốt thử v1');
  const res = await lockSnapshot(client, 's1', 2, 'Chốt kỳ tháng 12');
  assert.equal(res.snapshot.status, 'locked');
  assert.equal(res.snapshot.version, 3);
  assert.equal(calls[1].args.p_reason, 'Chốt kỳ tháng 12');
});
