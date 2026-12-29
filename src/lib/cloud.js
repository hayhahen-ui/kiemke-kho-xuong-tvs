import { inventoryKey, normalizeJoinKey, orderKey, productMappingKey } from './model.js';

const collections = {
  material: 'materials', bom: 'bom', order: 'orders', norm: 'norms',
  production_order: 'productionOrders', product_mapping: 'productMappings',
  chemical_norm: 'chemicalNorms', material_issue: 'materialIssues',
};
export const TYPES = [...Object.keys(collections), 'inventory', 'workshop_count', 'import_meta'];

export function keyFor(type, item) {
  if (type === 'material') return String(item.catalogNo);
  if (type === 'bom') return `${item.catalogNo}|${item.plant || 'ALL'}|${item.warehouseId || ''}|${item.productKey}|${item.operation || ''}|${item.supplyRoute || ''}|${item.size || ''}|${item.process || ''}`;
  if (type === 'order') return orderKey(item);
  if (type === 'inventory') return inventoryKey(item.plant, item.catalogNo);
  if (type === 'norm') return `${item.catalogNo}|${item.productKey}|${item.size}|${item.process}|${item.btpCode || ''}${item.sourceRow ? '|row:' + item.sourceRow : ''}`;
  if (type === 'production_order') return `${item.batchId || 'legacy'}|${item.orderNo}|${item.model}|${item.color}${item.sourceRow ? '|row:' + item.sourceRow : ''}`;
  if (type === 'product_mapping') return productMappingKey(item);
  if (type === 'chemical_norm') return `${item.warehouseId}|${item.batchId || 'legacy'}|${item.sourceRow ?? [item.productionOrder, item.model, item.color, item.materialCode, item.operation].join('|')}`;
  if (type === 'import_meta') return item.taskId;
  // Format: warehouseId|materialCode|unit|normalizedMaterialColor (4 segments; empty color keeps trailing '|')
  if (type === 'workshop_count') return item.row_uid || `${item.warehouseId}|${item.materialCode}|${item.unit}|${normalizeJoinKey(item.materialColor)}`;
  // Format: warehouseId|po|stage|materialCode|unit|normalizedMaterialColor (6 segments; empty color keeps trailing '|')
  if (type === 'material_issue') return `${item.warehouseId}|${item.po || ''}|${item.stage || ''}|${item.materialCode}|${item.unit || ''}|${normalizeJoinKey(item.materialColor)}`;
  throw new Error(`Loại dữ liệu không hỗ trợ: ${type}`);
}

export async function ensureWorkspace(client, requested = import.meta.env?.VITE_KK_WORKSPACE_ID) {
  let query = client.from('kk_members').select('workspace_id').order('workspace_id');
  if (requested) query = query.eq('workspace_id', requested);
  const { data, error } = await query.limit(2);
  if (error) throw error;
  if (!data?.length) throw new Error('Chưa được cấp quyền workspace kiểm kê.');
  if (data.length > 1) throw new Error('Có nhiều workspace. Cần cấu hình VITE_KK_WORKSPACE_ID.');
  return data[0].workspace_id;
}

async function one(query) {
  const { data, error } = await query.single();
  if (error) throw error;
  if (!data) throw new Error('Thiếu quyền hoặc chưa có kỳ hiện hành.');
  return data;
}

export async function readHead(client, workspaceId) {
  const [period, member] = await Promise.all([
    one(client.from('kk_periods').select('period_id, revision, locked')
      .eq('workspace_id', workspaceId).eq('active', true)),
    one(client.from('kk_members').select('role').eq('workspace_id', workspaceId)),
  ]);
  return { workspaceId, period: period.period_id, revision: period.revision, locked: period.locked, role: member.role };
}

export function headChanged(a, b) {
  return ['workspaceId', 'period', 'revision', 'role', 'locked'].some(field => a[field] !== b[field]);
}

// Respect even a PostgREST max-rows lower than the requested page size.
export async function pages(query) {
  const rows = [];
  let total;
  do {
    const { data, count, error } = await query().range(rows.length, rows.length + 499);
    if (error) throw error;
    if (!Array.isArray(data) || !Number.isInteger(count) || (total !== undefined && count !== total)
      || (!data.length && rows.length < count) || rows.length + data.length > count) {
      throw new Error('Số dòng trả về không khớp. Cần tải lại.');
    }
    total = count;
    rows.push(...data);
  } while (rows.length < total);
  return rows;
}

export function samePayload(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && samePayload(a[k], b[k]));
}

function hydrate(head, tables) {
  const active = type => [...tables[type].values()].filter(r => r.active).map(r => r.payload);
  const state = { cloud: { ...head, tables } };
  for (const [type, field] of Object.entries(collections)) state[field] = active(type);
  state.inventory = Object.fromEntries(active('inventory').map(item => [keyFor('inventory', item), item]));
  state.importMeta = Object.fromEntries(active('import_meta').map(item => [item.taskId, item]));
  state.orderMappings = state.importMeta['order-mapping']?.orderMappings || [];
  state.workshopWipReports = state.importMeta['workshop-wip-report']?.rows || [];
  state.confirmedWip = state.importMeta['confirmed-wip']?.value || null;
  const meta = state.importMeta['workshop-counts'];
  const rows = active('workshop_count');
  state.workshopCounts = rows.length || meta ? { rows, warnings: meta?.warnings || [], dates: meta?.dates || null } : null;
  return state;
}

