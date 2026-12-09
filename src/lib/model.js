export const PLANTS = [
  { id: 'HOA_MAU', name: 'Hóa mẫu', short: 'HM', color: 'violet' },
  { id: 'LAF', name: 'Nhà máy LAF', short: 'LAF', color: 'blue' },
  { id: 'LVF', name: 'Nhà máy LVF', short: 'LVF', color: 'green' },
];

export const WAREHOUSES = [
  { id: 'HOA_MAU_LAF', name: 'Kho Hóa mẫu LAF', kind: 'chemical', color: 'violet' },
  { id: 'HOA_MAU_LVF', name: 'Kho Hóa mẫu LVF', kind: 'chemical', color: 'violet' },
  { id: 'LAF', name: 'Kho xưởng LAF', kind: 'factory', color: 'blue' },
  { id: 'LVF', name: 'Kho xưởng LVF', kind: 'factory', color: 'green' },
];

export const money = (value, digits = 0) => new Intl.NumberFormat('vi-VN', {
  minimumFractionDigits: digits,
  maximumFractionDigits: digits,
}).format(Number(value) || 0);

// A variance under 1e-4 is rounding noise inside one unit, not a real surplus.
export const VARIANCE_TOLERANCE = 0.0001;
export const varianceStatus = (variance) => {
  const value = Number(variance);
  if (!Number.isFinite(value) || Math.abs(value) <= VARIANCE_TOLERANCE) return 'Đủ';
  return value > 0 ? 'Dư' : 'Thiếu';
};
// Variance cells show three decimals so a 0,004 surplus is never printed as 0,00.
export const formatVariance = (value, digits = 3) => (
  value === null || value === undefined || value === '' || !Number.isFinite(Number(value))
    ? ''
    : money(Number(value), digits)
);

export const productKey = (model, color) => `${String(model || '').trim()}_${String(color || '').trim()}`;
export const productMappingKey = (row) => normalizeJoinKey(row.sourceProductCode)
  ? `CODE|${normalizeJoinKey(row.sourceProductCode)}`
  : `PAIR|${normalizeJoinKey(row.sourceModel)}|${normalizeJoinKey(row.sourceColor)}`;
export const inventoryKey = (plant, catalogNo) => `${plant}|${catalogNo}`;
export const orderKey = (order) => {
  const command = normalizeJoinKey(order.orderNo);
  const source = command || [order.purchaseOrder, order.salesOrder, order.productCode].map(normalizeJoinKey).join('|');
  return `${source}|${normalizeJoinKey(order.model)}|${normalizeJoinKey(order.color)}`;
};
export const normalizeJoinKey = (value) => String(value ?? '')
  .replace(/\u00a0/g, ' ')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[đĐ]/g, 'D')
  .replace(/\s+/g, ' ')
  .trim()
  .toUpperCase();

export const orderMappingKey = (row) => [
  row.sourceOrderNo, row.sourcePurchaseOrder, row.sourceSalesOrder,
  row.sourceModel, row.sourceColor, row.sourceProductCode,
].map((value) => normalizeJoinKey(value)).join('|');

function mappingMatchesOrder(order, mapping) {
  if (!mapping.targetOrderNo || !mapping.sourceModel || !mapping.sourceColor) return false;
  if (normalizeJoinKey(mapping.sourceModel) !== normalizeJoinKey(order.model)
    || normalizeJoinKey(mapping.sourceColor) !== normalizeJoinKey(order.color)) return false;
  const fields = [
    ['sourceOrderNo', 'orderNo'],
    ['sourcePurchaseOrder', 'purchaseOrder'],
    ['sourceSalesOrder', 'salesOrder'],
    ['sourceProductCode', 'productCode'],
  ];
  const hasIdentifier = fields.some(([source]) => normalizeJoinKey(mapping[source]));
  return hasIdentifier && fields.every(([source, target]) => (
    !normalizeJoinKey(mapping[source]) || normalizeJoinKey(mapping[source]) === normalizeJoinKey(order[target])
  ));
}

const chemicalIndexCache = new WeakMap();

function sourceProductKey(sourceId, row) {
  return [sourceId, row.model, row.color].map(normalizeJoinKey).join('|');
}

function commandProductKey(command, row) {
  return [command, row.model, row.color].map(normalizeJoinKey).join('|');
}

