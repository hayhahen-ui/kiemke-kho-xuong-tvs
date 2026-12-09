import { inventoryKey, normalizeJoinKey, orderKey, productMappingKey } from './model.js';

const TYPES = ['material', 'bom', 'order', 'inventory', 'norm', 'production_order', 'product_mapping', 'chemical_norm', 'import_meta', 'workshop_count', 'material_issue'];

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
  for (let from = 0; ; from += 1000) {
    const { data, error } = await client
      .from('workspace_records')
      .select('entity_type, entity_key, payload')
      .eq('workspace_id', workspaceId)
      .order('entity_type')
      .order('entity_key')
      .range(from, from + 999);
    if (error) throw error;
    all.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const state = { materials: [], bom: [], orders: [], productionOrders: [], productMappings: [], orderMappings: [], chemicalNorms: [], importMeta: {}, inventory: {}, norms: [], workshopCounts: null, materialIssues: [] };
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
  if (type === 'workshop_count') return `${item.warehouseId}|${item.materialCode}|${item.unit}|${normalizeJoinKey(item.materialColor)}`;
  // Format: warehouseId|po|stage|materialCode|unit|normalizedMaterialColor (6 segments; empty color keeps trailing '|')
  if (type === 'material_issue') return `${item.warehouseId}|${item.po || ''}|${item.stage || ''}|${item.materialCode}|${item.unit || ''}|${normalizeJoinKey(item.materialColor)}`;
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
    for (let index = 0; index < rows.length; index += 500) {
      const { error } = await client.from('workspace_records').upsert(rows.slice(index, index + 500), {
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
      for (let index = 0; index < legacyKeys.length; index += 500) {
        const table = client.from('workspace_records');
        if (typeof table.delete !== 'function') break;
        const { error } = await table
          .delete()
          .eq('workspace_id', workspaceId)
          .eq('entity_type', type)
          .in('entity_key', legacyKeys.slice(index, index + 500));
        if (error) throw error;
      }
    }
  }
}
