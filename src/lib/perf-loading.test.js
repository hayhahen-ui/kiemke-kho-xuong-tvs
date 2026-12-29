import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORE_TYPES,
  HEAVY_TYPES,
  TABLE_BY_TYPE,
  TYPES,
  fetchAllRows,
  fetchKkFingerprint,
  friendlyErrorMessage,
  loadKkCoreRecords,
  loadKkTableRows,
  startKkPolling,
} from './cloud.js';

function createKeysetClient(tables = {}, opts = {}) {
  const queries = [];
  let rpcCalls = 0;

  return {
    queries,
    getRpcCalls: () => rpcCalls,
    async rpc(name, args) {
      rpcCalls += 1;
      if (opts.rpcHandler) return opts.rpcHandler(name, args);
      if (opts.missingRpc) return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } };
      const data = TYPES.map((t) => {
        const tbl = TABLE_BY_TYPE[t];
        const rows = (tables[tbl] || []).filter((r) => r.workspace_id === args.p_workspace_id);
        let maxUpdated = '';
        let maxVer = 0;
        for (const r of rows) {
          if ((r.updated_at || '') > maxUpdated) maxUpdated = r.updated_at || '';
          if ((r.version || 0) > maxVer) maxVer = r.version || 0;
        }
        return { table_name: tbl, row_count: rows.length, max_updated_at: maxUpdated || null, max_version: maxVer || null };
      });
      return { data, error: null };
    },
    from(table) {
      const st = { table, columns: '*', countOpt: null, filters: [], gtId: null, limitN: null, orderBy: null, ascending: true };
      const api = {
        select(cols, selOpts) {
          st.columns = cols;
          st.countOpt = selOpts?.count || null;
          return api;
        },
        eq(c, v) { st.filters.push([c, v]); return api; },
        gt(c, v) { if (c === 'id') st.gtId = v; return api; },
        order(c, o = {}) { st.orderBy = c; st.ascending = o.ascending !== false; return api; },
        limit(n) { st.limitN = n; return api; },
        then(resolve, reject) {
          Promise.resolve().then(() => {
            queries.push({ table: st.table, columns: st.columns, countOpt: st.countOpt, filters: [...st.filters], gtId: st.gtId, limitN: st.limitN });
            let rows = (tables[st.table] || []).filter((r) => st.filters.every(([c, v]) => r[c] === v));
            const total = rows.length;
            if (st.orderBy) {
              rows = [...rows].sort((a, b) => {
                const av = String(a[st.orderBy] ?? '');
                const bv = String(b[st.orderBy] ?? '');
                return (av < bv ? -1 : av > bv ? 1 : 0) * (st.ascending ? 1 : -1);
              });
            }
            if (st.gtId !== null) rows = rows.filter((r) => String(r.id) > String(st.gtId));
            const out = st.limitN != null ? rows.slice(0, st.limitN) : rows;
            return { data: out, count: st.countOpt === 'exact' ? total : null, error: null };
          }).then(resolve, reject);
        },
      };
      return api;
    },
  };
}

test('fetchAllRows uses keyset pagination (.gt id) and requests count: exact ONLY on page 1', async () => {
  const rows = Array.from({ length: 2500 }, (_, i) => ({
    id: `id-${String(i).padStart(5, '0')}`,
    workspace_id: 'tvs-default',
    warehouse_id: i % 2 === 0 ? 'LAF' : 'LVF',
    entity_key: `k-${i}`,
    payload: { i },
  }));
  const client = createKeysetClient({ kk_chemical_norm: rows });

  const res = await fetchAllRows(client, 'kk_chemical_norm', 'tvs-default', null, { pageSize: 1000 });
  assert.equal(res.rows.length, 2500);
  assert.equal(res.pages, 3);
  assert.equal(client.queries[0].countOpt, 'exact');
  assert.equal(client.queries[0].gtId, null);
  assert.equal(client.queries[1].countOpt, null);
  assert.equal(client.queries[1].gtId, 'id-00999');
  assert.equal(client.queries[2].countOpt, null);
  assert.equal(client.queries[2].gtId, 'id-01999');
});

test('loadKkCoreRecords skips heavy tables and loadKkTableRows filters by warehouseId', async () => {
  const tables = {
    kk_material: [{ id: 'm1', workspace_id: 'tvs-default', warehouse_id: '', entity_key: '1', payload: { catalogNo: 1 }, version: 1, updated_at: '2026-12-29T00:00:00Z' }],
    kk_chemical_norm: [
      { id: 'c1', workspace_id: 'tvs-default', warehouse_id: 'LAF', entity_key: 'LAF|1', payload: { warehouseId: 'LAF' }, version: 1, updated_at: '2026-12-29T00:00:00Z' },
      { id: 'c2', workspace_id: 'tvs-default', warehouse_id: 'LVF', entity_key: 'LVF|1', payload: { warehouseId: 'LVF' }, version: 1, updated_at: '2026-12-29T00:00:00Z' },
    ],
    kk_material_issue: [
      { id: 'i1', workspace_id: 'tvs-default', warehouse_id: 'LAF', entity_key: 'LAF|||||', payload: { warehouseId: 'LAF' }, row_uid: '11111111-1111-4111-8111-111111111111', version: 1, updated_at: '2026-12-29T00:00:00Z' },
    ],
  };
  const client = createKeysetClient(tables);
  const core = await loadKkCoreRecords(client, 'tvs-default');
  assert.equal(core.materials.length, 1);
  assert.equal(core.chemicalNorms.length, 0);
  assert.equal(core.materialIssues.length, 0);
  assert.equal(client.queries.some((q) => q.table === 'kk_chemical_norm' || q.table === 'kk_material_issue'), false);
  assert.equal(CORE_TYPES.length, 9);
  assert.equal(HEAVY_TYPES.size, 2);

  const lafChem = await loadKkTableRows(client, 'tvs-default', 'chemical_norm', { warehouseId: 'LAF' });
  assert.equal(lafChem.rows.length, 1);
  assert.equal(lafChem.rows[0].warehouseId, 'LAF');
});