function chemicalCommandIndex(rows) {
  if (chemicalIndexCache.has(rows)) return chemicalIndexCache.get(rows);
  const bySourceProduct = new Map();
  const byCommandProduct = new Set();
  for (const row of rows || []) {
    const command = normalizeJoinKey(row.productionOrder);
    if (!command) continue;
    byCommandProduct.add(commandProductKey(command, row));
    for (const sourceId of [row.purchaseOrder, row.salesOrder].map(normalizeJoinKey).filter(Boolean)) {
      const key = sourceProductKey(sourceId, row);
      if (!bySourceProduct.has(key)) bySourceProduct.set(key, new Map());
      bySourceProduct.get(key).set(command, String(row.productionOrder).trim());
    }
  }
  const index = { bySourceProduct, byCommandProduct };
  if (rows && typeof rows === 'object') chemicalIndexCache.set(rows, index);
  return index;
}

function commandsForOrder(order, index) {
  const commands = new Map();
  for (const sourceId of [order.purchaseOrder, order.salesOrder].map(normalizeJoinKey).filter(Boolean)) {
    for (const [normalized, command] of index.bySourceProduct.get(sourceProductKey(sourceId, order)) || []) commands.set(normalized, command);
  }
  return [...commands.values()];
}

function indexRowsBySourceProduct(rows) {
  const index = new Map();
  for (const row of rows) {
    for (const sourceId of [row.purchaseOrder, row.salesOrder].map(normalizeJoinKey).filter(Boolean)) {
      const key = sourceProductKey(sourceId, row);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
  }
  return index;
}

function sourceCandidates(index, row) {
  const candidates = new Map();
  for (const sourceId of [row.purchaseOrder, row.salesOrder].map(normalizeJoinKey).filter(Boolean)) {
    for (const candidate of index.get(sourceProductKey(sourceId, row)) || []) candidates.set(candidate, candidate);
  }
  return [...candidates.values()];
}

/** Resolve a progress row to the canonical chemical production command without guessing on conflicts. */
export function resolveOrderCommand(order, chemicalRows = [], orderMappings = []) {
  const manual = (orderMappings || []).filter((mapping) => mappingMatchesOrder(order, mapping));
  const manualTargets = [...new Set(manual.map((mapping) => String(mapping.targetOrderNo).trim()).filter(Boolean))];
  if (manualTargets.length === 1) return { orderNo: manualTargets[0], resolution: 'manual', candidates: manualTargets };
  if (manualTargets.length > 1) return { orderNo: '', resolution: 'ambiguous', candidates: manualTargets };

  const index = chemicalCommandIndex(chemicalRows);
  const sourceCommand = String(order.orderNo || '').trim();
  if (sourceCommand && index.byCommandProduct.has(commandProductKey(sourceCommand, order))) {
    return { orderNo: sourceCommand, resolution: 'source', candidates: [sourceCommand] };
  }

  const candidates = [...commandsForOrder(order, index)];
  if (candidates.length === 1) return { orderNo: candidates[0], resolution: 'automatic', candidates };
  if (candidates.length > 1) return { orderNo: '', resolution: 'ambiguous', candidates };
  if (sourceCommand) return { orderNo: sourceCommand, resolution: 'source', candidates: [sourceCommand] };
  return { orderNo: '', resolution: 'unmapped', candidates: [] };
}

export function getWarehouseName(id) {
  return WAREHOUSES.find((warehouse) => warehouse.id === id)?.name || id;
}

function activeRows(rows, importMeta, taskId) {
  const batchId = importMeta?.[taskId]?.batchId;
  return batchId ? (rows || []).filter((row) => row.batchId === batchId) : (rows || []);
}

export function productionOrderQuantity(order) {
  if (order.productionQty !== undefined && order.productionQty !== null && order.productionQty !== '') {
    return Number(order.productionQty) || 0;
  }
  return Number(order.plannedQty) || 0;
}

function warehouseFromPlant(plant) {
  if (plant === 'LAF' || plant === 'LVF') return plant;
  if (plant === 'HOA_MAU_LAF' || plant === 'HOA_MAU_LVF') return plant;
  return '';
}

export const validStageNum = (value) => (
  value === '' || value === null || value === undefined || !Number.isFinite(Number(value)) || Number(value) < 0
    ? null
    : Number(value)
);

/**
 * Sequential production flow: Chặt (LAF_CUT) -> May (LVF_SEW) -> Gò (LVF_GO) -> Đóng thùng / Nhập kho / Xuất kho.
 * The recorded numbers are used as-is: progress is what the source workbook says.
 */
export function resolveEffectiveStageQuantities(stageQuantities = {}) {
  const stages = stageQuantities || {};
  return {
    ...stages,
    LAF_CUT: validStageNum(stages.LAF_CUT),
    LVF_SEW: validStageNum(stages.LVF_SEW),
    LVF_GO: validStageNum(stages.LVF_GO),
  };
}

/**
 * Legacy stage inference, kept for explanation/reporting only. A downstream
 * stage implies the upstream ones completed at least that many pairs. It never
 * feeds the stock calculation.
 */
export function inferStageQuantities(stageQuantities = {}) {
  const stages = stageQuantities || {};
  const rawChat = validStageNum(stages.LAF_CUT);
  const rawMay = validStageNum(stages.LVF_SEW);
  const rawGo = validStageNum(stages.LVF_GO);
  const downstreamCandidates = [stages.RECEIVED, stages.PACKED, stages.SHIPPED].map(validStageNum).filter((v) => v !== null);
  const downstreamEnd = downstreamCandidates.length ? Math.max(...downstreamCandidates) : null;

  const LVF_GO = downstreamEnd !== null && downstreamEnd > 0 ? Math.max(rawGo ?? 0, downstreamEnd) : rawGo;
  const LVF_SEW = LVF_GO !== null && LVF_GO > 0 ? Math.max(rawMay ?? 0, LVF_GO) : rawMay;
  const LAF_CUT = LVF_SEW !== null && LVF_SEW > 0 ? Math.max(rawChat ?? 0, LVF_SEW) : rawChat;

  return { ...stages, LAF_CUT, LVF_SEW, LVF_GO };
}

/**
 * Lists progress rows whose stages contradict each other (Gò > May > Chặt, a
 * stage above the order quantity, or packed/received above the stage numbers).
 * The stage numbers themselves are left untouched; this only asks for review.
 */
export function detectProgressAnomalies(orders = []) {
  const rows = [];
  for (const order of orders || []) {
    const stages = order.stageQuantities || {};
    const baseQty = productionOrderQuantity(order);
    const cut = validStageNum(stages.LAF_CUT);
    const sew = validStageNum(stages.LVF_SEW);
    const go = validStageNum(stages.LVF_GO);
    const packed = validStageNum(stages.PACKED);
    const received = validStageNum(stages.RECEIVED);
    const shipped = validStageNum(stages.SHIPPED);
    const downstreamEnd = [received, packed, shipped].filter((value) => value !== null).reduce((max, value) => (max === null || value > max ? value : max), null);
    const problems = [];
    if (downstreamEnd !== null && downstreamEnd > 0) {
      const missing = [];
      if ((cut ?? 0) < downstreamEnd) missing.push(`Chặt=${cut === null ? 'trống' : money(cut)}`);
      if ((sew ?? 0) < downstreamEnd) missing.push(`May=${sew === null ? 'trống' : money(sew)}`);
      if ((go ?? 0) < downstreamEnd) missing.push(`Gò=${go === null ? 'trống' : money(go)}`);
      if (missing.length) problems.push(`Đã đóng thùng/nhập kho ${money(downstreamEnd)} đôi nhưng tiến độ ghi thấp hơn (${missing.join(', ')}).`);
    }
    if (packed > (received ?? 0)) problems.push(`Đóng thùng (${money(packed)}) lớn hơn Nhập kho (${received ?? 'trống'}).`);
    if (sew > (cut ?? 0)) problems.push(`May (${money(sew)}) lớn hơn Chặt (${cut === null ? 'trống' : money(cut)}).`);
    if (go > (sew ?? 0)) problems.push(`Gò (${money(go)}) lớn hơn May (${sew === null ? 'trống' : money(sew)}).`);
    if (go > (cut ?? 0)) problems.push(`Gò (${money(go)}) lớn hơn Chặt (${cut === null ? 'trống' : money(cut)}).`);
    if (baseQty > 0) {
      for (const [label, value] of [['Chặt', cut], ['May', sew], ['Gò', go]]) {
        if (value !== null && value > baseQty) problems.push(`${label} (${money(value)}) lớn hơn số đôi đơn hàng (${money(baseQty)}).`);
      }
    }
    if (!problems.length) continue;
    rows.push({
      orderNo: order.orderNo || '',
      purchaseOrder: order.purchaseOrder || '',
      model: order.model || '',
      color: order.color || '',
      baseQty,
      cut,
      sew,
      go,
      packed,
      received,
      message: `${problems.join(' ')} Số ghi nhận giữ nguyên, hệ thống không tự nâng.`,
    });
  }
  return rows;
}

function stageQuantity(order, operation) {
  const normalized = normalizeJoinKey(operation);
  const stages = resolveEffectiveStageQuantities(order.stageQuantities);
  const releaseQty = productionOrderQuantity(order);
  if (!normalized) return releaseQty;
  let key;
  if (normalized.includes('CHAT') || normalized.includes('CUT')) key = 'LAF_CUT';
  else if (normalized.includes('MAY') || normalized.includes('SEW')) key = 'LVF_SEW';
  else if (/\bGO\b/.test(normalized) || normalized.includes('ASSEMB')) key = 'LVF_GO';
  else return null;
  const value = stages[key];
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > releaseQty) return null;
  return Math.max(0, releaseQty - Number(value));
}

