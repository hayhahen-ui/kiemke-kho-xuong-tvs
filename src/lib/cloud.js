import { inventoryKey, normalizeJoinKey, orderKey, productMappingKey } from './model.js';

// ---------------------------------------------------------------------------
// Ánh xạ entity_type cũ (workspace_records) -> bảng kk_* (Wave 3)
// ---------------------------------------------------------------------------
export const TABLE_BY_TYPE = Object.freeze({
  material:         'kk_material',
  bom:              'kk_bom',
  order:            'kk_order',
  inventory:        'kk_inventory',
  norm:             'kk_norm',
  production_order: 'kk_production_order',
  product_mapping:  'kk_product_mapping',
  chemical_norm:    'kk_chemical_norm',
  import_meta:      'kk_import_meta',
  workshop_count:   'kk_workshop_count',
  material_issue:   'kk_material_issue',
});

export const TYPES = Object.freeze(Object.keys(TABLE_BY_TYPE));
// Hai bảng lớn (28.732 + 6.753 dòng trong bundle thật): không polling toàn bảng, chỉ tải lười theo màn/kho.
export const HEAVY_TYPES = Object.freeze(new Set(['chemical_norm', 'material_issue']));
export const CORE_TYPES = Object.freeze(TYPES.filter((t) => !HEAVY_TYPES.has(t)));

export const PAYLOAD_TYPE_MAP = Object.freeze({
  materials:        'material',
  bom:              'bom',
  orders:           'order',
  productionOrders: 'production_order',
  productMappings:  'product_mapping',
  chemicalNorms:    'chemical_norm',
  importMeta:       'import_meta',
  inventory:        'inventory',
  norms:            'norm',
  workshopCounts:   'workshop_count',
  materialIssues:   'material_issue',
});

const PAGE_SIZE = 1000;
const CHUNK_SIZE = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RLS_CODES = new Set(['42501', 'PGRST301', 'PGRST302']);
const MISSING_TABLE_CODES = new Set(['42P01', 'PGRST205']);

// ---------------------------------------------------------------------------
// Lỗi chuẩn hóa (Optimistic locking & RLS)
// ---------------------------------------------------------------------------
export class ConflictError extends Error {
  constructor(table, key, expectedVersion, actualVersion = null) {
    super(
      `Xung đột dữ liệu ở ${table} khóa ${key}: version hiện tại ${actualVersion ?? '?'} khác version gửi ${expectedVersion ?? '?'}. Tải lại rồi thử lại.`,
    );
    this.name = 'ConflictError';
    this.table = table;
    this.key = key;
    this.expectedVersion = expectedVersion ?? null;
    this.actualVersion = actualVersion ?? null;
  }
}

export class RlsError extends Error {
  constructor(table, op, code, message) {
    super(`Không có quyền ${op} trên ${table}: ${message || code}`);
    this.name = 'RlsError';
    this.table = table;
    this.op = op;
    this.code = code;
  }
}

export function mapSupabaseError(table, op, error) {
  if (!error) return null;
  const code = String(error.code || '');
  const msg = error.message || String(error);
  if (code === '40001' || /kk_version_conflict|kk_version_required/i.test(msg)) {
    return new ConflictError(table, op, null, null);
  }
  if (RLS_CODES.has(code) || /row-level security|permission denied|kk_period_locked/i.test(msg)) {
    return new RlsError(table, op, code, msg);
  }
  return new Error(`${table} ${op}: [${code}] ${msg}`);
}

export function friendlyErrorMessage(err) {
  if (!err) return 'Lỗi không xác định.';
  if (err instanceof ConflictError) {
    return `Dữ liệu đã bị người khác sửa (bảng ${err.table}, khóa ${err.key}). Bạn cần tải lại trang trước khi lưu tiếp.`;
  }
  if (err instanceof RlsError) {
    if (/kk_period_locked|kỳ.*khóa/i.test(err.message || '')) {
      return `Kỳ kiểm kê hiện tại của kho đang khóa (${err.table}). Không thể ghi số đếm hoặc thực xuất cho đến khi he_thong mở khóa hoặc tạo kỳ mới.`;
    }
    if (err.op === 'insert' || err.op === 'update' || err.op === 'delete') {
      return `Tài khoản của bạn không có quyền ghi vào ${err.table}. Chỉ vai he_thong và các vai nghiệp vụ được cấp đúng workspace/kho mới được ghi. Liên hệ quản trị để kiểm tra vai trò.`;
    }
    return `Tài khoản của bạn không có quyền đọc ${err.table}. Kiểm tra lại workspace và kho được gán.`;
  }
  const msg = err.message || String(err);
  if (String(err.code || '') === '57014' || /57014|statement timeout|canceling statement due to statement timeout/i.test(msg)) {
    return 'Truy vấn quá thời gian chờ (57014). Hãy chạy supabase/supabase-kk-perf-indexes.sql trên Supabase để tạo index tối ưu, hoặc lọc theo từng kho.';
  }
  if (/Trùng khóa/.test(msg)) return msg;
  if (/row_uid bắt buộc/.test(msg)) return msg;
  return `Lỗi lưu dữ liệu: ${msg}`;
}

// ---------------------------------------------------------------------------
// Legacy workspace_records helpers (giữ nguyên tương thích cho main / test cũ)
// ---------------------------------------------------------------------------
export async function ensureWorkspace(client) {
  const { data: memberships, error } = await client
    .from('workspace_members')
    .select('workspace_id, role')
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) throw error;
  if (memberships?.length) return memberships[0].workspace_id;
  const { data, error: createError } = await client.rpc('create_default_workspace', { workspace_name: 'Kho xưởng 3 nhà máy' });
  if (createError) throw createError;
  return data;
}

export async function loadWorkspaceRecords(client, workspaceId) {
  const all = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await client
      .from('workspace_records')
      .select('entity_type, entity_key, payload')
      .eq('workspace_id', workspaceId)
      .order('entity_type')
      .order('entity_key')
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    all.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  const state = {
    materials: [], bom: [], orders: [], productionOrders: [], productMappings: [],
    orderMappings: [], chemicalNorms: [], importMeta: {}, inventory: {}, norms: [],
    workshopCounts: null, materialIssues: [],
  };
  const workshopByKey = new Map();
  const issueByKey = new Map();
  const putCanonical = (map, type, row) => {
    const canonical = keyFor(type, row.payload);
    const isCanonical = row.entity_key === canonical;
    const prev = map.get(canonical);
    if (!prev || (isCanonical && !prev.isCanonical)) {
      map.set(canonical, { isCanonical, payload: row.payload });
    }
  };
  for (const row of all) {
    if (row.entity_type === 'material') state.materials.push(row.payload);
    if (row.entity_type === 'bom') state.bom.push(row.payload);
    if (row.entity_type === 'order') state.orders.push(row.payload);
    if (row.entity_type === 'norm') state.norms.push(row.payload);
    if (row.entity_type === 'production_order') state.productionOrders.push(row.payload);
    if (row.entity_type === 'product_mapping') state.productMappings.push(row.payload);
    if (row.entity_type === 'chemical_norm') state.chemicalNorms.push(row.payload);
    if (row.entity_type === 'workshop_count') putCanonical(workshopByKey, 'workshop_count', row);
    if (row.entity_type === 'material_issue') putCanonical(issueByKey, 'material_issue', row);
    if (row.entity_type === 'import_meta') {
      state.importMeta[row.payload.taskId] = row.payload;
      if (row.payload.taskId === 'order-mapping') state.orderMappings = row.payload.orderMappings || [];
    }
    if (row.entity_type === 'inventory') {
      const item = row.payload;
      state.inventory[inventoryKey(item.plant, item.catalogNo)] = item;
    }
  }
  const workshopRows = [...workshopByKey.values()].map((entry) => entry.payload);
  state.materialIssues = [...issueByKey.values()].map((entry) => entry.payload);
  if (workshopRows.length || state.importMeta['workshop-counts']) {
    state.workshopCounts = {
      rows: workshopRows,
      warnings: state.importMeta['workshop-counts']?.warnings || [],
      dates: state.importMeta['workshop-counts']?.dates || null,
    };
  }
  return state;
}

// ---------------------------------------------------------------------------
// Canonical keys (giữ nguyên 100% hợp đồng keyFor của repo thật)
// ---------------------------------------------------------------------------
export function keyFor(type, item) {
  if (type === 'material') return String(item.catalogNo);
  if (type === 'bom') return `${item.catalogNo}|${item.plant || 'ALL'}|${item.warehouseId || ''}|${item.productKey}|${item.operation || ''}|${item.supplyRoute || ''}|${item.size || ''}|${item.process || ''}`;
  if (type === 'order') return orderKey(item);
  if (type === 'inventory') return inventoryKey(item.plant, item.catalogNo);
  if (type === 'norm') return `${item.catalogNo}|${item.productKey}|${item.size}|${item.process}|${item.btpCode || ''}${item.sourceRow ? '|row:' + item.sourceRow : ''}`;
  if (type === 'production_order') return `${item.batchId || 'legacy'}|${item.orderNo}|${item.model}|${item.color}${item.sourceRow ? '|row:' + item.sourceRow : ''}`;
  if (type === 'product_mapping') return productMappingKey(item);
  if (type === 'chemical_norm') return `${item.warehouseId}|${item.batchId || 'legacy'}|${item.sourceRow || crypto.randomUUID()}`;
  if (type === 'import_meta') return item.taskId;
  // Format: warehouseId|materialCode|unit|normalizedMaterialColor (4 segments; empty color keeps trailing '|')
  if (type === 'workshop_count') return `${item.warehouseId}|${item.materialCode}|${item.unit}|${normalizeJoinKey(item.materialColor ?? item.normalizedColor ?? item.normalized_color ?? item.color)}`;
  // Format: warehouseId|po|stage|materialCode|unit|normalizedMaterialColor (6 segments; empty color keeps trailing '|')
  if (type === 'material_issue') return `${item.warehouseId}|${item.po || ''}|${item.stage || ''}|${item.materialCode}|${item.unit || ''}|${normalizeJoinKey(item.materialColor ?? item.normalizedColor ?? item.normalized_color ?? item.color)}`;
  return crypto.randomUUID();
}

