// Integration tests for the disposable local Supabase stack named tvs-isolated.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  TYPES, applyAndVerify, ensureWorkspace, keyFor, loadWorkspaceRecords, readHead, saveWorkspaceRecords,
} from '../src/lib/cloud.js';
import { migrateLegacy } from '../src/lib/migrate.js';

const args = ['exec', '-i', 'supabase_db_tvs-isolated', 'psql', '-XAtq', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'];
function sql(input) {
  return execFileSync('docker', args, { input, encoding: 'utf8' }).trim();
}

const workspace = randomUUID();
const other = randomUUID();
const period = 'T1';
const roles = ['he_thong', 'hoa_mau', 'laf', 'lvf', 'dinh_muc', 'thu_mua', 'viewer'];
const users = {};
function client() {
  return createClient('http://127.0.0.1:54321', process.env.KK_LOCAL_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
const db = role => users[role].client;
const load = () => loadWorkspaceRecords(db('he_thong'), workspace);
const sample = (warehouseId, quantity = 0) => ({
  warehouseId, materialCode: '001', unit: 'kg', materialColor: '', quantity, row_uid: warehouseId + '|001|kg|',
});
const change = (type, payload, version = 0) => ({
  [type]: [{ row_uid: keyFor(type, payload), version, payload }],
});
function rpc(role, revision, changes, action = 'save', ws = workspace) {
  return db(role).rpc('kk_apply', {
    p_workspace: ws, p_period: period, p_revision: revision, p_action: action, p_changes: changes, p_reason: 'test',
  });
}

await test('Local Supabase Auth creates seven roles plus a second workspace admin', async () => {
  assert.equal(sql("select count(*) from pg_tables where schemaname='public' and left(tablename,3)='kk_';"), '14');
  for (const role of [...roles, 'outside']) {
    const api = client();
    const { data, error } = await api.auth.signUp({ email: randomUUID() + '@example.com', password: randomUUID() });
    assert.ifError(error);
    assert.ok(data.session);
    users[role] = { client: api, id: data.user.id };
    const ws = role === 'outside' ? other : workspace;
    sql(`insert into public.kk_members values ('${ws}', '${data.user.id}', '${role === 'outside' ? 'he_thong' : role}');`);
  }
  sql(`insert into public.kk_periods(workspace_id,period_id) values ('${workspace}','T1'),('${other}','T1');`);
  if (!sql("select to_regclass('public.workspace_records');")) {
    sql(`begin;
      create table public.workspace_records (
        workspace_id uuid, entity_type text, entity_key text, payload jsonb, version int default 1,
        primary key(workspace_id,entity_type,entity_key)
      );
      revoke all on public.workspace_records from public, anon, authenticated;
      alter table public.workspace_records enable row level security;
      grant select on public.workspace_records to authenticated;
      create policy fixture on public.workspace_records for select to authenticated
        using (workspace_id in (select workspace_id from public.kk_members where user_id=auth.uid()));
      notify pgrst, 'reload schema';
      commit;`);
  }
  assert.equal(await ensureWorkspace(db('laf')), workspace);
  await assert.rejects(ensureWorkspace(db('laf'), other));
});

await test('14 forced RLS tables, no anonymous or direct authenticated writes, no anonymous RPC', async () => {
  assert.equal(sql(`select count(*) from pg_class where relnamespace = 'public'::regnamespace
    and relkind='r' and left(relname,3)='kk_' and relrowsecurity and relforcerowsecurity
    and not has_table_privilege('anon',oid,'select,insert,update,delete,truncate')
    and not has_table_privilege('service_role',oid,'select,insert,update,delete,truncate')
    and not has_table_privilege('authenticated',oid,'insert,update,delete,truncate');`), '14');
  assert.ok((await client().from('kk_periods').select()).error);
  assert.ok((await client().rpc('kk_apply', { p_workspace: workspace, p_period: period, p_revision: 0, p_action: 'lock' })).error);
});

const bom = { catalogNo: 1, productKey: 'X', rate: 4 };
await test('Admin saves and reads back all eleven types, plural fields, WIP and two colorless lines', async () => {
  const before = await load();
  const records = {
    ...before, materials: [{ catalogNo: 1, materialCode: '001' }], bom: [bom], orders: [{ orderNo: 'x' }],
    inventory: { 'LAF|1': { plant: 'LAF', catalogNo: 1, actual: 0 } }, norms: [{ catalogNo: 1, productKey: 'X', size: 'S', process: 'A' }],
    productionOrders: [{ orderNo: 'x', sourceRow: 1 }], productMappings: [{ sourceProductCode: 'x' }],
    chemicalNorms: [{ warehouseId: 'LAF', sourceRow: 1 }], materialIssues: [{ warehouseId: 'LAF', materialCode: '001' }],
    workshopCounts: { rows: [sample('LAF'), { ...sample('LAF', 2), row_uid: 'LAF|001|kg|stt:2' }] },
    importMeta: { 'confirmed-wip': { taskId: 'confirmed-wip', value: { active: true } } },
  };
  const saved = await saveWorkspaceRecords(db('he_thong'), workspace, users.he_thong.id, records);
  assert.equal(saved.confirmedWip.active, true);
  assert.equal(saved.workshopCounts.rows.length, 2);
  for (const type of TYPES) assert.ok(saved.cloud.tables[type].size);
});

await test('Workspace isolation on every table and definer RPC in both directions', async () => {
  for (const type of [...TYPES, 'members', 'periods', 'audit']) {
    const { data, error } = await db('outside').from('kk_' + type).select('*').eq('workspace_id', workspace);
    assert.ifError(error);
    assert.deepEqual(data, []);
  }
  assert.ok((await rpc('outside', 1, change('workshop_count', sample('LVF')))).error);
  for (const role of roles) assert.ok((await rpc(role, 0, change('workshop_count', sample('LVF')), 'save', other)).error);
});

for (const [role, warehouse] of [['laf', 'LAF'], ['lvf', 'LVF'], ['hoa_mau', 'HOA_MAU_LVF']]) {
  await test(role + ' writes only its warehouse, cannot move a row or write orders', async () => {
    const head = await readHead(db(role), workspace);
    const count = sample(warehouse, 8);
    const next = await rpc(role, head.revision, change('workshop_count', count, role === 'laf' ? 1 : 0));
    assert.ifError(next.error);
    const wrong = sample(role === 'laf' ? 'LVF' : 'LAF');
    assert.ok((await rpc(role, next.data, change('workshop_count', { ...wrong, row_uid: count.row_uid }, 1))).error);
    assert.ok((await rpc(role, next.data, change('inventory', { plant: wrong.warehouseId, catalogNo: 99 }))).error);
    assert.ok((await rpc(role, next.data, change('order', { orderNo: 'new' }))).error);
  });
}

await test('thu_mua writes material only, viewer reads only', async () => {
  const head = await readHead(db('viewer'), workspace);
  const material = change('material', { catalogNo: 2, materialCode: '002' });
  assert.ok((await rpc('viewer', head.revision, material)).error);
  assert.ok((await rpc('thu_mua', head.revision, change('workshop_count', sample('HOA_MAU_LAF')))).error);
  assert.ifError((await rpc('thu_mua', head.revision, material)).error);
  assert.equal((await loadWorkspaceRecords(db('viewer'), workspace)).materials.length, 2);
});

await test('dinh_muc changes rate only and cannot forge BOM identity or creation time', async () => {
  const api = db('dinh_muc');
  const head = await readHead(api, workspace);
  const read = () => api.from('kk_bom').select('id,created_at').single();
  const before = await read();
  assert.ifError(before.error);
  for (const field of ['id', 'created_at', 'productKey']) {
    const fake = { ...bom, [field]: 'changed' };
    const rows = change('bom', fake, 1);
    rows.bom[0].row_uid = keyFor('bom', bom);
    assert.ok((await rpc('dinh_muc', head.revision, rows)).error);
  }
  assert.ok((await api.from('kk_bom').update({ id: randomUUID(), created_at: new Date() }).eq('workspace_id', workspace)).error);
  assert.ifError((await rpc('dinh_muc', head.revision, change('bom', { ...bom, rate: 8 }, 1))).error);
  assert.deepEqual((await read()).data, before.data);
});

await test('Server rejects stale row versions, empty changes and partial multi-table writes', async () => {
  const head = await readHead(db('he_thong'), workspace);
  for (const changes of [{}, { material: [] }, { bom: [{ row_uid: 'x', version: 0, payload: {} }] },
    { ...change('bom', { ...bom, rate: 20 }, 2), ...change('order', { orderNo: 'x' }, 5) }]) {
    assert.ok((await rpc('he_thong', head.revision, changes)).error);
  }
  const after = await load();
  assert.equal(after.orders.length, 1);
  assert.equal(after.bom[0].rate, 8);
  assert.equal(after.cloud.revision, head.revision);
});

await test('Two Auth sessions race with one base version, exactly one succeeds', async () => {
  const head = await readHead(db('laf'), workspace);
  const results = await Promise.all(['laf', 'he_thong'].map((role, i) =>
    rpc(role, head.revision, change('workshop_count', sample('LAF', 20 + i), 2))));
  assert.equal(results.filter(r => !r.error).length, 1);
  assert.equal((await load()).workshopCounts.rows.find(r => r.row_uid === sample('LAF').row_uid).quantity,
    results[0].error ? 21 : 20);
});

// Hold the transaction open after the RPC has taken the period lock. The
// competing REST session must wait and then see the committed revision.
async function race(firstAction, changes, secondAction, secondChanges) {
  const head = await readHead(db('he_thong'), workspace);
  const connection = spawn('docker', args);
  const closed = once(connection, 'close');
  connection.stdin.write(`begin;
    set local role authenticated;
    set local request.jwt.claim.sub = '${users.he_thong.id}';
    select public.kk_apply('${workspace}','T1',${head.revision},'${firstAction}','${JSON.stringify(changes)}','test');\n`);
  const [output] = await Promise.race([once(connection.stdout, 'data'), closed.then(() => { throw new Error('SQL session closed early'); })]);
  assert.equal(Number(output.toString()), head.revision + 1);
  const competing = Promise.resolve(rpc('he_thong', head.revision, secondChanges, secondAction));
  let blocked = false;
  try {
    for (let i = 0; i < 30 && !blocked; i++) {
      const query = "select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and query like '%kk_apply%');";
      const { stdout } = await promisify(execFile)('docker', [...args, '-c', query]);
      blocked = stdout.trim() === 't';
    }
  } finally {
    connection.stdin.end('commit;\n');
  }
  assert.equal((await closed)[0], 0);
  assert.ok(blocked);
  assert.ok((await competing).error);
}

await test('Lock wins over simultaneous save, snapshot is immutable, all roles blocked', async () => {
  await race('lock', {}, 'save', change('workshop_count', sample('LAF', 50), 3));
  const locked = await load();
  assert.ok(locked.cloud.locked);
  for (const role of roles) {
    assert.ok((await rpc(role, locked.cloud.revision, change('workshop_count', sample('LAF', 60), 3))).error);
    if (role !== 'he_thong') assert.ok((await rpc(role, locked.cloud.revision, {}, 'unlock')).error);
  }
  for (const type of TYPES) {
    const row = locked.cloud.tables[type].values().next().value;
    assert.ok((await rpc('he_thong', locked.cloud.revision, change(type, row.payload, row.version))).error);
  }
  assert.ok((await rpc('he_thong', locked.cloud.revision, {}, 'migrate')).error);
  await applyAndVerify(db('he_thong'), locked.cloud, 'unlock', {}, 'correct');
  const { data, error } = await db('viewer').from('kk_audit').select('action,actor,snapshot,reason')
    .in('action', ['lock', 'unlock']).order('revision');
  assert.ifError(error);
  assert.deepEqual(data.map(r => r.action), ['lock', 'unlock']);
  assert.equal(data[1].actor, users.he_thong.id);
  assert.equal(data[1].reason, 'correct');
  assert.equal(data[0].snapshot.workshop_count.length, locked.workshopCounts.rows.length);
  assert.equal(Object.keys(data[0].snapshot).length, 11);
});

await test('Save wins over simultaneous lock, stale lock rejected, next snapshot includes latest count', async () => {
  await race('save', change('workshop_count', sample('LAF', 99), 3), 'lock', {});
  const latest = await load();
  await applyAndVerify(db('he_thong'), latest.cloud, 'lock', {}, 'final');
  const { data, error } = await db('viewer').from('kk_audit').select('snapshot').eq('action', 'lock').order('revision');
  assert.ifError(error);
  const totals = data.map(r => r.snapshot.workshop_count.find(c => c.row_uid === sample('LAF').row_uid).payload.quantity);
  assert.notEqual(totals[0], 99);
  assert.equal(totals[1], 99);
});

await test('Legacy migration reconciles, repeats without writes, refuses to overwrite newer target', async () => {
  sql(`insert into public.workspace_records(workspace_id, entity_type, entity_key, payload)
    values ('${other}', 'material', '1', '{"catalogNo":1,"materialCode":"001"}'),
           ('${other}', 'workshop_count', 'LAF|001|kg', '{"warehouseId":"LAF","materialCode":"001","unit":"kg","quantity":12}');`);
  const api = db('outside');
  await assert.rejects(migrateLegacy(api, other, period, 1));
  const migrate = () => migrateLegacy(api, other, period, 2);
  assert.equal((await migrate()).status, 'verified');
  assert.equal((await migrate()).status, 'already-matched');
  const update = change('workshop_count', sample('LAF', 32), 1);
  assert.ifError((await rpc('outside', 1, update, 'save', other)).error);
  await assert.rejects(migrate(), /Đích khác nguồn/);
  assert.equal((await loadWorkspaceRecords(api, other)).workshopCounts.rows[0].quantity, 32);
  assert.equal(sql(`select count(*) from public.workspace_records where workspace_id='${other}'`), '2');
});
