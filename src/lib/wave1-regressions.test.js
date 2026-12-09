import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateInventorySnapshot, classifyWarehouseIssues, mergeRowsByMaterialName } from './inventory-snapshot.js';
import { formatVariance, getInventoryRows, getTheoreticalRequirements, inventoryKey } from './model.js';

const MATERIAL = { catalogNo: 'M001', materialCode: 'M001', name: 'Vải chính', unit: 'm', plants: ['LAF'] };
const bomLine = (operation) => ({ model: 'A', color: '1', catalogNo: 'M001', materialCode: 'M001', plant: 'LAF', operation, rate: 1 });
// File 1 fixture: 100 đôi, Chặt 20, Gò 40, Nhập kho 40 (May left empty), định mức 1 m/đôi.
const ORDER = {
  orderNo: 'DH1',
  purchaseOrder: 'PO1',
  model: 'A',
  color: '1',
  plannedQty: 100,
  productionQty: 100,
  stageQuantities: { LAF_CUT: 20, LVF_SEW: '', LVF_GO: 40, RECEIVED: 40 },
};
const dataWith = (bom) => ({ productionOrders: [ORDER], bom, materials: [MATERIAL] });
const totalQty = (rows) => rows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);

test('a BOM row on Chặt only gives 80 m, not the inferred 60 m', () => {
  const data = dataWith([bomLine('Chặt')]);
  const now = getTheoreticalRequirements(data, 'LAF');
  assert.equal(totalQty(now.rows), 80);
  const snapshot = calculateInventorySnapshot(data, 'LAF', { mode: 'planned' });
  assert.equal(totalQty(snapshot.rows), 80);
});

test('the same material on Chặt and on an empty May row still gives 80 m (no 180 m)', () => {
  const data = dataWith([bomLine('Chặt'), bomLine('May')]);
  const now = getTheoreticalRequirements(data, 'LAF');
  assert.equal(totalQty(now.rows), 80);
  const snapshot = calculateInventorySnapshot(data, 'LAF', { mode: 'planned' });
  assert.equal(totalQty(snapshot.rows), 80);
});

test('two recorded stages for one material are not added up: the deepest basis wins', () => {
  const data = dataWith([bomLine('Chặt'), bomLine('May')]);
  data.productionOrders = [{ ...ORDER, stageQuantities: { LAF_CUT: 20, LVF_SEW: 40, LVF_GO: 40, RECEIVED: 40 } }];
  const rows = getTheoreticalRequirements(data, 'LAF').rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].basisQty, 60);
  assert.equal(rows[0].quantity, 60);
});

test('a confirmed WIP remainder is counted once even with two BOM rows for the material', () => {
  const data = dataWith([bomLine('Chặt'), bomLine('May')]);
  data.confirmedWip = { active: true, rows: { 'LAF|DH1': 50 } };
  const snapshot = calculateInventorySnapshot(data, 'LAF', { mode: 'planned' });
  assert.equal(snapshot.rows.length, 1);
  assert.equal(snapshot.rows[0].basisQty, 50);
  assert.equal(totalQty(snapshot.rows), 50);
});

test('a merged row is "Chưa đếm đủ" until every code of the group has been counted', () => {
  const merged = mergeRowsByMaterialName([
    { materialCode: '003362', materialName: 'CAO SU3L', unit: 'KÍ', orderCount: 1, quantity: 10, actual: 10, variance: 0, comparison: 'Đã đối chiếu', details: [{ orderNo: 'DH01' }] },
    { materialCode: '009218', materialName: 'Cao su [3L] ADIDAS', unit: 'KÍ', orderCount: 1, quantity: 5, actual: null, variance: null, comparison: 'Chưa đếm', details: [{ orderNo: 'DH02' }] },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].materialCode, '003362 / 009218');
  assert.equal(merged[0].actual, null);
  assert.equal(merged[0].variance, null);
  assert.equal(merged[0].comparison, 'Chưa đếm đủ');
  assert.deepEqual(merged[0].countedCodes, ['003362']);
  assert.deepEqual(merged[0].uncountedCodes, ['009218']);
});