/**
 * Canonical theoretical demand by target warehouse.
 * Chemical norms use the source's calculated chemical quantity (R) divided by source order quantity (G),
 * then scale by the released production quantity (TIEN-DO column T). Direct BOM rows use rate × released quantity.
 */
export function getTheoreticalRequirements(data, warehouseId) {
  const warehouse = WAREHOUSES.find((item) => item.id === warehouseId);
  if (!warehouse) return { rows: [], unmapped: [], hasSource: false };
  const taskId = 'chemical-norms:' + warehouseId;
  const chemicalRows = warehouse.kind === 'chemical'
    ? activeRows(data.chemicalNorms, data.importMeta, taskId).filter((row) => row.warehouseId === warehouseId)
    : WAREHOUSES.filter((item) => item.kind === 'chemical')
      .flatMap((item) => activeRows(data.chemicalNorms, data.importMeta, 'chemical-norms:' + item.id).filter((row) => row.warehouseId === item.id));
  const allChemicalRows = WAREHOUSES.filter((item) => item.kind === 'chemical')
    .flatMap((item) => activeRows(data.chemicalNorms, data.importMeta, 'chemical-norms:' + item.id).filter((row) => row.warehouseId === item.id));
  const productionOrders = activeRows(data.productionOrders, data.importMeta, 'production-orders');
  const orders = productionOrders.length ? productionOrders : (data.orders || []);
  const resolvedOrders = new Map();
  for (const order of orders) {
    const resolution = resolveOrderCommand(order, allChemicalRows, data.orderMappings || []);
    if (!resolution.orderNo) continue;
    const key = commandProductKey(resolution.orderNo, order);
    if (!resolvedOrders.has(key)) resolvedOrders.set(key, []);
    resolvedOrders.get(key).push(order);
  }
  const result = [];
  const unmapped = [];

  if (warehouse.kind === 'chemical') {
    for (const norm of chemicalRows) {
      const candidates = resolvedOrders.get(commandProductKey(norm.productionOrder, norm)) || [];
      if (candidates.length !== 1) {
        unmapped.push({ ...norm, reason: candidates.length > 1
          ? `Có ${candidates.length} dòng tiến độ cùng khớp chỉ lệnh + mã hàng + màu; cần đối chiếu.`
          : 'Không ghép duy nhất: có thể có nhiều chỉ lệnh hoặc thiếu mapping chỉ lệnh + mã hàng + màu; kiểm tra PO/SO.' });
        continue;
      }
      const order = candidates[0];
      const sourceQty = Number(norm.sourceOrderQty) || 0;
      const releasedQty = productionOrderQuantity(order);
      if (!(sourceQty > 0)) {
        unmapped.push({ ...norm, reason: 'Số lượng đơn hàng nguồn bằng 0 nên không thể quy đổi định mức.' });
        continue;
      }
      if (!Number.isFinite(Number(norm.sourceQuantity)) || Number(norm.sourceQuantity) < 0) {
        unmapped.push({ ...norm, reason: 'Số lượng hóa chất không hợp lệ.' });
        continue;
      }
      const rate = Number(norm.sourceQuantity) / sourceQty;
        result.push({
        warehouseId,
        sourceType: 'chemical',
        orderNo: norm.productionOrder,
        purchaseOrder: order.purchaseOrder || norm.purchaseOrder || '',
        model: order.model,
        color: order.color,
        component: norm.component || '',
        formulaName: norm.formulaName || '',
        materialCode: norm.materialCode || '',
        materialName: norm.materialName || '',
        materialColor: norm.materialColor || '',
        unit: norm.unit || '',
        specification: norm.specification || '',
        rate,
        basisQty: releasedQty,
        quantity: rate * releasedQty,
        sourceOrderQty: sourceQty,
        source: norm.sourceFile || 'DM-NPL-DH',
        sourceRow: norm.sourceRow,
      });
    }
    return { rows: result.filter((row) => row.quantity > 0), unmapped, hasSource: chemicalRows.length > 0 };
  }

  const orderBomRows = warehouse.kind === 'factory'
    ? activeRows(data.chemicalNorms, data.importMeta, taskId).filter((row) => row.warehouseId === warehouseId)
    : [];
  const orderBomCoveredOrders = new Set();
  for (const norm of orderBomRows) {
    const candidates = resolvedOrders.get(commandProductKey(norm.productionOrder, norm)) || [];
    if (candidates.length !== 1) {
      unmapped.push({ ...norm, reason: candidates.length > 1
        ? `Có ${candidates.length} dòng tiến độ cùng khớp chỉ lệnh + mã hàng + màu; cần đối chiếu.`
        : 'Không ghép duy nhất: thiếu dòng tiến độ tương ứng trong TIEN-DO-SX-DONHANG.' });
      continue;
    }
    const order = candidates[0];
    const sourceQty = Number(norm.sourceOrderQty) || 0;
    const releasedQty = productionOrderQuantity(order);
    if (!(sourceQty > 0) || !Number.isFinite(Number(norm.sourceQuantity)) || Number(norm.sourceQuantity) < 0) continue;
    orderBomCoveredOrders.add(commandProductKey(order.orderNo, order));
    if (releasedQty <= 0) continue;
    const basisQty = norm.operation ? stageQuantity(order, norm.operation) : releasedQty;
    if (basisQty === null) {
      unmapped.push({ orderNo: order.orderNo, model: order.model, color: order.color, materialCode: norm.materialCode || '', materialName: norm.materialName || '', reason: 'Công đoạn không xác định hoặc tiến độ thiếu/không hợp lệ; cần đối chiếu.' });
      continue;
    }
    const rate = Number(norm.sourceQuantity) / sourceQty;
    result.push({
      warehouseId,
      sourceType: 'order-bom',
      orderNo: norm.productionOrder,
      purchaseOrder: order.purchaseOrder || norm.purchaseOrder || '',
      model: order.model,
      color: order.color,
      component: norm.operation || norm.component || 'DM NHU CAU THEO BOM',
      formulaName: norm.formulaName || '',
      materialCode: norm.materialCode || '',
      materialName: norm.materialName || '',
      materialColor: norm.materialColor || '',
      unit: norm.unit || '',
      specification: norm.specification || '',
      rate,
      basisQty,
      quantity: rate * basisQty,
      sourceOrderQty: sourceQty,
      source: norm.sourceFile || 'DM NHU CAU THEO BOM',
      sourceRow: norm.sourceRow,
    });
  }

  const chemicalCodes = new Set(chemicalRows.map((row) => normalizeJoinKey(row.materialCode)).filter(Boolean));
  const colorCodesByOrder = new Map();
  for (const row of chemicalRows) {
    if (!row.colorCode) continue;
    const orderColorKey = [row.productionOrder, row.model, row.color].map(normalizeJoinKey).join('|');
    if (!colorCodesByOrder.has(orderColorKey)) colorCodesByOrder.set(orderColorKey, new Set());
    colorCodesByOrder.get(orderColorKey).add(row.colorCode);
  }
  const productMappingsBySource = new Map();
  for (const mapping of data.productMappings || []) {
    const key = [mapping.sourceModel, mapping.sourceColor].map(normalizeJoinKey).join('|');
    if (!productMappingsBySource.has(key)) productMappingsBySource.set(key, []);
    productMappingsBySource.get(key).push(mapping);
  }
  const productMappingsByCode = new Map();
  for (const mapping of data.productMappings || []) {
    if (!mapping.sourceProductCode) continue;
    const key = normalizeJoinKey(mapping.sourceProductCode);
    if (!productMappingsByCode.has(key)) productMappingsByCode.set(key, []);
    productMappingsByCode.get(key).push(mapping);
  }
  const materialsByNo = new Map((data.materials || []).map((item) => [String(item.catalogNo), item]));
  const bomByProduct = new Map();
  const mappedSourceLocations = new Set();
  for (const line of data.bom || []) {
    const key = [line.model, line.color].map(normalizeJoinKey).join('|');
    if (!bomByProduct.has(key)) bomByProduct.set(key, []);
    bomByProduct.get(key).push(line);
    const material = materialsByNo.get(String(line.catalogNo)) || {};
    const explicit = warehouseFromPlant(line.warehouseId) || warehouseFromPlant(line.plant);
    const choices = (material.plants || []).filter((id) => id === 'LAF' || id === 'LVF');
    if (explicit) mappedSourceLocations.add(explicit);
    else choices.forEach((id) => mappedSourceLocations.add(id));
  }
  for (const order of orders) {
    const releaseQty = productionOrderQuantity(order);
    if (releaseQty <= 0) continue;
    const sourceKey = [order.model, order.color].map(normalizeJoinKey).join('|');
    const pairMappings = productMappingsBySource.get(sourceKey) || [];
    const codeMappings = productMappingsByCode.get(normalizeJoinKey(order.productCode)) || [];
    const manualPairMappings = pairMappings.filter((mapping) => mapping.sourceType === 'manual');
    const manualCodeMappings = codeMappings.filter((mapping) => mapping.sourceType === 'manual');
    const explicitMappings = manualPairMappings.length ? manualPairMappings
      : manualCodeMappings.length ? manualCodeMappings
        : pairMappings.length ? pairMappings : codeMappings;
    const productKeys = new Set();
    if (explicitMappings.length) {
      for (const mapping of explicitMappings) {
        if (mapping.bomModel && mapping.bomColor) productKeys.add([mapping.bomModel, mapping.bomColor].map(normalizeJoinKey).join('|'));
      }
    } else {
      productKeys.add(sourceKey);
      const command = resolveOrderCommand(order, allChemicalRows, data.orderMappings || []).orderNo;
      const orderCodes = colorCodesByOrder.get([command, order.model, order.color].map(normalizeJoinKey).join('|')) || new Set();
      if (orderCodes.size === 1) productKeys.add([order.model, [...orderCodes][0]].map(normalizeJoinKey).join('|'));
    }
    if (productKeys.size > 1 && [...productKeys].filter((key) => bomByProduct.has(key)).length > 1) {
      unmapped.push({ orderNo: order.orderNo, model: order.model, color: order.color, reason: 'Nhiều mã hàng-màu BOM cùng khớp; cần mapping duy nhất.' });
      continue;
    }
    const bomLines = new Map();
    for (const key of productKeys) {
      for (const line of bomByProduct.get(key) || []) {
        const identity = [line.catalogNo, line.materialCode, line.materialColor, line.unit, line.warehouseId, line.productKey, line.rate, line.plant, line.operation, line.supplyRoute, line.size, line.process].join('|');
        bomLines.set(identity, line);
      }
    }
    if (!bomLines.size && (data.bom || []).length) {
      if (orderBomCoveredOrders.has(commandProductKey(order.orderNo, order))) continue;
      unmapped.push({
        orderNo: order.orderNo,
        model: order.model,
        color: order.color,
        reason: 'Không tìm thấy cặp mã hàng-màu trong định mức BOM trực tiếp.',
      });
      continue;
    }
    let hasTargetLine = false;
    for (const line of bomLines.values()) {
      const material = materialsByNo.get(String(line.catalogNo)) || {};
      const code = String(line.materialCode || material.materialCode || '').trim();
      const route = normalizeJoinKey(line.supplyRoute || '');
      const materialPlants = (material.plants || []).filter((id) => id === 'LAF' || id === 'LVF');
      const isKnownChemical = (material.plants || []).includes('HOA_MAU') || chemicalCodes.has(normalizeJoinKey(code));
      if (route.includes('HOA MAU') || route.includes('CHEMICAL') || (!route.includes('TRUC TIEP') && isKnownChemical)) continue;
      let target = warehouseFromPlant(line.warehouseId) || warehouseFromPlant(line.plant);
      if (!target && materialPlants.length === 1) target = materialPlants[0];
      if (!target) {
        unmapped.push({
          orderNo: order.orderNo,
          model: order.model,
          color: order.color,
          materialCode: code,
          materialName: material.name || '',
          reason: materialPlants.length > 1 ? 'Vật tư dùng nhiều nhà máy; cần khai báo kho nhận trong BOM.' : 'Chưa xác định được kho nhận LAF/LVF cho dòng BOM.',
        });
        continue;
      }
      if (target !== warehouseId) continue;
      hasTargetLine = true;
      const basisQty = stageQuantity(order, line.operation);
      if (basisQty === null) {
        unmapped.push({ orderNo: order.orderNo, model: order.model, color: order.color, materialCode: code, materialName: material.name || '', reason: 'Công đoạn không xác định hoặc tiến độ thiếu/không hợp lệ (vượt SL lệnh); cần đối chiếu.' });
        continue;
      }
        result.push({
        warehouseId,
        sourceType: 'direct',
        orderNo: order.orderNo,
        purchaseOrder: order.purchaseOrder || '',
        model: order.model,
        color: order.color,
        component: line.operation || 'Theo định mức BOM',
        formulaName: '',
        materialCode: code || String(line.catalogNo || ''),
        materialName: material.name || line.materialName || '',
        materialColor: line.materialColor || '',
        unit: line.unit || material.unit || '',
        specification: material.colorScope || '',
        rate: Number(line.rate) || 0,
        basisQty,
        basisType: line.operation ? 'Còn lại tại công đoạn' : 'Số lượng lệnh sản xuất',
        quantity: (Number(line.rate) || 0) * basisQty,
        sourceOrderQty: Number(order.plannedQty) || 0,
        source: line.sourceFile || 'Ma trận BOM',
        sourceRow: line.sourceRow,
      });
    }
    if (data._snapshotStrictCoverage && !hasTargetLine && !orderBomCoveredOrders.has(commandProductKey(order.orderNo, order))) unmapped.push({orderNo:order.orderNo,model:order.model,color:order.color,reason:'Có mã hàng-màu trong BOM nhưng chưa có dòng định mức trực tiếp xác định cho kho này; không kết luận bằng 0.'});
  }
  // One demand figure per (order, model, color, material). Duplicate BOM rows
  // for the same material at different operations must not be added up; the
  // row with the smallest basis quantity (deepest stage reached) wins, which is
  // also what removes the double count of the confirmed-WIP path.
  return { rows: deduplicateBomRows(result).filter((row) => row.quantity > 0), unmapped, hasSource: orderBomRows.length > 0 || mappedSourceLocations.has(warehouseId) };
}