test('fetchKkFingerprint prefers single-trip RPC and falls back to metadata-only core queries when RPC missing', async () => {
  const tables = {
    kk_material: [{ id: 'm1', workspace_id: 'tvs-default', version: 2, updated_at: '2026-12-29T01:00:00Z' }],
    kk_chemical_norm: [{ id: 'c1', workspace_id: 'tvs-default', version: 1, updated_at: '2026-12-29T01:00:00Z' }],
  };
  const rpcClient = createKeysetClient(tables);
  const fp1 = await fetchKkFingerprint(rpcClient, 'tvs-default', { includeHeavy: true });
  assert.equal(fp1.source, 'rpc');
  assert.equal(rpcClient.getRpcCalls(), 1);
  assert.equal(rpcClient.queries.length, 0);
  assert.equal(fp1.byType.material, '1:2026-12-29T01:00:00Z:2');
  assert.equal(fp1.byType.chemical_norm, '1:2026-12-29T01:00:00Z:1');

  // Missing RPC falls back to metadata (updated_at,version only) and skips HEAVY_TYPES completely
  const fbClient = createKeysetClient(tables, { missingRpc: true });
  const fp2 = await fetchKkFingerprint(fbClient, 'tvs-default', { includeHeavy: true });
  assert.equal(fp2.source, 'metadata');
  assert.equal(fbClient.getRpcCalls(), 1);
  assert.equal(fbClient.queries.every((q) => q.columns === 'updated_at,version' && q.limitN === 1), true);
  assert.equal(fbClient.queries.some((q) => q.table === 'kk_chemical_norm' || q.table === 'kk_material_issue'), false);

  // Subsequent call remembers missing RPC -> zero wasted RPC calls
  await fetchKkFingerprint(fbClient, 'tvs-default', { includeHeavy: true });
  assert.equal(fbClient.getRpcCalls(), 1);
});

test('startKkPolling lightweight mode reloads ONLY changed core tables and invalidates heavy tables via callback', async () => {
  const tables = {
    kk_material: [{ id: 'm1', workspace_id: 'tvs-default', warehouse_id: '', entity_key: '1', payload: { catalogNo: 1 }, version: 1, updated_at: '2026-12-29T01:00:00Z' }],
    kk_workshop_count: [{ id: 'w1', workspace_id: 'tvs-default', warehouse_id: 'LAF', entity_key: 'LAF|M1|MÉT||11111111-1111-4111-8111-111111111111', material_code: 'M1', unit: 'MÉT', row_uid: '11111111-1111-4111-8111-111111111111', payload: { warehouseId: 'LAF', materialCode: 'M1', unit: 'MÉT' }, version: 1, updated_at: '2026-12-29T01:00:00Z' }],
    kk_chemical_norm: [{ id: 'c1', workspace_id: 'tvs-default', warehouse_id: 'LAF', entity_key: 'LAF|1', payload: { warehouseId: 'LAF' }, version: 1, updated_at: '2026-12-29T01:00:00Z' }],
  };
  const client = createKeysetClient(tables);
  const initialFp = await fetchKkFingerprint(client, 'tvs-default', { includeHeavy: true });

  const changedCore = [];
  const changedHeavy = [];
  const handle = startKkPolling(client, 'tvs-default', null, null, {
    lightweight: true,
    skipInitialTick: true,
    initialFingerprint: initialFp,
    intervalMs: 25,
    onTablesChanged: (map) => changedCore.push(...Object.keys(map)),
    onHeavyChanged: (types) => changedHeavy.push(...types),
  });

  // 1st tick: nothing changed -> 0 table row queries
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(client.queries.length, 0);

  // Mutate workshop_count + chemical_norm
  tables.kk_workshop_count[0].version = 2;
  tables.kk_workshop_count[0].updated_at = '2026-12-29T02:00:00Z';
  tables.kk_chemical_norm[0].version = 2;
  tables.kk_chemical_norm[0].updated_at = '2026-12-29T02:00:00Z';

  await new Promise((r) => setTimeout(r, 50));
  handle.stop();

  assert.deepEqual(changedCore, ['workshop_count']);
  assert.deepEqual(changedHeavy, ['chemical_norm']);
  // Only kk_workshop_count rows were fetched; kk_chemical_norm rows were NEVER downloaded by polling!
  assert.deepEqual(client.queries.map((q) => q.table), ['kk_workshop_count']);
});

test('friendlyErrorMessage translates PostgreSQL 57014 statement timeout to Vietnamese', () => {
  const msg = friendlyErrorMessage({ code: '57014', message: 'canceling statement due to statement timeout' });
  assert.match(msg, /57014/);
  assert.match(msg, /supabase-kk-perf-indexes\.sql/);
});