function legacyKeyFor(type, item) {
  if (type === 'workshop_count') return `${item.warehouseId}|${item.materialCode}|${item.unit}`;
  if (type === 'material_issue') return `${item.warehouseId}|${item.po || ''}|${item.stage || ''}|${item.materialCode}|${item.unit || ''}`;
  return null;
}

export async function saveWorkspaceRecords(client, workspaceId, userId, payload, changedTypes = TYPES) {
  for (const type of TYPES) {
    if (!changedTypes.includes(type)) continue;
    let items = payload[type] || [];
    if (type === 'inventory') items = Object.values(payload.inventory || {});
    if (type === 'production_order') items = payload.productionOrders || [];
    if (type === 'product_mapping') items = payload.productMappings || [];
    if (type === 'chemical_norm') items = payload.chemicalNorms || [];
    if (type === 'workshop_count') items = payload.workshopCounts?.rows || [];
    if (type === 'material_issue') items = payload.materialIssues || [];
    if (type === 'import_meta') items = Object.values(payload.importMeta || {});
    if (!items.length) continue;
    const rows = items.map((item) => ({
      workspace_id: workspaceId,
      entity_type: type,
      entity_key: keyFor(type, item),
      payload: item,
      updated_by: userId,
      updated_at: new Date().toISOString(),
    }));
    const keys = new Set();
    for (const row of rows) {
      if (keys.has(row.entity_key)) throw new Error(`Trùng khóa lưu ${type}: ${row.entity_key}. Dừng để tránh mất dữ liệu; cần rà soát và sao lưu.`);
      keys.add(row.entity_key);
    }
    for (let index = 0; index < rows.length; index += CHUNK_SIZE) {
      const { error } = await client.from('workspace_records').upsert(rows.slice(index, index + CHUNK_SIZE), {
        onConflict: 'workspace_id,entity_type,entity_key',
      });
      if (error) throw error;
    }
    if (type === 'workshop_count' || type === 'material_issue') {
      const legacyKeys = [...new Set(
        items
          .map((item) => legacyKeyFor(type, item))
          .filter((k) => k && !keys.has(k)),
      )];
      for (let index = 0; index < legacyKeys.length; index += CHUNK_SIZE) {
        const table = client.from('workspace_records');
        if (typeof table.delete !== 'function') break;
        const { error } = await table
          .delete()
          .eq('workspace_id', workspaceId)
          .eq('entity_type', type)
          .in('entity_key', legacyKeys.slice(index, index + CHUNK_SIZE));
        if (error) throw error;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Wave 3: Định danh dòng ổn định (row_uid) cho workshop_count / material_issue
// ---------------------------------------------------------------------------
export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function fnv1a64(str) {
  let h = 0xcbf29ce484222325n;
  const p = 0x100000001b3n;
  for (let i = 0; i < str.length; i += 1) {
    h ^= BigInt(str.charCodeAt(i));
    h = (h * p) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

// Sinh UUID v4-like deterministic từ seed (ổn định giữa các lần migrate).
export function deterministicUuid(seed) {
  const s = String(seed ?? '');
  const a = fnv1a64(`${s}|a`);
  const b = fnv1a64(`${s}|b`);
  const hex = (a + b).padEnd(32, '0').slice(0, 32);
  const v4 = `${hex.slice(0, 12)}4${hex.slice(13, 16)}8${hex.slice(17, 32)}`;
  return `${v4.slice(0, 8)}-${v4.slice(8, 12)}-${v4.slice(12, 16)}-${v4.slice(16, 20)}-${v4.slice(20, 32)}`;
}

function existingRowUid(rec) {
  const raw = rec?.row_uid ?? rec?.rowUid;
  return isValidUuid(raw) ? raw.trim().toLowerCase() : null;
}

function normalizedColorOf(rec) {
  return normalizeJoinKey(rec?.materialColor ?? rec?.normalizedColor ?? rec?.normalized_color ?? rec?.color ?? '');
}

const VOLATILE_SORT_KEYS = new Set(['row_uid', 'rowUid', 'version', 'createdAt', 'updatedAt', 'created_at', 'updated_at', 'id', '__ordinal', '__key']);

function stableCanonicalString(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalString).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => !VOLATILE_SORT_KEYS.has(k) && value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableCanonicalString(value[k])}`).join(',')}}`;
}

function stableOrdinal(rec, idxInVariant, totalInVariant) {
  if (Number.isInteger(rec?.__ordinal) && rec.__ordinal >= 0) return rec.__ordinal;
  if (totalInVariant <= 1) return 0;
  return idxInVariant;
}

export function workshopCountRowUid(rec, idxInVariant = 0, totalInVariant = 1, workspaceId = '') {
  const existing = existingRowUid(rec);
  if (existing) return existing;
  const ws = String(workspaceId || rec?.workspaceId || rec?.workspace_id || '');
  const wh = String(rec?.warehouseId ?? rec?.warehouse_id ?? '');
  const mc = String(rec?.materialCode ?? rec?.material_code ?? '');
  const un = String(rec?.unit ?? '');
  const col = normalizedColorOf(rec);
  const stt = rec?.sourceRowStt ?? rec?.source_row_stt ?? '';
  const ord = stableOrdinal(rec, idxInVariant, totalInVariant);
  return deterministicUuid(`wc|${ws}|${wh}|${mc}|${un}|${col}|${stt}|${ord}`);
}

export function materialIssueRowUid(rec, idxInVariant = 0, totalInVariant = 1, workspaceId = '') {
  const existing = existingRowUid(rec);
  if (existing) return existing;
  const ws = String(workspaceId || rec?.workspaceId || rec?.workspace_id || '');
  const wh = String(rec?.warehouseId ?? rec?.warehouse_id ?? '');
  const po = String(rec?.po ?? rec?.poCode ?? rec?.po_code ?? '');
  const st = String(rec?.stage ?? rec?.congDoan ?? rec?.cong_doan ?? '');
  const mc = String(rec?.materialCode ?? rec?.material_code ?? '');
  const un = String(rec?.unit ?? '');
  const col = normalizedColorOf(rec);
  const ord = stableOrdinal(rec, idxInVariant, totalInVariant);
  return deterministicUuid(`mi|${ws}|${wh}|${po}|${st}|${mc}|${un}|${col}|${ord}`);
}

export function keyForMaterialIssue(rec, idxInVariant = 0, totalInVariant = 1, workspaceId = '') {
  const ru = existingRowUid(rec) ?? materialIssueRowUid(rec, idxInVariant, totalInVariant, workspaceId);
  return `${keyFor('material_issue', rec)}|${ru}`;
}

export function kkEntityKey(type, rec) {
  if (type === 'workshop_count' || type === 'material_issue') {
    const ru = existingRowUid(rec);
    if (!ru) throw new Error(`row_uid bắt buộc (UUID hợp lệ) cho ${type}`);
    return `${keyFor(type, rec)}|${ru}`;
  }
  return keyFor(type, rec);
}

// L12/L15 (đã sửa) + sort ổn định trên record thật (không phụ thuộc rec.payload)
export function assignRowUidsByVariant(type, list, workspaceId = '') {
  if (type !== 'workshop_count' && type !== 'material_issue') return [...list];
  const variants = new Map();
  for (const rec of list) {
    const vk = keyFor(type, rec);
    if (!variants.has(vk)) variants.set(vk, []);
    variants.get(vk).push(rec);
  }
  const out = [];
  for (const [, group] of variants) {
    const sorted = [...group].sort((a, b) => {
      const ca = stableCanonicalString(a.payload && typeof a.payload === 'object' ? { ...a, ...a.payload } : a);
      const cb = stableCanonicalString(b.payload && typeof b.payload === 'object' ? { ...b, ...b.payload } : b);
      if (ca < cb) return -1;
      if (ca > cb) return 1;
      return String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
    const used = new Set();
    for (const rec of sorted) {
      const ru = existingRowUid(rec);
      if (ru) used.add(ru);
    }
    const total = sorted.length;
    sorted.forEach((rec, idx) => {
      const explicit = existingRowUid(rec);
      if (explicit) {
        out.push({ ...rec, row_uid: explicit });
        return;
      }
      // Tránh sinh trùng với row_uid đã tồn tại trong cùng biến thể
      let ord = stableOrdinal(rec, idx, total);
      let candidate = type === 'workshop_count'
        ? workshopCountRowUid(rec, ord, total, workspaceId)
        : materialIssueRowUid(rec, ord, total, workspaceId);
      while (used.has(candidate)) {
        ord += 1;
        candidate = type === 'workshop_count'
          ? workshopCountRowUid({ ...rec, __ordinal: ord }, ord, Math.max(total, ord + 1), workspaceId)
          : materialIssueRowUid({ ...rec, __ordinal: ord }, ord, Math.max(total, ord + 1), workspaceId);
      }
      used.add(candidate);
      out.push({ ...rec, row_uid: candidate });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Chuyển đổi row kk_* <-> record app
// ---------------------------------------------------------------------------
const COL_MAP = Object.freeze({
  kk_material:         { material_code: 'materialCode', unit: 'unit' },
  kk_bom:              { material_code: 'materialCode', unit: 'unit', rate: 'rate',
                         received_warehouse_id: 'receivedWarehouseId', cong_doan: 'congDoan' },
  kk_order:            { order_code: 'orderNo' },
  kk_inventory:        { material_code: 'materialCode', unit: 'unit', qty: 'quantity' },
  kk_norm:             { material_code: 'materialCode', unit: 'unit' },
  kk_production_order: { po_code: 'purchaseOrder' },
  kk_product_mapping:  { product_code: 'sourceProductCode' },
  kk_chemical_norm:    { chemical_code: 'materialCode', unit: 'unit' },
  kk_import_meta:      { meta_key: 'taskId' },
  kk_workshop_count:   { material_code: 'materialCode', unit: 'unit',
                         normalized_color: 'normalizedColor', row_uid: 'row_uid', qty: 'quantity' },
  kk_material_issue:   { po: 'po', stage: 'stage', material_code: 'materialCode', unit: 'unit',
                         normalized_color: 'normalizedColor', row_uid: 'row_uid', issue_code: 'issueCode' },
});

const META_RECORD_KEYS = new Set([
  'id', 'workspaceId', 'workspace_id', 'version', 'createdAt', 'updatedAt',
  'created_at', 'updated_at', '__ordinal', '__key', 'rowUid',
]);

const SHARED_WAREHOUSE_TABLES = new Set([
  'kk_material', 'kk_bom', 'kk_order', 'kk_inventory', 'kk_norm',
  'kk_production_order', 'kk_product_mapping', 'kk_import_meta',
]);

function deriveWarehouseId(table, rec, fallback = '') {
  const direct = rec?.warehouseId ?? rec?.warehouse_id ?? '';
  if (String(direct).trim()) return String(direct).trim();
  if (table === 'kk_inventory' && rec?.plant) return String(rec.plant).trim();
  if (table === 'kk_bom' && rec?.plant) return String(rec.plant).trim();
  if (fallback) return String(fallback).trim();
  if (SHARED_WAREHOUSE_TABLES.has(table)) return '';
  return '';
}

export function rowToRecord(table, row) {
  const map = COL_MAP[table] || {};
  const rec = {};
  if (row.payload && typeof row.payload === 'object') {
    Object.assign(rec, row.payload);
  }
  // Cột DB typed luôn thắng payload (đảm bảo update riêng rate/received_warehouse_id/cong_doan của dinh_muc có hiệu lực)
  for (const [col, prop] of Object.entries(map)) {
    if (row[col] !== undefined && row[col] !== null) {
      rec[prop] = row[col];
    } else if (table === 'kk_workshop_count' && col === 'qty' && row[col] === null) {
      rec.quantity = null;
    }
  }
  // P18 (đã sửa): cả kk_workshop_count lẫn kk_material_issue đều giữ row_uid
  if (table === 'kk_workshop_count' || table === 'kk_material_issue') {
    if (row.row_uid) rec.row_uid = row.row_uid;
    rec.normalizedColor = row.normalized_color ?? normalizedColorOf(rec);
    if (rec.materialColor === undefined) rec.materialColor = '';
  }
  if (row.warehouse_id && !rec.warehouseId && table !== 'kk_inventory') {
    rec.warehouseId = row.warehouse_id;
  }
  if (table === 'kk_workshop_count' || table === 'kk_material_issue' || table === 'kk_chemical_norm') {
    rec.warehouseId = row.warehouse_id ?? rec.warehouseId ?? '';
  }
  if (row.id !== undefined) rec.id = row.id;
  if (row.workspace_id !== undefined) rec.workspaceId = row.workspace_id;
  if (row.version !== undefined) rec.version = Number(row.version);
  if (row.created_at !== undefined) rec.createdAt = row.created_at;
  if (row.updated_at !== undefined) rec.updatedAt = row.updated_at;
  return rec;
}

export function recordToRow(table, workspaceId, rec, extras = {}) {
  const type = Object.entries(TABLE_BY_TYPE).find(([, t]) => t === table)?.[0];
  if (!type) throw new Error(`Bảng không hợp lệ: ${table}`);

  const warehouseId = deriveWarehouseId(table, rec, extras.warehouseId ?? '');
  if ((table === 'kk_workshop_count' || table === 'kk_material_issue' || table === 'kk_chemical_norm') && !warehouseId) {
    throw new Error(`warehouse_id bắt buộc cho ${table}`);
  }

  let rowUid = null;
  if (table === 'kk_workshop_count' || table === 'kk_material_issue') {
    rowUid = existingRowUid(rec) ?? existingRowUid(extras);
    // L14 (đã sửa): bắt buộc có row_uid hợp lệ, không rơi về random ở DB
    if (!rowUid) throw new Error(`row_uid bắt buộc (UUID hợp lệ) cho ${table}`);
  }

  const normalizedRec = rowUid ? { ...rec, row_uid: rowUid } : rec;
  const entityKey = extras.entityKey ?? kkEntityKey(type, normalizedRec);
  const row = {
    workspace_id: workspaceId,
    warehouse_id: warehouseId,
    entity_key: entityKey,
  };

  if (table === 'kk_material') {
    if (rec.materialCode !== undefined) row.material_code = rec.materialCode == null ? null : String(rec.materialCode);
    if (rec.unit !== undefined) row.unit = rec.unit == null ? null : String(rec.unit);
  } else if (table === 'kk_bom') {
    if (rec.materialCode !== undefined) row.material_code = rec.materialCode == null ? null : String(rec.materialCode);
    if (rec.unit !== undefined) row.unit = rec.unit == null ? null : String(rec.unit);
    if (rec.rate !== undefined) row.rate = rec.rate === '' || rec.rate === null ? 0 : Number(rec.rate);
    if (rec.receivedWarehouseId !== undefined) row.received_warehouse_id = rec.receivedWarehouseId;
    if (rec.congDoan !== undefined) row.cong_doan = rec.congDoan;
  } else if (table === 'kk_order') {
    if (rec.orderNo !== undefined) row.order_code = rec.orderNo == null ? null : String(rec.orderNo);
  } else if (table === 'kk_inventory') {
    if (rec.materialCode !== undefined) row.material_code = rec.materialCode == null ? null : String(rec.materialCode);
    if (rec.unit !== undefined) row.unit = rec.unit == null ? null : String(rec.unit);
    const q = rec.quantity ?? rec.qty;
    if (q !== undefined && q !== null && q !== '') row.qty = Number(q);
  } else if (table === 'kk_norm') {
    if (rec.materialCode !== undefined) row.material_code = rec.materialCode == null ? null : String(rec.materialCode);
    if (rec.unit !== undefined) row.unit = rec.unit == null ? null : String(rec.unit);
  } else if (table === 'kk_production_order') {
    if (rec.purchaseOrder !== undefined || rec.poCode !== undefined) {
      row.po_code = String(rec.purchaseOrder ?? rec.poCode ?? '');
    }
  } else if (table === 'kk_product_mapping') {
    if (rec.sourceProductCode !== undefined || rec.productCode !== undefined) {
      row.product_code = String(rec.sourceProductCode ?? rec.productCode ?? '');
    }
  } else if (table === 'kk_chemical_norm') {
    if (rec.materialCode !== undefined || rec.chemicalCode !== undefined) {
      row.chemical_code = String(rec.materialCode ?? rec.chemicalCode ?? '');
    }
    if (rec.unit !== undefined) row.unit = rec.unit == null ? null : String(rec.unit);
  } else if (table === 'kk_import_meta') {
    if (rec.taskId !== undefined || rec.metaKey !== undefined) {
      row.meta_key = String(rec.taskId ?? rec.metaKey ?? '');
    }
  } else if (table === 'kk_workshop_count') {
    row.material_code = String(rec.materialCode ?? rec.material_code ?? '');
    row.unit = String(rec.unit ?? '');
    row.normalized_color = normalizedColorOf(rec);
    row.row_uid = rowUid;
    const q = rec.quantity !== undefined ? rec.quantity : rec.qty;
    // Giữ null khi ô trống — không tự đổi ô trống thành 0
    if (q !== undefined) row.qty = q === null || q === '' ? null : Number(q);
  } else if (table === 'kk_material_issue') {
    row.po = String(rec.po ?? rec.poCode ?? rec.po_code ?? '');
    row.stage = String(rec.stage ?? rec.congDoan ?? rec.cong_doan ?? '');
    row.material_code = String(rec.materialCode ?? rec.material_code ?? '');
    row.unit = String(rec.unit ?? '');
    row.normalized_color = normalizedColorOf(rec);
    row.row_uid = rowUid;
    if (rec.issueCode !== undefined || rec.issue_code !== undefined) {
      row.issue_code = rec.issueCode ?? rec.issue_code ?? null;
    }
  }

  // L16 (đã sửa): chỉ set row.payload khi có ít nhất 1 field nghiệp vụ (không ghi đè payload cũ thành {})
  const payload = {};
  for (const [k, v] of Object.entries(rec)) {
    if (META_RECORD_KEYS.has(k) || v === undefined) continue;
    payload[k] = v;
  }
  if (Object.keys(payload).length > 0) {
    row.payload = payload;
  }
  if (extras.includeVersion && extras.version !== undefined) {
    row.version = extras.version;
  }
  return row;
}

// ---------------------------------------------------------------------------
// Đọc dữ liệu kk_* phân trang 1000, ném lỗi ngay khi query lỗi (không trả state thiếu)
// ---------------------------------------------------------------------------
export function samePayload(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, i) => samePayload(item, b[i]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && samePayload(a[k], b[k]));
}

export async function fetchAllRows(client, table, workspaceId, warehouseId, opts = {}) {
  const pageSize = opts.pageSize ?? PAGE_SIZE;
  const columns = opts.columns ?? '*';
  const rows = [];
  let pages = 0;
  let total;
  let lastId = null;

  while (true) {
    const isFirstPage = pages === 0;
    // Chỉ tính exact count ở trang đầu để tránh quét COUNT(*) lặp lại 29 lần trên kk_chemical_norm.
    let q = client
      .from(table)
      .select(columns, isFirstPage ? { count: 'exact' } : undefined)
      .eq('workspace_id', workspaceId)
      .order('id', { ascending: true });
    if (warehouseId) q = q.eq('warehouse_id', warehouseId);

    const useKeyset = opts.keyset !== false && typeof q.gt === 'function' && typeof q.limit === 'function';
    if (useKeyset) {
      if (lastId !== null) q = q.gt('id', lastId);
      q = q.limit(pageSize);
    } else {
      // Fallback tương thích fake client tối thiểu không có .gt()/.limit(): giữ exact count từng trang
      if (!isFirstPage) {
        q = client
          .from(table)
          .select(columns, { count: 'exact' })
          .eq('workspace_id', workspaceId)
          .order('id', { ascending: true });
        if (warehouseId) q = q.eq('warehouse_id', warehouseId);
      }
      q = q.range(rows.length, rows.length + pageSize - 1);
    }

    const { data, count, error } = await q;
    pages += 1;
    if (error) throw mapSupabaseError(table, 'select', error);
    if (!Array.isArray(data)) {
      throw new Error(`${table} select: dữ liệu trả về không phải mảng.`);
    }

    if (useKeyset) {
      if (isFirstPage && Number.isInteger(count)) total = count;
      rows.push(...data);
      if (typeof opts.onPageProgress === 'function') {
        opts.onPageProgress({ table, loaded: rows.length, total: total ?? null, pages });
      }
      if (data.length === 0) {
        if (total !== undefined && rows.length < total) {
          throw new Error(`${table} select: số dòng thiếu trong lúc tải (${rows.length}/${total}). Cần tải lại.`);
        }
        break;
      }
      if (total !== undefined && rows.length > total) {
        throw new Error(`${table} select: số dòng thay đổi trong lúc tải (${rows.length}/${total}). Cần tải lại.`);
      }
      const tailId = data[data.length - 1]?.id;
      if (total !== undefined && rows.length >= total) break;
      if (tailId === undefined || tailId === null || tailId === lastId) {
        if (total !== undefined && rows.length < total) {
          throw new Error(`${table} select: thiếu khóa id để phân trang keyset (${rows.length}/${total}).`);
        }
        if (data.length < pageSize) break;
      }
      lastId = tailId;
      continue;
    }

    // Chế độ range (fake client tối thiểu)
    if (Number.isInteger(count)) {
      if ((total !== undefined && count !== total) || (!data.length && rows.length < count) || rows.length + data.length > count) {
        throw new Error(`${table} select: số dòng thay đổi trong lúc tải (${rows.length + data.length}/${count}). Cần tải lại.`);
      }
      total = count;
      rows.push(...data);
      if (rows.length >= total) break;
      continue;
    }
    if (data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return { rows, pages, count: total ?? rows.length };
}

function canonicalizeRecords(type, records, workspaceId = '') {
  const prepared = assignRowUidsByVariant(type, records, workspaceId);
  const out = new Map();
  for (const rec of prepared) {
    const key = kkEntityKey(type, rec);
    if (!out.has(key)) out.set(key, rec);
  }
  return [...out.values()];
}

export async function loadKkTableRows(client, workspaceId, type, opts = {}) {
  const table = TABLE_BY_TYPE[type];
  if (!table) throw new Error(`Loại dữ liệu không hợp lệ: ${type}`);
  const warehouseId = opts.warehouseId || null;
  const { rows, pages, count } = await fetchAllRows(client, table, workspaceId, warehouseId, opts);
  const mapped = rows.map((row) => rowToRecord(table, row));
  const finalRows = (type === 'workshop_count' || type === 'material_issue')
    ? canonicalizeRecords(type, mapped, workspaceId)
    : mapped;
  return { type, table, warehouseId, rows: finalRows, rawCount: rows.length, count, pages };
}

export async function loadKkRecords(client, workspaceId, warehouseId = null, opts = {}) {
  const excludeSet = new Set(opts.excludeTypes || []);
  const requestedTypes = Array.isArray(opts.types) && opts.types.length
    ? opts.types.filter((t) => TABLE_BY_TYPE[t] && !excludeSet.has(t))
    : TYPES.filter((t) => !excludeSet.has(t));
  const loadedSet = new Set(requestedTypes);

  const meta = { counts: {}, pages: {}, loadedTypes: [...requestedTypes] };
  const state = {
    materials: [],
    bom: [],
    orders: [],
    productionOrders: [],
    productMappings: [],
    orderMappings: [],
    chemicalNorms: [],
    importMeta: {},
    inventory: {},
    norms: [],
    workshopCounts: null,
    materialIssues: [],
    __meta: meta,
  };

  async function loadTable(type) {
    if (!loadedSet.has(type)) return [];
    const table = TABLE_BY_TYPE[type];
    const { rows, pages } = await fetchAllRows(client, table, workspaceId, warehouseId, opts);
    meta.counts[type] = rows.length;
    meta.pages[type] = pages;
    return rows.map((row) => rowToRecord(table, row));
  }

  const [
    materials, bom, orders, productionOrders, productMappings,
    chemicalNorms, importMetaRows, inventoryRows, norms, workshopCountsRaw, materialIssuesRaw,
  ] = await Promise.all([
    loadTable('material'),
    loadTable('bom'),
    loadTable('order'),
    loadTable('production_order'),
    loadTable('product_mapping'),
    loadTable('chemical_norm'),
    loadTable('import_meta'),
    loadTable('inventory'),
    loadTable('norm'),
    loadTable('workshop_count'),
    loadTable('material_issue'),
  ]);

  state.materials = materials;
  state.bom = bom;
  state.orders = orders;
  state.productionOrders = productionOrders;
  state.productMappings = productMappings;
  state.chemicalNorms = chemicalNorms;
  state.norms = norms;

  for (const item of importMetaRows) {
    const taskId = item.taskId || item.metaKey;
    if (!taskId) continue;
    state.importMeta[taskId] = item;
    if (taskId === 'order-mapping') {
      state.orderMappings = item.orderMappings || [];
    }
  }

  for (const item of inventoryRows) {
    if (item.plant !== undefined && item.catalogNo !== undefined) {
      state.inventory[inventoryKey(item.plant, item.catalogNo)] = item;
    }
  }

  const wcCanonical = loadedSet.has('workshop_count')
    ? canonicalizeRecords('workshop_count', workshopCountsRaw, workspaceId)
    : [];
  const miCanonical = loadedSet.has('material_issue')
    ? canonicalizeRecords('material_issue', materialIssuesRaw, workspaceId)
    : [];
  state.materialIssues = miCanonical;
  if (wcCanonical.length || state.importMeta['workshop-counts']) {
    state.workshopCounts = {
      rows: wcCanonical,
      warnings: state.importMeta['workshop-counts']?.warnings || [],
      dates: state.importMeta['workshop-counts']?.dates || null,
    };
  }
  if (loadedSet.has('workshop_count')) meta.counts.workshopCountsCanonical = wcCanonical.length;
  if (loadedSet.has('material_issue')) meta.counts.materialIssuesCanonical = miCanonical.length;
  return state;
}

/**
 * Tải nhanh 9 bảng lõi (~1.184 dòng), bỏ qua 2 bảng nặng kk_chemical_norm (28.732 dòng)
 * và kk_material_issue (6.753 dòng) để mở app nhanh và tránh lỗi 57014 statement timeout.
 */
export async function loadKkCoreRecords(client, workspaceId, opts = {}) {
  return loadKkRecords(client, workspaceId, null, { ...opts, types: CORE_TYPES });
}

// ---------------------------------------------------------------------------
// Chặn trùng khóa trong 1 lần lưu
// ---------------------------------------------------------------------------
function assertNoDuplicateKeys(table, rows) {
  const seen = new Set();
  for (const row of rows) {
    const k = `${row.workspace_id}|${row.entity_key}`;
    if (seen.has(k)) {
      throw new Error(`Trùng khóa trong cùng lần lưu ở ${table}: ${k}`);
    }
    seen.add(k);
  }
}

function itemsForType(payload, type) {
  if (type === 'material') return payload?.materials || [];
  if (type === 'bom') return payload?.bom || [];
  if (type === 'order') return payload?.orders || [];
  if (type === 'inventory') {
    const inv = payload?.inventory;
    return Array.isArray(inv) ? inv : Object.values(inv || {});
  }
  if (type === 'norm') return payload?.norms || [];
  if (type === 'production_order') return payload?.productionOrders || [];
  if (type === 'product_mapping') return payload?.productMappings || [];
  if (type === 'chemical_norm') return payload?.chemicalNorms || [];
  if (type === 'import_meta') {
    const meta = payload?.importMeta;
    return Array.isArray(meta) ? meta : Object.values(meta || {});
  }
  if (type === 'workshop_count') {
    const wc = payload?.workshopCounts;
    return Array.isArray(wc) ? wc : (wc?.rows || []);
  }
  if (type === 'material_issue') return payload?.materialIssues || [];
  return [];
}

async function upsertChunk(client, table, chunk, workspaceId) {
  const toUpdate = [];
  const toInsert = [];

  for (const rec of chunk) {
    const v = rec.version;
    if (Number.isInteger(v) && v >= 1) {
      const row = recordToRow(table, workspaceId, rec, { includeVersion: false });
      toUpdate.push({ row, rec, expectedVersion: v });
    } else {
      const row = recordToRow(table, workspaceId, rec, { includeVersion: true, version: 1 });
      toInsert.push({ row, rec });
    }
  }

  const results = [];

  for (const { row, expectedVersion } of toUpdate) {
    if (typeof client.rpc === 'function') {
      const patch = { ...row };
      delete patch.workspace_id;
      delete patch.warehouse_id;
      delete patch.entity_key;
      delete patch.version;
      const { data, error } = await client.rpc('kk_update_versioned', {
        p_table: table,
        p_workspace_id: workspaceId,
        p_entity_key: row.entity_key,
        p_expected_version: expectedVersion,
        p_patch: patch,
      });
      if (error) {
        const code = String(error.code || '');
        const msg = error.message || String(error);
        if (code === '40001' || /kk_version_conflict|kk_version_required/i.test(msg)) {
          throw new ConflictError(table, row.entity_key, expectedVersion, null);
        }
        throw mapSupabaseError(table, 'update', error);
      }
      const updatedRow = Array.isArray(data) ? data[0] : data;
      if (!updatedRow) {
        throw new ConflictError(table, row.entity_key, expectedVersion, null);
      }
      results.push({
        table,
        id: updatedRow.id,
        entityKey: updatedRow.entity_key ?? row.entity_key,
        version: Number(updatedRow.version),
        op: 'update',
      });
      continue;
    }

    // Fallback khi client không có .rpc(): gửi cả version trong body (DB trigger kiểm tra 40001) VÀ .eq('version', expectedVersion)
    const updateBody = { ...row, version: expectedVersion };
    const { data, error } = await client
      .from(table)
      .update(updateBody)
      .eq('workspace_id', workspaceId)
      .eq('entity_key', row.entity_key)
      .eq('version', expectedVersion)
      .select('id,version,entity_key');
    const mapped = mapSupabaseError(table, 'update', error);
    if (mapped) {
      if (mapped instanceof ConflictError) {
        throw new ConflictError(table, row.entity_key, expectedVersion, null);
      }
      throw mapped;
    }
    if (!data || data.length === 0) {
      let actual = null;
      try {
        const { data: current } = await client
          .from(table)
          .select('version')
          .eq('workspace_id', workspaceId)
          .eq('entity_key', row.entity_key)
          .maybeSingle();
        actual = current?.version ?? null;
      } catch {
        // best-effort lookup only
      }
      throw new ConflictError(table, row.entity_key, expectedVersion, actual);
    }
    results.push({ table, id: data[0].id, entityKey: data[0].entity_key ?? row.entity_key, version: Number(data[0].version), op: 'update' });
  }

  if (toInsert.length) {
    const rows = toInsert.map((x) => x.row);
    const { data, error } = await client.from(table).insert(rows).select('id,version,entity_key');
    if (error) {
      if (String(error.code || '') === '23505') {
        throw new ConflictError(table, rows[0]?.entity_key || 'unknown', 0, null);
      }
      throw mapSupabaseError(table, 'insert', error);
    }
    for (let i = 0; i < (data || []).length; i += 1) {
      const d = data[i];
      results.push({ table, id: d.id, entityKey: d.entity_key ?? rows[i]?.entity_key, version: Number(d.version ?? 1), op: 'insert' });
    }
  }

  return results;
}

export async function saveKkRecords(client, workspaceId, payload, opts = {}) {
  const changedTypes = Array.isArray(opts.changedTypes) && opts.changedTypes.length
    ? opts.changedTypes
    : TYPES;
  const results = [];
  const preparedByType = {};

  for (const type of TYPES) {
    if (!changedTypes.includes(type)) continue;
    const rawList = itemsForType(payload, type);
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const table = TABLE_BY_TYPE[type];

    // L12/L15: gán row_uid theo từng biến thể (không theo idx toàn mảng)
    const prepared = assignRowUidsByVariant(type, rawList, workspaceId);
    const rowsForCheck = prepared.map((rec) => recordToRow(table, workspaceId, rec, { includeVersion: false }));
    assertNoDuplicateKeys(table, rowsForCheck);

    const typeResults = [];
    for (let i = 0; i < prepared.length; i += CHUNK_SIZE) {
      const chunk = prepared.slice(i, i + CHUNK_SIZE);
      const res = await upsertChunk(client, table, chunk, workspaceId);
      typeResults.push(...res);
      results.push(...res);
    }
    preparedByType[type] = { prepared, results: typeResults };
  }

  return { results, preparedByType, errors: [] };
}

// Helper chuyên biệt cho vai dinh_muc: chỉ gửi 3 cột được phép trên kk_bom (không chạm payload)
export async function updateBomAsDinhMuc(client, workspaceId, entityKey, expectedVersion, patch) {
  const allowed = {};
  if (patch.rate !== undefined) allowed.rate = Number(patch.rate);
  if (patch.receivedWarehouseId !== undefined) allowed.received_warehouse_id = patch.receivedWarehouseId;
  if (patch.congDoan !== undefined) allowed.cong_doan = patch.congDoan;
  if (Object.keys(allowed).length === 0) {
    throw new Error('Không có trường hợp lệ để cập nhật định mức BOM (rate / receivedWarehouseId / congDoan).');
  }
  if (typeof client.rpc === 'function') {
    const { data, error } = await client.rpc('kk_update_versioned', {
      p_table: 'kk_bom',
      p_workspace_id: workspaceId,
      p_entity_key: entityKey,
      p_expected_version: expectedVersion,
      p_patch: allowed,
    });
    if (error) {
      const mapped = mapSupabaseError('kk_bom', 'update', error);
      if (mapped instanceof ConflictError) throw new ConflictError('kk_bom', entityKey, expectedVersion, null);
      throw mapped;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new ConflictError('kk_bom', entityKey, expectedVersion, null);
    return row;
  }
  const { data, error } = await client
    .from('kk_bom')
    .update({ ...allowed, version: expectedVersion })
    .eq('workspace_id', workspaceId)
    .eq('entity_key', entityKey)
    .eq('version', expectedVersion)
    .select('id,version,entity_key,rate,received_warehouse_id,cong_doan')
    .maybeSingle();
  const mapped = mapSupabaseError('kk_bom', 'update', error);
  if (mapped) {
    if (mapped instanceof ConflictError) throw new ConflictError('kk_bom', entityKey, expectedVersion, null);
    throw mapped;
  }
  if (!data) throw new ConflictError('kk_bom', entityKey, expectedVersion, null);
  return data;
}

// ---------------------------------------------------------------------------
// Vai trò người dùng hiện tại (đọc kk_user_roles qua self_select)
// ---------------------------------------------------------------------------
export async function getMyRole(client) {
  try {
    const authRes = await client.auth?.getUser?.();
    const uid = authRes?.data?.user?.id;
    if (!uid) return { role: null, workspaceIds: [], warehouseIds: [] };
    const { data, error } = await client
      .from('kk_user_roles')
      .select('role,workspace_ids,warehouse_ids')
      .eq('user_id', uid)
      .maybeSingle();
    if (error || !data) return { role: null, workspaceIds: [], warehouseIds: [] };
    return {
      role: data.role ?? null,
      workspaceIds: data.workspace_ids ?? [],
      warehouseIds: data.warehouse_ids ?? [],
    };
  } catch {
    return { role: null, workspaceIds: [], warehouseIds: [] };
  }
}

// ---------------------------------------------------------------------------
// Migrate dự phòng: workspace_records -> kk_* (KHÔNG xóa workspace_records)
// Đã vá P0-7 (KHÔNG báo done khi ghi lỗi hoặc thiếu khóa) &
//       P0-8 (chỉ INSERT dòng chưa có, TUYỆT ĐỐI KHÔNG ghi đè dữ liệu mới hơn)
// ---------------------------------------------------------------------------
export function isMissingTableError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const status = Number(error.status ?? error.statusCode ?? 0);
  const msg = String(error.message || '');
  return MISSING_TABLE_CODES.has(code) || status === 404 || /does not exist|schema cache|404/i.test(msg);
}

export async function fetchExistingRows(client, table, workspaceId, pageSize = PAGE_SIZE) {
  const byKey = new Map();
  let offset = 0;
  let total;
  while (true) {
    const { data, count, error } = await client
      .from(table)
      .select('id,entity_key,payload', { count: 'exact' })
      .eq('workspace_id', workspaceId)
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) return { byKey, error };
    if (!Array.isArray(data)) {
      return { byKey, error: new Error(`${table} select: dữ liệu trả về không phải mảng.`) };
    }
    if (Number.isInteger(count)) {
      if ((total !== undefined && count !== total) || (!data.length && offset < count) || offset + data.length > count) {
        return { byKey, error: new Error(`${table} select: số dòng thay đổi trong lúc tải (${offset + data.length}/${count}).`) };
      }
      total = count;
      offset += data.length;
      for (const r of data) {
        if (r.entity_key) byKey.set(r.entity_key, r);
      }
      if (offset >= total) break;
      continue;
    }
    if (data.length === 0) break;
    offset += data.length;
    for (const r of data) {
      if (r.entity_key) byKey.set(r.entity_key, r);
    }
    if (data.length < pageSize) break;
  }
  return { byKey, error: null };
}

export function jsonRoundTrip(value) {
  return JSON.parse(JSON.stringify(value));
}

export function firstPayloadDiffKeys(expected, actual, limit = 5) {
  const e = expected && typeof expected === 'object' ? expected : {};
  const a = actual && typeof actual === 'object' ? actual : {};
  const all = [...new Set([...Object.keys(e), ...Object.keys(a)])];
  return all.filter((k) => !samePayload(e[k], a[k])).slice(0, limit);
}

/**
 * Tìm workspace_id (UUID) của bảng legacy workspace_records.
 * Lý do: workspace_records.workspace_id có kiểu uuid (supabase/schema.sql),
 * trong khi kk_*.workspace_id có kiểu text (mặc định "tvs-default").
 */
export async function resolveLegacyWorkspaceId(client, targetWorkspaceId, explicitLegacyId = '') {
  const explicit = String(explicitLegacyId ?? '').trim();
  if (explicit) {
    if (!isValidUuid(explicit)) {
      return {
        workspaceId: null,
        source: 'explicit',
        error: {
          code: '22P02',
          reason: 'legacy_workspace_invalid',
          message: `VITE_LEGACY_WORKSPACE_ID ("${explicit}") không phải UUID hợp lệ của bảng workspace_records.`,
        },
      };
    }
    return { workspaceId: explicit, source: 'explicit', error: null };
  }

  let memberships = null;
  let memberErr = null;
  try {
    const res = await client
      .from('workspace_members')
      .select('workspace_id')
      .order('created_at', { ascending: true })
      .limit(10);
    memberships = res?.data ?? null;
    memberErr = res?.error ?? null;
  } catch (e) {
    memberErr = e;
  }

  if (memberErr) {
    if (isMissingTableError(memberErr)) {
      return { workspaceId: targetWorkspaceId, source: 'fallback_no_members_table', error: null };
    }
    if (isValidUuid(targetWorkspaceId)) {
      return { workspaceId: targetWorkspaceId, source: 'target_uuid_fallback', error: null };
    }
    return {
      workspaceId: null,
      source: 'lookup_error',
      error: {
        code: String(memberErr.code || ''),
        reason: 'legacy_workspace_lookup_error',
        message: `Không đọc được workspace_members để tìm workspace legacy UUID: ${memberErr.message || String(memberErr)}`,
      },
    };
  }

  const ids = [...new Set((memberships || []).map((m) => String(m?.workspace_id || '').trim()).filter(Boolean))];
  if (ids.includes(targetWorkspaceId)) {
    return { workspaceId: targetWorkspaceId, source: 'matched_member', error: null };
  }
  if (ids.length === 1) {
    return { workspaceId: ids[0], source: 'single_member', error: null };
  }
  if (ids.length > 1) {
    return {
      workspaceId: null,
      source: 'ambiguous',
      candidates: ids,
      error: {
        code: 'AMBIGUOUS_WORKSPACE',
        reason: 'legacy_workspace_ambiguous',
        message: `Tài khoản thuộc ${ids.length} workspace legacy (${ids.join(', ')}). Hãy đặt VITE_LEGACY_WORKSPACE_ID để chọn đúng nguồn migrate.`,
      },
    };
  }
  if (isValidUuid(targetWorkspaceId)) {
    return { workspaceId: targetWorkspaceId, source: 'target_uuid_no_member', error: null };
  }
  return {
    workspaceId: null,
    source: 'not_found',
    error: {
      code: 'LEGACY_WORKSPACE_NOT_FOUND',
      reason: 'legacy_workspace_not_found',
      message: `Tài khoản chưa nằm trong workspace_members và đích kk_* ("${targetWorkspaceId}") không phải UUID. Hãy thêm admin vào workspace_members hoặc đặt VITE_LEGACY_WORKSPACE_ID.`,
    },
  };
}

async function readLegacyByType(client, sourceWorkspaceId, type, pageSize) {
  const rows = [];
  let total;
  while (true) {
    const { data, count, error } = await client
      .from('workspace_records')
      .select('entity_key,payload', { count: 'exact' })
      .eq('workspace_id', sourceWorkspaceId)
      .eq('entity_type', type)
      .order('entity_key', { ascending: true })
      .range(rows.length, rows.length + pageSize - 1);
    if (error) return { rows, error };
    if (!Array.isArray(data)) {
      return { rows, error: new Error(`workspace_records select: dữ liệu trả về không phải mảng.`) };
    }
    if (Number.isInteger(count)) {
      if ((total !== undefined && count !== total) || (!data.length && rows.length < count) || rows.length + data.length > count) {
        return { rows, error: new Error(`workspace_records select: số dòng ${type} thay đổi trong lúc đọc (${rows.length + data.length}/${count}).`) };
      }
      total = count;
      rows.push(...data);
      if (rows.length >= total) break;
      continue;
    }
    if (data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return { rows, error: null };
}

export async function migrateLegacyRecords(client, workspaceId, opts = {}) {
  const pageSize = opts.pageSize ?? PAGE_SIZE;
  const typesToRun = Array.isArray(opts.types) && opts.types.length ? opts.types : TYPES;
  const requirePristine = Boolean(opts.requirePristine);
  const targetWorkspaceId = workspaceId;
  const sourceWorkspaceId = String(opts.sourceWorkspaceId ?? opts.legacyWorkspaceId ?? workspaceId);
  const summary = {
    sourceWorkspaceId,
    targetWorkspaceId,
    entities: {},
    errors: [],
    totalSource: 0,
    totalExpected: opts.expectedTotalCount ?? null,
    sourceChanged: false,
  };

  for (const type of typesToRun) {
    const table = TABLE_BY_TYPE[type];

    // 1. Đọc legacy workspace_records phân trang (dùng sourceWorkspaceId UUID của bảng legacy)
    const { rows: legacy, error: readErr } = await readLegacyByType(client, sourceWorkspaceId, type, pageSize);
    if (readErr) {
      if (isMissingTableError(readErr)) {
        summary.legacyTableMissing = true;
        summary.errors.push({
          type: '*',
          table: 'workspace_records',
          phase: 'read_legacy',
          code: readErr.code || '',
          error: `Bảng legacy workspace_records không tồn tại trên Supabase (${readErr.message || String(readErr)}). Hãy nạp dữ liệu từ real-data-bundle.json bằng nút Seed hoặc scripts/seed-kk-from-bundle.mjs.`,
        });
        break;
      }
      summary.errors.push({
        type,
        table: 'workspace_records',
        targetTable: table,
        phase: 'read_legacy',
        code: readErr.code || '',
        error: readErr.message || String(readErr),
      });
      summary.entities[type] = {
        table,
        source: 0,
        uniqueSource: 0,
        inserted: 0,
        skippedExisting: 0,
        missing: 0,
        payloadMismatch: 0,
        target: 0,
        done: false,
        writeFailed: true,
      };
      continue;
    }
    summary.totalSource += legacy.length;

    if (legacy.length === 0) {
      summary.entities[type] = {
        table,
        source: 0,
        uniqueSource: 0,
        inserted: 0,
        skippedExisting: 0,
        missing: 0,
        payloadMismatch: 0,
        target: 0,
        done: true,
        skipped: true,
      };
      continue;
    }

    // 2. Map sang record shape thật + gán row_uid ổn định theo biến thể
    const recs = legacy.map((row) => {
      const p = row.payload && typeof row.payload === 'object' ? { ...row.payload } : {};
      return { ...p, workspaceId: targetWorkspaceId };
    });
    const prepared = assignRowUidsByVariant(type, recs, targetWorkspaceId);

    // 3. Đọc danh sách entity_key hiện có trong kk_* (P0-8: bỏ qua dòng đã tồn tại, KHÔNG ghi đè!)
    const { byKey: existingByKey, error: targetReadErr } = await fetchExistingRows(client, table, targetWorkspaceId, pageSize);
    if (targetReadErr) {
      summary.errors.push({
        type,
        table,
        phase: 'read_target',
        code: targetReadErr.code || '',
        error: targetReadErr.message || String(targetReadErr),
      });
      summary.entities[type] = {
        table,
        source: legacy.length,
        uniqueSource: 0,
        inserted: 0,
        skippedExisting: 0,
        missing: 0,
        payloadMismatch: 0,
        target: 0,
        done: false,
        writeFailed: true,
      };
      continue;
    }
    if (requirePristine && existingByKey.size > 0) {
      summary.errors.push({
        type,
        table,
        phase: 'require_pristine',
        code: 'TARGET_NOT_EMPTY',
        error: `Bảng đích ${table} đã có ${existingByKey.size} dòng (requirePristine=true).`,
      });
      summary.entities[type] = {
        table,
        source: legacy.length,
        uniqueSource: 0,
        inserted: 0,
        skippedExisting: existingByKey.size,
        missing: 0,
        payloadMismatch: 0,
        target: existingByKey.size,
        done: false,
        writeFailed: true,
      };
      continue;
    }

    // 4. Khử trùng nguồn theo kkEntityKey và CHỈ lấy dòng chưa có trong kk_*
    const uniqueByKey = new Map();
    const toInsertRows = [];
    const insertedKeySet = new Set();
    let skippedExisting = 0;
    let mapFailed = false;
    for (let idx = 0; idx < prepared.length; idx += 1) {
      const rec = prepared[idx];
      let row;
      try {
        row = recordToRow(table, targetWorkspaceId, rec, { includeVersion: true, version: 1 });
      } catch (e) {
        mapFailed = true;
        summary.errors.push({
          type,
          table,
          phase: 'map',
          code: 'MAP_ERROR',
          error: e.message || String(e),
          sampleKeys: [String(legacy[idx]?.entity_key ?? idx)],
        });
        break;
      }
      const k = row.entity_key;
      if (uniqueByKey.has(k)) continue;
      uniqueByKey.set(k, row);
      if (existingByKey.has(k)) {
        skippedExisting += 1;
        continue;
      }
      toInsertRows.push(row);
      insertedKeySet.add(k);
    }

    // 5. INSERT-only từng chunk 500 (nếu chunk đụng 23505 do chạy đồng thời -> insert từng dòng bỏ qua 23505)
    let writeFailed = mapFailed;
    let inserted = 0;
    if (!writeFailed) {
      for (let i = 0; i < toInsertRows.length; i += CHUNK_SIZE) {
        const chunk = toInsertRows.slice(i, i + CHUNK_SIZE);
        const { data, error } = await client.from(table).insert(chunk).select('id,version,entity_key');
        if (!error) {
          inserted += (data || chunk).length;
          continue;
        }
        if (String(error.code || '') === '23505') {
          for (const singleRow of chunk) {
            const { error: singleErr } = await client.from(table).insert([singleRow]).select('id,version,entity_key');
            if (!singleErr) {
              inserted += 1;
            } else if (String(singleErr.code || '') === '23505') {
              skippedExisting += 1;
              insertedKeySet.delete(singleRow.entity_key);
            } else {
              writeFailed = true;
              summary.errors.push({
                type,
                table,
                phase: 'write',
                code: singleErr.code || '',
                error: singleErr.message || String(singleErr),
                sampleKeys: [singleRow.entity_key],
              });
              break;
            }
          }
          if (writeFailed) break;
        } else {
          writeFailed = true;
          summary.errors.push({
            type,
            table,
            phase: 'write',
            code: error.code || '',
            error: error.message || String(error),
            sampleKeys: chunk.slice(0, 3).map((r) => r.entity_key),
          });
          break;
        }
      }
    }

    // 6. Đọc lại kk_* xác nhận từng khóa VÀ đối chiếu sâu samePayload cho các dòng mới chèn
    const { byKey: afterByKey, error: verifyErr } = await fetchExistingRows(client, table, targetWorkspaceId, pageSize);
    if (verifyErr) {
      writeFailed = true;
      summary.errors.push({
        type,
        table,
        phase: 'verify_target',
        code: verifyErr.code || '',
        error: verifyErr.message || String(verifyErr),
      });
    }
    let missingCount = 0;
    let payloadMismatchCount = 0;
    const missingSamples = [];
    const mismatchSamples = [];
    if (!verifyErr) {
      for (const [k, expectedRow] of uniqueByKey.entries()) {
        const saved = afterByKey.get(k);
        if (!saved) {
          missingCount += 1;
          if (missingSamples.length < 5) missingSamples.push(k);
          continue;
        }
        if (insertedKeySet.has(k) && expectedRow.payload !== undefined) {
          const expectedJson = jsonRoundTrip(expectedRow.payload);
          const savedJson = jsonRoundTrip(saved.payload ?? {});
          if (!samePayload(savedJson, expectedJson)) {
            payloadMismatchCount += 1;
            if (mismatchSamples.length < 5) {
              const diffFields = firstPayloadDiffKeys(expectedJson, savedJson);
              mismatchSamples.push(diffFields.length ? `${k} [${diffFields.join(',')}]` : k);
            }
          }
        }
      }
      if (missingCount > 0) {
        summary.errors.push({
          type,
          table,
          phase: 'verify_missing',
          code: 'MISSING_ROWS',
          error: `Thiếu ${missingCount} dòng sau khi ghi vào ${table}.`,
          sampleKeys: missingSamples,
        });
      }
      if (payloadMismatchCount > 0) {
        summary.errors.push({
          type,
          table,
          phase: 'verify_payload',
          code: 'PAYLOAD_MISMATCH',
          error: `Lệch payload ở ${payloadMismatchCount} dòng mới chèn vào ${table}.`,
          sampleKeys: mismatchSamples,
        });
      }
    } else {
      missingCount = uniqueByKey.size;
    }

    // 7. Đọc lại nguồn legacy để phát hiện thay đổi trong lúc di trú
    let entitySourceChanged = false;
    const { rows: legacyAfter, error: reReadErr } = await readLegacyByType(client, sourceWorkspaceId, type, pageSize);
    if (reReadErr) {
      writeFailed = true;
      summary.errors.push({
        type,
        table: 'workspace_records',
        phase: 'reread_legacy',
        code: reReadErr.code || '',
        error: reReadErr.message || String(reReadErr),
      });
    } else if (!samePayload(jsonRoundTrip(legacy), jsonRoundTrip(legacyAfter))) {
      entitySourceChanged = true;
      summary.sourceChanged = true;
      summary.errors.push({
        type,
        table: 'workspace_records',
        phase: 'source_changed',
        code: 'SOURCE_CHANGED',
        error: `Nguồn legacy ${type} thay đổi trong lúc chuyển. Cần kiểm tra lại.`,
      });
    }

    const uniqueSourceCount = uniqueByKey.size;
    const targetCount = verifyErr ? existingByKey.size : afterByKey.size;
    const done = !writeFailed && missingCount === 0 && payloadMismatchCount === 0 && !entitySourceChanged;

    // 8. Ghi kk_migration_log (KHÔNG xóa workspace_records; KHÔNG mark done nếu ghi lỗi/thiếu khóa/lệch payload/nguồn đổi)
    const { error: logErr } = await client
      .from('kk_migration_log')
      .upsert(
        {
          entity_type: type,
          workspace_id: targetWorkspaceId,
          source_count: legacy.length,
          target_count: targetCount,
          done,
          migrated_at: done ? new Date().toISOString() : null,
        },
        { onConflict: 'entity_type,workspace_id' },
      );
    if (logErr) {
      summary.errors.push({
        type,
        table: 'kk_migration_log',
        phase: 'log',
        code: logErr.code || '',
        error: logErr.message || String(logErr),
      });
    }

    summary.entities[type] = {
      table,
      source: legacy.length,
      uniqueSource: uniqueSourceCount,
      inserted,
      skippedExisting,
      missing: missingCount,
      payloadMismatch: payloadMismatchCount,
      sourceChanged: entitySourceChanged,
      target: targetCount,
      writeFailed,
      done,
    };
  }

  if (Number.isInteger(opts.expectedTotalCount) && summary.totalSource !== opts.expectedTotalCount) {
    summary.errors.push({
      type: '*',
      table: 'workspace_records',
      phase: 'expected_total_count',
      code: 'COUNT_MISMATCH',
      error: `Tổng dòng legacy đọc được (${summary.totalSource}) khác expectedTotalCount (${opts.expectedTotalCount}).`,
    });
  }

  return summary;
}

export async function ensureMigrated(client, workspaceId, opts = {}) {
  const { role } = opts.role ? { role: opts.role } : await getMyRole(client);
  if (role !== 'he_thong') {
    return { skipped: true, reason: 'not_he_thong' };
  }

  const { data: logs, error: logErr } = await client
    .from('kk_migration_log')
    .select('entity_type,done')
    .eq('workspace_id', workspaceId);
  if (logErr) {
    return {
      skipped: true,
      reason: 'log_read_error',
      error: logErr.message || String(logErr),
      errors: [{ type: '*', table: 'kk_migration_log', phase: 'read_log', code: logErr.code || '', error: logErr.message || String(logErr) }],
    };
  }

  const doneSet = new Set((logs || []).filter((r) => r.done).map((r) => r.entity_type));
  const pending = TYPES.filter((t) => !doneSet.has(t));
  if (pending.length === 0) return { skipped: true, pending: [] };

  // Dùng GET thay vì HEAD vì PostgREST trả body rỗng cho HEAD 404 làm mất mã PGRST205
  const probe = await client
    .from('workspace_records')
    .select('entity_type')
    .limit(1);
  if (isMissingTableError(probe?.error)) {
    const now = new Date().toISOString();
    const logErrors = [];
    for (const t of pending) {
      const { error: upsertErr } = await client.from('kk_migration_log').upsert(
        {
          entity_type: t,
          workspace_id: workspaceId,
          source_count: 0,
          target_count: 0,
          done: true,
          migrated_at: now,
        },
        { onConflict: 'entity_type,workspace_id' },
      );
      if (upsertErr) {
        logErrors.push({
          type: t,
          table: 'kk_migration_log',
          phase: 'log',
          code: upsertErr.code || '',
          error: upsertErr.message || String(upsertErr),
        });
      }
    }
    if (logErrors.length) {
      return { skipped: false, reason: 'log_write_error', errors: logErrors };
    }
    return { skipped: true, reason: 'no_legacy_table' };
  }
  if (probe?.error) {
    const msg = probe.error.message || String(probe.error);
    return {
      skipped: true,
      reason: 'legacy_probe_error',
      error: msg,
      errors: [{ type: '*', table: 'workspace_records', phase: 'probe_legacy', code: probe.error.code || '', error: msg }],
    };
  }

  // Giải quyết sourceWorkspaceId (UUID của workspace_records) tách biệt với workspaceId (text của kk_*)
  const resolved = await resolveLegacyWorkspaceId(
    client,
    workspaceId,
    opts.sourceWorkspaceId ?? opts.legacyWorkspaceId ?? '',
  );
  if (resolved.error || !resolved.workspaceId) {
    const err = resolved.error || { reason: 'legacy_workspace_not_found', code: '', message: 'Không xác định được workspace legacy UUID.' };
    return {
      skipped: false,
      reason: err.reason,
      error: err.message,
      candidates: resolved.candidates || [],
      targetWorkspaceId: workspaceId,
      errors: [{ type: '*', table: 'workspace_members', phase: 'resolve_legacy_workspace', code: err.code || '', error: err.message }],
    };
  }

  const summary = await migrateLegacyRecords(client, workspaceId, {
    ...opts,
    sourceWorkspaceId: resolved.workspaceId,
    types: pending,
  });
  return {
    skipped: false,
    pending,
    sourceWorkspaceId: resolved.workspaceId,
    sourceResolution: resolved.source,
    targetWorkspaceId: workspaceId,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Polling 30 giây — bản nhẹ không tải bảng lớn kk_chemical_norm / kk_material_issue
// - Ưu tiên RPC SECURITY INVOKER kk_workspace_fingerprint (1 round-trip, < 1 KB).
// - Fallback metadata 1 dòng (updated_at, version — KHÔNG lấy payload, bỏ qua
//   HEAVY_TYPES trừ khi includeHeavy=true).
// - Chỉ tải lại đúng bảng lõi có fingerprint thay đổi; bảng nặng chỉ invalidates cache.
// ---------------------------------------------------------------------------
const missingFingerprintRpcClients = new WeakSet();

function isMissingRpcError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '');
  return code === 'PGRST202' || code === '42883' || /could not find the function|function .* does not exist/i.test(msg);
}

export async function fetchKkFingerprint(client, workspaceId, opts = {}) {
  const includeHeavy = Boolean(opts.includeHeavy);
  const byType = {};
  const byTable = {};

  const tryRpc = opts.useRpc !== false && typeof client.rpc === 'function' && !missingFingerprintRpcClients.has(client);
  if (tryRpc) {
    const { data, error } = await client.rpc('kk_workspace_fingerprint', { p_workspace_id: workspaceId });
    if (!error && Array.isArray(data)) {
      const typeByTable = Object.fromEntries(TYPES.map((t) => [TABLE_BY_TYPE[t], t]));
      for (const row of data) {
        const tbl = row.table_name;
        const type = typeByTable[tbl];
        if (!type) continue;
        if (!includeHeavy && HEAVY_TYPES.has(type)) continue;
        const entry = `${row.row_count == null ? '' : Number(row.row_count)}:${row.max_updated_at ?? ''}:${row.max_version ?? ''}`;
        byTable[tbl] = entry;
        byType[type] = entry;
      }
      const combined = Object.keys(byType).sort().map((t) => `${t}=${byType[t]}`).join('|');
      return { source: 'rpc', byTable, byType, combined };
    }
    if (isMissingRpcError(error)) {
      missingFingerprintRpcClients.add(client);
    } else if (error) {
      throw mapSupabaseError('kk_workspace_fingerprint', 'rpc', error);
    }
  }

  // Fallback không tải payload: chỉ đọc 1 dòng (updated_at, version) + count trên bảng lõi
  // (không đụng kk_chemical_norm / kk_material_issue khi chưa có RPC + index)
  const targetTypes = opts.includeHeavyInFallback ? TYPES : CORE_TYPES;
  await Promise.all(targetTypes.map(async (type) => {
    const tbl = TABLE_BY_TYPE[type];
    let q = client
      .from(tbl)
      .select('updated_at,version', { count: 'exact' })
      .eq('workspace_id', workspaceId)
      .order('updated_at', { ascending: false });
    if (typeof q.limit === 'function') q = q.limit(1);
    else q = q.range(0, 0);
    const { data, count, error } = await q;
    if (error) throw mapSupabaseError(tbl, 'fingerprint', error);
    const top = Array.isArray(data) ? data[0] : null;
    const entry = `${Number.isInteger(count) ? count : (data?.length ?? 0)}:${top?.updated_at ?? ''}:${top?.version ?? ''}`;
    byTable[tbl] = entry;
    byType[type] = entry;
  }));

  const combined = Object.keys(byType).sort().map((t) => `${t}=${byType[t]}`).join('|');
  return { source: 'metadata', byTable, byType, combined };
}

function hashItemList(list) {
  return list
    .map((r) => `${r?.id ?? ''}:${r?.row_uid ?? ''}:${r?.version ?? ''}:${r?.updatedAt ?? ''}`)
    .join(',');
}

export function stateFingerprint(state) {
  const parts = [];
  for (const k of Object.keys(state || {}).sort()) {
    if (k === '__meta') continue;
    const val = state[k];
    if (Array.isArray(val)) {
      parts.push(`${k}#${val.length}=${fnv1a64(hashItemList(val))}`);
    } else if (k === 'workshopCounts' && val && Array.isArray(val.rows)) {
      const extra = `${JSON.stringify(val.dates ?? null)}|${(val.warnings || []).length}`;
      parts.push(`${k}#${val.rows.length}=${fnv1a64(`${hashItemList(val.rows)}|${extra}`)}`);
    } else if (val && typeof val === 'object') {
      const entries = Object.keys(val).sort().map((ek) => {
        const r = val[ek];
        return `${ek}:${r?.id ?? ''}:${r?.version ?? ''}:${r?.updatedAt ?? ''}`;
      }).join(',');
      parts.push(`${k}#${Object.keys(val).length}=${fnv1a64(entries)}`);
    }
  }
  return parts.join('|');
}

export function startKkPolling(client, workspaceId, warehouseId, onChange, opts = {}) {
  const baseMs = opts.intervalMs ?? 30000;
  const maxBackoffMs = opts.maxBackoffMs ?? 300000;
  const lightweight = Boolean(opts.lightweight);
  const skipInitialTick = Boolean(opts.skipInitialTick);
  let timer = null;
  let stopped = false;
  let inFlight = false;
  let backoff = baseMs;
  let lastFp = opts.initialFingerprint?.combined ?? null;
  let lastFpByType = opts.initialFingerprint?.byType ? { ...opts.initialFingerprint.byType } : null;
  let consecutiveErrors = 0;
  let lastError = null;
  let lastSuccessAt = null;

  async function tickLightweight() {
    const fp = await fetchKkFingerprint(client, workspaceId, {
      includeHeavy: opts.includeHeavy !== false,
      useRpc: opts.useRpc,
    });
    if (stopped) return;

    const changedCoreTypes = [];
    const changedHeavyTypes = [];
    if (lastFpByType) {
      for (const [type, val] of Object.entries(fp.byType)) {
        if (lastFpByType[type] !== val) {
          if (HEAVY_TYPES.has(type)) changedHeavyTypes.push(type);
          else changedCoreTypes.push(type);
        }
      }
    }

    lastFp = fp.combined;
    lastFpByType = { ...fp.byType };

    if (changedCoreTypes.length > 0) {
      const changedMap = {};
      await Promise.all(changedCoreTypes.map(async (type) => {
        changedMap[type] = await loadKkTableRows(client, workspaceId, type, { warehouseId: null });
      }));
      if (stopped) return;
      if (typeof opts.onTablesChanged === 'function') {
        try { opts.onTablesChanged(changedMap, fp); } catch { /* lỗi UI không làm chết poll */ }
      }
    }
    if (changedHeavyTypes.length > 0 && typeof opts.onHeavyChanged === 'function') {
      try { opts.onHeavyChanged(changedHeavyTypes, fp); } catch { /* lỗi UI không làm chết poll */ }
    }
    if (typeof onChange === 'function' && (changedCoreTypes.length > 0 || changedHeavyTypes.length > 0)) {
      try { onChange(null, { fp, changedCoreTypes, changedHeavyTypes }); } catch { /* ignore */ }
    }
  }

  async function tickFull() {
    const state = await loadKkRecords(client, workspaceId, warehouseId);
    if (stopped) return;
    const fp = stateFingerprint(state);
    const changed = fp !== lastFp;
    lastFp = fp;
    if (changed && typeof onChange === 'function') {
      try { onChange(state, state.__meta); } catch { /* lỗi UI không làm chết poll */ }
    }
  }

  async function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      if (lightweight) await tickLightweight();
      else await tickFull();
      if (stopped) return;
      const recovered = consecutiveErrors > 0;
      backoff = baseMs;
      consecutiveErrors = 0;
      lastError = null;
      lastSuccessAt = new Date().toISOString();
      if (recovered && typeof opts.onStatusChange === 'function') {
        try { opts.onStatusChange({ ok: true, consecutiveErrors: 0, lastError: null, lastSuccessAt }); } catch { /* ignore */ }
      }
    } catch (e) {
      consecutiveErrors += 1;
      lastError = e;
      backoff = Math.min(backoff * 2, maxBackoffMs);
      if (typeof opts.onError === 'function') {
        try { opts.onError(e, { nextBackoffMs: backoff, consecutiveErrors }); } catch { /* ignore */ }
      }
      if (typeof opts.onStatusChange === 'function') {
        try { opts.onStatusChange({ ok: false, consecutiveErrors, lastError: e, nextBackoffMs: backoff, lastSuccessAt }); } catch { /* ignore */ }
      }
    } finally {
      inFlight = false;
      if (!stopped) {
        timer = setTimeout(tick, backoff);
      }
    }
  }

  timer = setTimeout(tick, skipInitialTick ? baseMs : 0);

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    get stopped() { return stopped; },
    getStatus() {
      return { stopped, inFlight, consecutiveErrors, lastError, lastSuccessAt, nextBackoffMs: backoff, lastFingerprint: lastFp };
    },
  };
}