export async function loadWorkspaceRecords(client, workspaceId) {
  const head = await readHead(client, workspaceId);
  const tables = {};
  await Promise.all(TYPES.map(async type => {
    const records = await pages(() => client.from('kk_' + type)
      .select('row_uid, version, active, payload', { count: 'exact' })
      .eq('workspace_id', workspaceId).eq('period_id', head.period).order('row_uid'));
    const table = new Map();
    for (const record of records) {
      if (table.has(record.row_uid) || keyFor(type, record.payload) !== record.row_uid) {
        throw new Error('Khóa trùng hoặc sai khi đọc ' + type);
      }
      table.set(record.row_uid, record);
    }
    tables[type] = table;
  }));
  if (headChanged(head, await readHead(client, workspaceId))) throw new Error('Dữ liệu đang thay đổi. Hãy tải lại.');
  return hydrate(head, tables);
}

function itemsFor(type, state) {
  if (type === 'inventory') return Object.values(state.inventory || {});
  if (type === 'import_meta') return Object.values(state.importMeta || {});
  if (type === 'workshop_count') return state.workshopCounts?.rows || [];
  return state[collections[type]] || [];
}

export function indexItems(type, items) {
  const result = new Map();
  for (const item of items) {
    const payload = JSON.parse(JSON.stringify(item));
    if (!payload || Array.isArray(payload) || typeof payload !== 'object' || !Object.keys(payload).length) {
      throw new Error('Payload rỗng: ' + type);
    }
    const uid = keyFor(type, payload);
    if (!uid || result.has(uid)) throw new Error('Trùng hoặc thiếu khóa lưu ' + type);
    if (type === 'workshop_count') payload.row_uid = uid;
    result.set(uid, payload);
  }
  return result;
}

export function mergeCountImport(existing, imported) {
  const next = indexItems('workshop_count', existing);
  const batches = new Map();
  for (const row of next.values()) {
    const key = [row.warehouseId, row.materialCode, row.unit, row.materialColor].map(normalizeJoinKey).join('|');
    const group = batches.get(key) || [];
    group.push(row);
    batches.set(key, group);
  }
  for (const [id, row] of indexItems('workshop_count', imported)) {
    const key = [row.warehouseId, row.materialCode, row.unit, row.materialColor].map(normalizeJoinKey).join('|');
    if (!next.has(id) && batches.get(key)?.some(old => !old.row_uid.includes('|stt:') || !id.includes('|stt:'))) {
      throw new Error('Dòng đếm trùng mã/đơn vị/màu với khóa nguồn khác. Cần đối chiếu trước khi nhập.');
    }
    next.set(id, row);
  }
  return [...next.values()];
}

function diff(state, types) {
  const changes = {};
  for (const type of types) {
    const before = state.cloud.tables[type];
    const next = indexItems(type, itemsFor(type, state));
    if (!next.size) throw new Error('Từ chối ghi tập rỗng: ' + type);
    const rows = [];
    for (const [row_uid, payload] of next) {
      const old = before.get(row_uid);
      if (old?.active && samePayload(old.payload, payload)) continue;
      rows.push({ row_uid, payload, version: old?.version ?? 0 });
    }
    // Full source replacements retain prior rows and their versions for audit.
    for (const [row_uid, old] of before) {
      if (!old.active || next.has(row_uid)) continue;
      if (type === 'workshop_count') throw new Error('Thiếu dòng đếm cũ. Hãy nhập số hoặc giữ nguyên.');
      rows.push({ row_uid, payload: old.payload, version: old.version, retire: true });
    }
    if (rows.length) changes[type] = rows;
  }
  return changes;
}

export async function applyAndVerify(client, head, action, changes = {}, reason = null) {
  if (head.role === 'viewer' || (head.locked && action !== 'unlock')) {
    throw new Error(head.locked ? 'Kỳ đã khóa.' : 'Bạn chỉ có quyền xem.');
  }
  const { data: revision, error } = await client.rpc('kk_apply', {
    p_workspace: head.workspaceId, p_period: head.period, p_revision: head.revision,
    p_action: action, p_changes: changes, p_reason: reason,
  });
  if (error) throw error;
  const verified = await loadWorkspaceRecords(client, head.workspaceId);
  if (revision !== head.revision + 1 || verified.cloud.revision !== revision ||
      verified.cloud.period !== head.period || verified.cloud.locked !== (action === 'lock')) {
    throw new Error('Chưa xác minh được phiên bản sau ghi. Hãy tải lại.');
  }
  for (const [type, rows] of Object.entries(changes)) {
    for (const row of rows) {
      const found = verified.cloud.tables[type].get(row.row_uid);
      if (found?.version !== row.version + 1 || found.active !== !row.retire || !samePayload(found.payload, row.payload)) {
        throw new Error('Đối chiếu sau ghi không khớp: ' + type);
      }
    }
  }
  return verified;
}

export async function saveWorkspaceRecords(client, workspaceId, userId, state, changedTypes = TYPES) {
  if (!userId || !state.cloud || state.cloud.workspaceId !== workspaceId) throw new Error('Cần tải workspace trước khi ghi.');
  if (state.cloud.locked || state.cloud.role === 'viewer') throw new Error('Kỳ hiện tại chỉ đọc.');
  const changes = diff(state, changedTypes);
  if (!Object.keys(changes).length) {
    const current = await loadWorkspaceRecords(client, workspaceId);
    if (headChanged(state.cloud, current.cloud)) throw new Error('Dữ liệu đã thay đổi. Hãy tải lại.');
    return current;
  }
  return applyAndVerify(client, state.cloud, 'save', changes);
}