test('a fully counted merged row still adds up and compares', () => {
  const merged = mergeRowsByMaterialName([
    { materialCode: '003362', materialName: 'CAO SU3L', unit: 'KÍ', orderCount: 1, quantity: 10, actual: 12, variance: 2, comparison: 'Đã đối chiếu', details: [{ orderNo: 'DH01' }] },
    { materialCode: '009218', materialName: 'Cao su [3L] ADIDAS', unit: 'KÍ', orderCount: 1, quantity: 5, actual: 4, variance: -1, comparison: 'Đã đối chiếu', details: [{ orderNo: 'DH02' }] },
  ]);
  assert.equal(merged[0].actual, 16);
  assert.equal(merged[0].variance, 1);
  assert.equal(merged[0].comparison, 'Đã đối chiếu');
});

test('a PO still open in progress is never classified DONE, even without BOM lines', () => {
  const productionOrders = [
    { orderNo: 'DH1', purchaseOrder: 'PO-OPEN', plannedQty: 100, productionQty: 100, stageQuantities: { LAF_CUT: 20 } },
    { orderNo: 'DH2', purchaseOrder: 'PO-DONE', plannedQty: 100, productionQty: 100, stageQuantities: { LAF_CUT: 100 } },
  ];
  const materialIssues = [
    { warehouseId: 'LAF', po: 'PO-OPEN', stage: 'CHẶT', materialCode: 'M001', materialName: 'Vải chính', unit: 'm', issuedQty: 10 },
    { warehouseId: 'LAF', po: 'PO-DONE', stage: 'CHẶT', materialCode: 'M001', materialName: 'Vải chính', unit: 'm', issuedQty: 20 },
    { warehouseId: 'LAF', po: 'PO-NOWHERE', stage: 'CHẶT', materialCode: 'M001', materialName: 'Vải chính', unit: 'm', issuedQty: 30 },
    { warehouseId: 'LAF', po: '', stage: 'CHẶT', materialCode: 'M001', materialName: 'Vải chính', unit: 'm', issuedQty: 5 },
  ];
  const classified = classifyWarehouseIssues(materialIssues, { rows: [] }, 'LAF', { productionOrders });
  const byPo = Object.fromEntries(classified.map((row) => [row.po, row.category]));
  assert.equal(byPo['PO-OPEN'], 'UNKNOWN');
  assert.equal(byPo['PO-DONE'], 'DONE');
  assert.equal(byPo['PO-NOWHERE'], 'NOT_IN_PROGRESS');
  assert.equal(byPo[''], 'NO_PO');
});

test('a PO with open progress and theoretical rows is WIP', () => {
  const productionOrders = [{ orderNo: 'DH1', purchaseOrder: 'PO-OPEN', plannedQty: 100, productionQty: 100, stageQuantities: { LAF_CUT: 20 } }];
  const result = { rows: [{ purchaseOrder: 'PO-OPEN', basisQty: 80, quantity: 80 }] };
  const classified = classifyWarehouseIssues(
    [{ warehouseId: 'LAF', po: 'PO-OPEN', stage: 'CHẶT', materialCode: 'M001', unit: 'm', issuedQty: 10 }],
    result,
    'LAF',
    { productionOrders },
  );
  assert.equal(classified[0].category, 'WIP');
});

test('variance under 1e-4 reads Đủ, 0,004 reads Dư, and the cell keeps three decimals', () => {
  const rowsFor = (actual) => getInventoryRows({
    materials: [{ catalogNo: 'M009', materialCode: 'M009', name: 'Chỉ may', unit: 'kg', plants: ['LAF'] }],
    inventory: { [inventoryKey('LAF', 'M009')]: { received: 100, actual } },
    orders: [],
    bom: [],
  }, 'LAF');
  assert.equal(rowsFor(100.00005)[0].status, 'Đủ');
  assert.equal(rowsFor(100.004)[0].status, 'Dư');
  assert.equal(rowsFor(99.996)[0].status, 'Thiếu');
  assert.equal(formatVariance(0.004), '0,004');
  assert.equal(formatVariance(0.00005), '0,000');
});