export function deduplicateBomRows(rows) {
  const selected = new Map();
  for (const row of rows) {
    if (!row.materialCode || !row.orderNo || !['direct', 'order-bom'].includes(row.sourceType)) {
      selected.set(row, row);
      continue;
    }
    const key = JSON.stringify([row.orderNo, row.model, row.color, row.materialCode, row.materialColor, row.unit].map(normalizeJoinKey));
    const previous = selected.get(key);
    if (!previous || row.basisQty < previous.basisQty) selected.set(key, row);
  }
  return [...selected.values()];
}

export function summarizeTheoreticalRequirements(rows) {
  const grouped = new Map();
  for (const row of rows || []) {
    const key = [row.materialCode, row.materialName, row.unit, row.component].map(normalizeJoinKey).join('|');
    if (!grouped.has(key)) grouped.set(key, {
      materialCode: row.materialCode,
      materialName: row.materialName,
      unit: row.unit,
      component: row.component,
      quantity: 0,
      orders: new Set(),
      details: [],
    });
    const item = grouped.get(key);
    item.quantity += Number(row.quantity) || 0;
    item.orders.add(row.orderNo);
    item.details.push(row);
  }
  return [...grouped.values()]
    .map((item) => ({ ...item, orderCount: item.orders.size, orders: undefined }))
    .sort((a, b) => String(a.materialCode).localeCompare(String(b.materialCode), 'vi') || String(a.component).localeCompare(String(b.component), 'vi'));
}

