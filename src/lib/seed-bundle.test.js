import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  TYPES,
  ensureMigrated,
  isMissingTableError,
  migrateLegacyRecords,
} from './cloud.js';
import { inspectBundlePlan, seedFromBundle } from './seed-bundle.js';

function createSeedFakeClient(opts = {}) {
  const db = new Map();
  const deletedTables = [];
  let failInsertTable = opts.failInsertTable ?? null;
  let lastSelectOpts = null;

  const rowsOf = (table) => {
    if (!db.has(table)) db.set(table, []);
    return db.get(table);
  };

  return {
    db,
    deletedTables,
    getLastSelectOpts: () => lastSelectOpts,
    setFailInsertTable(t) { failInsertTable = t; },
    from(table) {
      const st = { table, op: null, payload: null, filters: [], range: null, selOpts: null };
      const api = {
        select(_cols, selOpts) {
          if (!st.op) {
            st.op = 'select';
            st.selOpts = selOpts || null;
            if (table === 'workspace_records') lastSelectOpts = selOpts || null;
          }
          return api;
        },
        insert(rows) { st.op = 'insert'; st.payload = Array.isArray(rows) ? rows : [rows]; return api; },
        upsert(row) { st.op = 'upsert'; st.payload = row; return api; },
        delete() { st.op = 'delete'; deletedTables.push(table); return api; },
        eq(c, v) { st.filters.push([c, v]); return api; },
        order() { return api; },
        limit(n) { st.range = [0, n - 1]; return api; },
        range(a, b) { st.range = [a, b]; return api; },
        then(resolve, reject) {
          Promise.resolve().then(() => {
            if (table === 'workspace_records' && opts.missingLegacy) {
              // Simulate real PostgREST HEAD 404 (empty message) vs GET PGRST205
              if (st.selOpts?.head) {
                return { data: null, error: { message: '', status: 404 } };
              }
              return { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.workspace_records' in the schema cache" } };
            }
            if (table === 'kk_user_roles') {
              return { data: [{ role: opts.role ?? 'he_thong' }], error: null };
            }
            const rows = rowsOf(table);
            const match = (r) => st.filters.every(([c, v]) => r[c] === v);

            if (st.op === 'select') {
              const filtered = rows.filter(match);
              const out = st.range ? filtered.slice(st.range[0], st.range[1] + 1) : filtered;
              return { data: out, count: filtered.length, error: null };
            }
            if (st.op === 'insert') {
              if (failInsertTable === table) {
                return { data: null, error: { code: '42501', message: `permission denied for table ${table}` } };
              }
              const inserted = [];
              for (const r of st.payload) {
                if (rows.some((x) => x.workspace_id === r.workspace_id && x.entity_key === r.entity_key)) {
                  return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
                }
                const saved = {
                  ...r,
                  id: r.id ?? `${table}-${rows.length + 1}`,
                  version: r.version ?? 1,
                  payload: r.payload !== undefined ? JSON.parse(JSON.stringify(r.payload)) : {},
                };
                rows.push(saved);
                inserted.push({ id: saved.id, version: saved.version, entity_key: saved.entity_key });
              }
              return { data: inserted, error: null };
            }
            if (st.op === 'upsert') {
              const r = st.payload;
              const idx = rows.findIndex((x) => x.entity_type === r.entity_type && x.workspace_id === r.workspace_id);
              if (idx >= 0) rows[idx] = { ...rows[idx], ...r };
              else rows.push({ ...r });
              return { data: [r], error: null };
            }
            return { data: null, error: { code: 'UNSUPPORTED', message: st.op } };
          }).then(resolve, reject);
        },
      };
      return api;
    },
  };
}

test('isMissingTableError detects PGRST205, 42P01, and HTTP 404 empty HEAD error', () => {
  assert.equal(isMissingTableError({ code: 'PGRST205', message: '' }), true);
  assert.equal(isMissingTableError({ code: '42P01', message: 'relation does not exist' }), true);
  assert.equal(isMissingTableError({ message: '', status: 404 }), true);
  assert.equal(isMissingTableError({ message: '', statusCode: 404 }), true);
  assert.equal(isMissingTableError({ code: '42501', message: 'permission denied' }), false);
});

test('ensureMigrated uses GET probe (not HEAD) and handles PGRST205 without 11 errors', async () => {
  const client = createSeedFakeClient({ missingLegacy: true });
  const res = await ensureMigrated(client, 'tvs-default', { role: 'he_thong' });
  assert.equal(client.getLastSelectOpts()?.head, undefined);
  assert.deepEqual(res, { skipped: true, reason: 'no_legacy_table' });
  assert.equal(client.db.get('kk_migration_log').length, TYPES.length);
  assert.ok(client.db.get('kk_migration_log').every((l) => l.done === true && l.source_count === 0));

  // Direct migrateLegacyRecords call also short-circuits on PGRST205 (1 error, not 11)
  const direct = await migrateLegacyRecords(client, 'tvs-default', { sourceWorkspaceId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(direct.legacyTableMissing, true);
  assert.equal(direct.errors.length, 1);
  assert.equal(direct.errors[0].code, 'PGRST205');
});

test('seedFromBundle seeds entire real-data-bundle.json insert-only into all 11 kk_* tables, reconciles counts, and skips existing on rerun', async () => {
  const rawBundle = JSON.parse(readFileSync('public/real-data-bundle.json', 'utf8'));
  const plan = inspectBundlePlan(rawBundle, 'tvs-default');
  assert.equal(plan.errors.length, 0);
  assert.equal(plan.totalSource, 36669);
  assert.equal(plan.totalUnique, 36669);

  const client = createSeedFakeClient();
  // Pre-seed 1 newer cloud row in kk_material to prove insert-only never overwrites it
  client.db.set('kk_material', [{
    id: 'cloud-existing-1',
    workspace_id: 'tvs-default',
    warehouse_id: '',
    entity_key: '1',
    material_code: 'CLOUD-CUSTOM',
    version: 7,
    payload: { catalogNo: 1, materialCode: 'CLOUD-CUSTOM', note: 'keep-me' },
  }]);

  const first = await seedFromBundle(client, 'tvs-default', rawBundle, {
    sourceFile: 'real-data-bundle.json',
    verifyPayload: false, // Full payload check tested on smaller fixture below to keep test fast
  });
  assert.equal(first.status, 'seeded');
  assert.equal(first.errors.length, 0);
  assert.equal(first.totalSource, 36669);
  assert.equal(first.totalInserted, 36668);
  assert.equal(first.totalSkippedExisting, 1);
  assert.equal(first.totalTarget, 36669);
  assert.equal(first.entities.material.target, 400);
  assert.equal(first.entities.bom.target, 25);
  assert.equal(first.entities.order.target, 0);
  assert.equal(first.entities.inventory.target, 401);
  assert.equal(first.entities.norm.target, 56);
  assert.equal(first.entities.production_order.target, 226);
  assert.equal(first.entities.product_mapping.target, 0);
  assert.equal(first.entities.chemical_norm.target, 28732);
  assert.equal(first.entities.import_meta.target, 6);
  assert.equal(first.entities.workshop_count.target, 70);
  assert.equal(first.entities.material_issue.target, 6753);
  assert.equal(client.deletedTables.length, 0);

  // Newer cloud record stayed untouched
  const kept = client.db.get('kk_material').find((r) => r.entity_key === '1');
  assert.equal(kept.version, 7);
  assert.equal(kept.payload.note, 'keep-me');

  // Rerun is strictly idempotent: 0 inserted, 36669 skipped
  const second = await seedFromBundle(client, 'tvs-default', rawBundle, { verifyPayload: false });
  assert.equal(second.status, 'already-matched');
  assert.equal(second.totalInserted, 0);
  assert.equal(second.totalSkippedExisting, 36669);
  assert.equal(second.totalTarget, 36669);
});

test('seedFromBundle verifies payload read-back and reports failed writes clearly', async () => {
  const miniBundle = {
    materials: [{ catalogNo: 1, materialCode: 'M1', unit: 'MÉT' }],
    bom: [{ catalogNo: 1, plant: 'LAF', productKey: 'P', rate: 1.5 }],
    workshopCounts: { rows: [{ warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT', materialColor: '', quantity: 0 }] },
    materialIssues: [{ warehouseId: 'LAF', po: '', stage: '', materialCode: 'M1', unit: 'MÉT', issuedQty: 5 }],
  };
  const okClient = createSeedFakeClient();
  const ok = await seedFromBundle(okClient, 'tvs-default', miniBundle, { verifyPayload: true });
  assert.equal(ok.status, 'seeded');
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.entities.workshop_count.target, 1);
  assert.equal(ok.entities.material_issue.target, 1);

  const failClient = createSeedFakeClient({ failInsertTable: 'kk_bom' });
  const failed = await seedFromBundle(failClient, 'tvs-default', miniBundle, { verifyPayload: true });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.entities.bom.done, false);
  assert.equal(failed.entities.bom.writeFailed, true);
  assert.equal(failed.errors[0].table, 'kk_bom');
  assert.equal(failed.errors[0].code, '42501');
});
