import { migrateLegacyRecords } from './cloud.js';

/**
 * Wrapper nghiêm ngặt cho di trú cutover `workspace_records` -> 11 bảng `kk_*`.
 * Học từ Devin PR #3 (`expectedTotalCount`, tùy chọn `requirePristine`, kiểm chứng
 * sâu `samePayload` sau insert, đọc lại nguồn legacy không đổi) nhưng giữ nền
 * Anti P0-7/P0-8 (insert-only, không ghi đè dữ liệu mới, không xóa legacy).
 */
export async function migrateLegacy(client, workspaceId, opts = {}) {
  if (!client || typeof client.from !== 'function') {
    throw new Error('Thiếu Supabase client hợp lệ để di trú.');
  }
  const ws = String(workspaceId ?? '').trim();
  if (!ws) {
    throw new Error('Thiếu workspaceId khi di trú.');
  }

  const expectedTotalCount = opts.expectedTotalCount;
  if (!Number.isInteger(expectedTotalCount) || expectedTotalCount < 0) {
    throw new Error('expectedTotalCount bắt buộc là số nguyên >= 0 đã kiểm đếm độc lập trước cutover.');
  }

  const summary = await migrateLegacyRecords(client, ws, {
    ...opts,
    expectedTotalCount,
    requirePristine: Boolean(opts.requirePristine),
  });

  const failedTypes = Object.entries(summary.entities || {})
    .filter(([, st]) => st.done === false)
    .map(([type, st]) => `${type} (writeFailed=${st.writeFailed}, missing=${st.missing}, payloadMismatch=${st.payloadMismatch}, sourceChanged=${Boolean(st.sourceChanged)})`);

  if (summary.errors.length > 0 || failedTypes.length > 0) {
    const details = [
      ...summary.errors.map((e) => `[${e.type}:${e.phase}] ${e.error}`),
      ...failedTypes.map((x) => `[not_done] ${x}`),
    ].join('; ');
    const err = new Error(`Di trú chưa đạt xác minh: ${details}`);
    err.summary = summary;
    throw err;
  }

  const totalInserted = Object.values(summary.entities || {}).reduce((acc, st) => acc + (st.inserted || 0), 0);
  const totalSkippedExisting = Object.values(summary.entities || {}).reduce((acc, st) => acc + (st.skippedExisting || 0), 0);
  const status = totalInserted === 0 && totalSkippedExisting > 0 ? 'already-matched' : 'migrated';

  return {
    status,
    workspaceId: ws,
    totalSource: summary.totalSource,
    totalExpected: summary.totalExpected,
    totalInserted,
    totalSkippedExisting,
    entities: summary.entities,
    summary,
  };
}