export function mergeWipProgress(orders, incomingRows) {
  const byOrderAndPlant = new Map((incomingRows || []).map((row) => [orderKey(row) + '|' + row.plant, row]));
  const matched = new Set();
  const updated = (orders || []).map((order) => {
    let changed = false;
    const progress = { ...(order.progress || {}) };
    for (const plant of PLANTS) {
      const key = orderKey(order) + '|' + plant.id;
      const row = byOrderAndPlant.get(key);
      if (!row) continue;
      progress[plant.id] = Number(row.wipQty) || 0;
      matched.add(key);
      changed = true;
    }
    return changed ? { ...order, progress } : order;
  });
  return { orders: updated, matched: matched.size, unmatched: [...byOrderAndPlant.keys()].filter((key) => !matched.has(key)).length };
}

export function getPlantName(id) {
  return PLANTS.find((plant) => plant.id === id)?.name || id;
}

export function getMaterialNeed(data, material, plantId) {
  const materialsBOM = (data.bom || []).filter((line) => (
    Number(line.catalogNo) === Number(material.catalogNo)
    && (!line.plant || line.plant === plantId)
  ));
  // The same material can appear on several BOM rows (one per operation). The
  // rate belongs to the product, so the largest row is used and never summed.
  const variantsByProduct = new Map();
  for (const line of materialsBOM) {
    const rate = Number(line.rate || 0);
    if (!variantsByProduct.has(line.productKey)) variantsByProduct.set(line.productKey, new Map());
    const variants = variantsByProduct.get(line.productKey);
    const variant = JSON.stringify([line.materialColor, line.unit || material.unit].map(normalizeJoinKey));
    variants.set(variant, Math.max(variants.get(variant) ?? 0, rate));
  }
  const rateByProduct = new Map([...variantsByProduct].map(([product, variants]) =>
    [product, [...variants.values()].reduce((sum, rate) => sum + rate, 0)]));
  let planned = 0;
  let wip = 0;
  for (const order of data.orders || []) {
    const rate = rateByProduct.get(productKey(order.model, order.color));
    if (rate === undefined) continue;
    if (!order.plant || order.plant === plantId) {
      planned += rate * Number(order.plannedQty || 0);
    }
    wip += rate * Number(order.progress?.[plantId] || 0);
  }
  return { planned, wip };
}