for (const [description, overrides, expected] of [
  ['direct material colours', {materialColor:'A0QM'}, 2],
  ['direct material units', {unit:'kg'}, 2],
  ['identical direct variant', {}, 1],
]) {
  test(description, () => {
    const line = {...bomLine('Chặt'), materialColor:'AETF', unit:'m'};
    const data = dataWith([line, {...line, ...overrides}]);
    for (const rows of [getTheoreticalRequirements(data,'LAF').rows, calculateInventorySnapshot(data,'LAF',{mode:'planned'}).rows]) {
      assert.equal(rows.length, expected);
      assert.equal(totalQty(rows), 80 * expected);
    }
  });
}

for (const [description, second, expected] of [
  ['order BOM preserves material colour', {materialColor:'A0QM'}, 160],
  ['order BOM preserves unit', {unit:'kg'}, 160],
  ['order BOM removes completed duplicate', {operation:'May'}, 0],
]) {
  test(description, () => {
    const line = {warehouseId:'LAF',productionOrder:'DH1',model:'A',color:'1',materialCode:'M001',materialColor:'AETF',unit:'m',operation:'Chặt',sourceOrderQty:100,sourceQuantity:100};
    const order = {...ORDER,stageQuantities:{LAF_CUT:20,LVF_SEW:100}};
    const rows = getTheoreticalRequirements({productionOrders:[order],chemicalNorms:[line,{...line,...second}]},'LAF').rows;
    assert.equal(totalQty(rows), expected);
  });
}

for (const [description, sew, go, secondColour, expected] of [
  ['combined factory stages select deepest', 20, 40, 'AETF', 60],
  ['combined factory completed stage wins', 100, 40, 'AETF', 0],
  ['combined factory colours stay separate', 20, 40, 'A0QM', 140],
]) {
  test(description, () => {
    const line = {...bomLine('May'),plant:'LVF',unit:'m',materialColor:'AETF'};
    const data = dataWith([line,{...line,operation:'Gò',materialColor:secondColour}]);
    data.productionOrders = [{...ORDER,stageQuantities:{LVF_SEW:sew,LVF_GO:go}}];
    const result = calculateInventorySnapshot(data,'LVF',{mode:'planned',lvfStage:'both'});
    assert.equal(totalQty(result.rows),expected);
    assert.equal(result.summary.length, expected === 140 ? 2 : expected === 0 ? 0 : 1);
  });
}

for (const [description, stages, selection, category] of [
  ['missing progress cannot prove completion', {}, 'both', 'UNKNOWN'],
  ['missing second stage cannot prove completion', {LVF_SEW:100}, 'both', 'UNKNOWN'],
  ['one open stage keeps combined PO unresolved', {LVF_SEW:100,LVF_GO:20}, 'both', 'UNKNOWN'],
  ['two complete stages prove completion', {LVF_SEW:100,LVF_GO:100}, 'both', 'DONE'],
  ['overreported stage requires review', {LVF_GO:110}, 'go', 'UNKNOWN'],
  ['explicit zero is unfinished', {LVF_GO:0}, 'go', 'UNKNOWN'],
  ['blank release uses planned base', {LVF_GO:100}, 'go', 'DONE'],
]) {
  test(description, () => {
    const order = {...ORDER,productionQty:'',stageQuantities:stages};
    const issues = [{warehouseId:'LVF',po:'PO1',issuedQty:1}];
    const [row] = classifyWarehouseIssues(issues,{rows:[]},'LVF',{lvfStage:selection,productionOrders:[order]});
    assert.equal(row.category,category);
  });
}
