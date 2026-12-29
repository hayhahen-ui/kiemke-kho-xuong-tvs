import { applyAndVerify, indexItems, loadWorkspaceRecords, pages, samePayload, TYPES } from './cloud.js';

async function readLegacy(client, workspaceId, expectedCount) {
  const rows = await pages(() => client.from('workspace_records')
    .select('entity_type, entity_key, payload, version', { count: 'exact' })
    .eq('workspace_id', workspaceId).order('entity_type').order('entity_key'));
  if (rows.length !== expectedCount || !rows.length || rows.some(r => !TYPES.includes(r.entity_type))) {
    throw new Error('Nguồn legacy rỗng, sai số dòng hoặc có loại chưa hỗ trợ.');
  }
  return rows;
}

// Use the operator's own authenticated session. Only a pristine destination
// can receive data. For a retry the complete destination must already match.
export async function migrateLegacy(client, workspaceId, period, expectedCount) {
  const before = await loadWorkspaceRecords(client, workspaceId);
  const head = before.cloud;
  if (head.role !== 'he_thong' || head.locked || head.period !== period) {
    throw new Error('Cần he_thong và đúng kỳ đang mở.');
  }
  const source = await readLegacy(client, workspaceId, expectedCount);
  const changes = {};
  for (const type of TYPES) {
    const items = source.filter(r => r.entity_type === type).map(r => r.payload);
    if (!items.length) continue;
    const indexed = indexItems(type, items);
    changes[type] = Array.from(indexed, ([row_uid, payload]) => ({ row_uid, payload, version: 0 }));
  }
  const pristine = head.revision === 0 && TYPES.every(type => !head.tables[type].size);
  const result = pristine ? await applyAndVerify(client, head, 'migrate', changes) : before;
  const counts = {};
  for (const type of TYPES) {
    const table = result.cloud.tables[type];
    const expected = changes[type] || [];
    if (table.size !== expected.length || expected.some(row => {
      const saved = table.get(row.row_uid);
      return !saved?.active || !samePayload(saved.payload, row.payload);
    })) throw new Error('Đích khác nguồn, dừng đối soát: ' + type);
    counts[type] = { source: expected.length, destination: table.size };
  }
  if (!samePayload(source, await readLegacy(client, workspaceId, expectedCount))) {
    throw new Error('Nguồn legacy thay đổi trong lúc chuyển. Cần kiểm tra lại.');
  }
  return { status: pristine ? 'verified' : 'already-matched', counts };
}