export function getInventoryRows(data, plantId) {
  return (data.materials || [])
    .filter((material) => (material.plants || []).includes(plantId))
    .map((material) => {
      const stock = data.inventory?.[inventoryKey(plantId, material.catalogNo)] || {};
      const need = getMaterialNeed(data, material, plantId);
      const received = Number(stock.received || 0);
      const actual = stock.actual === '' || stock.actual === null || stock.actual === undefined ? null : Number(stock.actual || 0);
      const theoretical = received - need.wip;
      const variance = actual === null ? null : actual - theoretical;
      const hasActivity = received !== 0 || need.planned !== 0 || need.wip !== 0 || actual !== null;
      const status = !hasActivity ? 'Chưa phát sinh' : actual === null ? 'Chưa kiểm kê' : varianceStatus(variance);
      return { ...material, plant: plantId, received, actual, plannedNeed: need.planned, wipNeed: need.wip, theoretical, variance, status };
    });
}

export function getPlantSummary(data, plantId) {
  const rows = getInventoryRows(data, plantId);
  return rows.reduce((summary, row) => {
    summary.count += 1;
    if (row.status !== 'Chưa phát sinh') summary.active += 1;
    if (row.status === 'Đủ') summary.enough += 1;
    if (row.status === 'Dư') summary.surplus += 1;
    if (row.status === 'Thiếu') summary.shortage += 1;
    summary.received += row.received;
    summary.wip += row.wipNeed;
    summary.need += Math.max(0, row.plannedNeed - row.wipNeed);
    summary.actual += row.actual || 0;
    summary.variance += row.variance || 0;
    return summary;
  }, { plant: plantId, count: 0, active: 0, enough: 0, surplus: 0, shortage: 0, received: 0, wip: 0, need: 0, actual: 0, variance: 0 });
}

export function statusTone(status) {
  return ({
    Đủ: 'success',
    Dư: 'warning',
    Thiếu: 'danger',
    'Chưa phát sinh': 'muted',
    'Chưa kiểm kê': 'info',
    'Đang sản xuất': 'info',
    'Chờ sản xuất': 'muted',
  })[status] || 'muted';
}
