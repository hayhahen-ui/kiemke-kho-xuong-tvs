import {
  ConflictError,
  RlsError,
  assignRowUidsByVariant,
  friendlyErrorMessage,
  mapSupabaseError,
} from './cloud.js';
import { normalizeJoinKey } from './model.js';

export const SNAPSHOT_DISCLAIMER =
  'Tồn lý thuyết theo định mức × đơn dở dang — không chứng minh tồn sổ hay vật tư đã lĩnh thực tế';

export const SNAPSHOT_STATUS = Object.freeze({
  OPEN: 'open',
  LOCKED: 'locked',
});

export const VALID_BASE_QTY_SOURCES = Object.freeze(['don', 'phat_lenh', 'da_linh', 'wip', 'mix']);

const PAGE_SIZE = 1000;
const CHUNK_SIZE = 500;

export async function listSnapshots(client, workspaceId) {
  const { data, error } = await client
    .from('kk_snapshots')
    .select('*')
    .eq('workspace_id', workspaceId)
    .order('cutoff_at', { ascending: false });
  if (error) throw mapSupabaseError('kk_snapshots', 'select', error);
  return data || [];
}

export async function createSnapshot(client, payload) {
  const {
    workspaceId,
    periodCode,
    cutoffAt,
    warehouseIds,
    baseQtySource,
    baseQtyDetail = {},
    sourceFiles = [],
    importBatch = null,
  } = payload || {};

  if (!workspaceId || !periodCode || !cutoffAt) {
    throw new Error('Thiếu thông tin bắt buộc khi tạo kỳ kiểm kê (workspaceId, periodCode, cutoffAt).');
  }
  if (!Array.isArray(warehouseIds) || warehouseIds.length === 0) {
    throw new Error('Kỳ kiểm kê phải chọn ít nhất 1 kho.');
  }
  if (!VALID_BASE_QTY_SOURCES.includes(baseQtySource)) {
    throw new Error(`Cơ sở tính SL không hợp lệ: ${baseQtySource}`);
  }

  const row = {
    workspace_id: workspaceId,
    period_code: String(periodCode).trim(),
    cutoff_at: cutoffAt,
    warehouse_ids: [...new Set(warehouseIds.map((w) => String(w).trim()).filter(Boolean))],
    base_qty_source: baseQtySource,
    base_qty_detail: baseQtyDetail,
    source_files: sourceFiles,
    import_batch: importBatch,
    status: SNAPSHOT_STATUS.OPEN,
  };

  if (row.warehouse_ids.length === 0) {
    throw new Error('Kỳ kiểm kê phải chọn ít nhất 1 kho hợp lệ.');
  }

  const { data, error } = await client
    .from('kk_snapshots')
    .insert(row)
    .select('*')
    .maybeSingle();

  if (error) {
    const code = String(error.code || '');
    if (code === '23505') {
      throw new ConflictError('kk_snapshots', `${workspaceId}|${row.period_code}`, null, null);
    }
    throw mapSupabaseError('kk_snapshots', 'insert', error);
  }
  return { snapshot: data, disclaimer: SNAPSHOT_DISCLAIMER };
}

export async function saveSnapshotCounts(client, workspaceId, snapshotId, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { count: 0 };
  const prepared = assignRowUidsByVariant('workshop_count', rows, workspaceId).map((rec) => {
    const q = rec.quantity !== undefined ? rec.quantity : rec.qty;
    const bq = rec.baseQty !== undefined ? rec.baseQty : rec.base_qty;
    return {
      workspace_id: workspaceId,
      snapshot_id: snapshotId,
      warehouse_id: String(rec.warehouseId ?? rec.warehouse_id ?? ''),
      material_code: String(rec.materialCode ?? rec.material_code ?? ''),
      unit: String(rec.unit ?? ''),
      normalized_color: normalizeJoinKey(rec.materialColor ?? rec.normalizedColor ?? rec.normalized_color ?? rec.color ?? ''),
      row_uid: rec.row_uid,
      qty: q === undefined || q === null || q === '' ? null : Number(q),
      base_qty: bq === undefined || bq === null || bq === '' ? null : Number(bq),
      payload: rec,
      version: 1,
    };
  });

  let inserted = 0;
  for (let i = 0; i < prepared.length; i += CHUNK_SIZE) {
    const chunk = prepared.slice(i, i + CHUNK_SIZE);
    const { data, error } = await client
      .from('kk_snapshot_counts')
      .insert(chunk)
      .select('id,version');
    if (error) {
      if (String(error.code || '') === '23505') {
        throw new ConflictError('kk_snapshot_counts', `${snapshotId}`, null, null);
      }
      throw mapSupabaseError('kk_snapshot_counts', 'insert', error);
    }
    inserted += (data || chunk).length;
  }
  return { count: inserted };
}

async function setSnapshotStatus(client, snapshotId, targetStatus, expectedVersion, reason) {
  const trimmedReason = String(reason ?? '').trim();
  if (!trimmedReason) {
    throw new Error('Cần ghi lý do khi khóa hoặc mở khóa kỳ kiểm kê.');
  }
  if (typeof client.rpc === 'function') {
    const { data, error } = await client.rpc('kk_set_snapshot_status', {
      p_snapshot_id: snapshotId,
      p_target_status: targetStatus,
      p_expected_version: expectedVersion,
      p_reason: trimmedReason,
    });
    if (error) {
      const mapped = mapSupabaseError('kk_snapshots', 'update', error);
      if (mapped instanceof ConflictError) throw new ConflictError('kk_snapshots', snapshotId, expectedVersion, null);
      throw mapped;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new ConflictError('kk_snapshots', snapshotId, expectedVersion, null);
    if (row.status !== targetStatus) {
      throw new Error(`kk_snapshots ${targetStatus}: status không đổi (${row.status})`);
    }
    return { snapshot: row, disclaimer: SNAPSHOT_DISCLAIMER };
  }

  const { data, error } = await client
    .from('kk_snapshots')
    .update({ status: targetStatus, version: expectedVersion })
    .eq('id', snapshotId)
    .eq('version', expectedVersion)
    .select('id,status,version,locked_by,locked_at,unlocked_by,unlocked_at,period_code')
    .maybeSingle();

  if (error) {
    const mapped = mapSupabaseError('kk_snapshots', 'update', error);
    if (mapped instanceof ConflictError) throw new ConflictError('kk_snapshots', snapshotId, expectedVersion, null);
    throw mapped;
  }
  if (!data) throw new ConflictError('kk_snapshots', snapshotId, expectedVersion, null);
  if (data.status !== targetStatus) {
    throw new Error(`kk_snapshots ${targetStatus}: status không đổi (${data.status})`);
  }
  return { snapshot: data, disclaimer: SNAPSHOT_DISCLAIMER };
}

export async function lockSnapshot(client, snapshotId, expectedVersion, reason = 'Chốt và khóa kỳ kiểm kê') {
  return setSnapshotStatus(client, snapshotId, SNAPSHOT_STATUS.LOCKED, expectedVersion, reason);
}

export async function unlockSnapshot(client, snapshotId, expectedVersion, reason = 'Mở khóa kỳ để điều chỉnh có kiểm soát') {
  return setSnapshotStatus(client, snapshotId, SNAPSHOT_STATUS.OPEN, expectedVersion, reason);
}

export async function exportSnapshotMeta(client, snapshotId) {
  const { data: snap, error: e1 } = await client
    .from('kk_snapshots')
    .select('*')
    .eq('id', snapshotId)
    .maybeSingle();
  if (e1) throw mapSupabaseError('kk_snapshots', 'select', e1);
  // L23 (đã sửa): nêu rõ khả năng không có quyền đọc
  if (!snap) throw new Error(`Snapshot ${snapshotId} không tồn tại hoặc không có quyền đọc.`);

  const counts = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await client
      .from('kk_snapshot_counts')
      .select('*')
      .eq('snapshot_id', snapshotId)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw mapSupabaseError('kk_snapshot_counts', 'select', error);
    if (!data || data.length === 0) break;
    counts.push(...data);
    if (data.length < PAGE_SIZE) break;
  }

  return {
    exportedAt: new Date().toISOString(),
    disclaimer: SNAPSHOT_DISCLAIMER,
    snapshot: {
      id: snap.id,
      workspaceId: snap.workspace_id,
      periodCode: snap.period_code,
      cutoffAt: snap.cutoff_at,
      warehouseIds: snap.warehouse_ids,
      baseQtySource: snap.base_qty_source,
      baseQtyDetail: snap.base_qty_detail,
      sourceFiles: snap.source_files,
      importBatch: snap.import_batch,
      status: snap.status,
      createdBy: snap.created_by,
      createdAt: snap.created_at,
      lockedBy: snap.locked_by,
      lockedAt: snap.locked_at,
      unlockedBy: snap.unlocked_by,
      unlockedAt: snap.unlocked_at,
      version: Number(snap.version),
    },
    countsCount: counts.length,
    counts: counts.map((c) => ({
      id: c.id,
      warehouseId: c.warehouse_id,
      materialCode: c.material_code,
      unit: c.unit,
      normalizedColor: c.normalized_color,
      rowUid: c.row_uid,
      qty: c.qty,
      baseQty: c.base_qty,
      version: Number(c.version),
    })),
  };
}

export function latestSnapshotForWarehouse(snapshots, warehouseId) {
  if (!Array.isArray(snapshots) || !snapshots.length || !warehouseId) return null;
  const matching = snapshots.filter((s) => Array.isArray(s.warehouse_ids) && s.warehouse_ids.includes(warehouseId));
  if (!matching.length) return null;
  matching.sort((a, b) => {
    const tDiff = String(b.cutoff_at || '').localeCompare(String(a.cutoff_at || ''));
    if (tDiff !== 0) return tDiff;
    const cDiff = String(b.created_at || '').localeCompare(String(a.created_at || ''));
    if (cDiff !== 0) return cDiff;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
  return matching[0];
}

export function isCountEditable(snapshot) {
  if (!snapshot) return true;
  return snapshot.status === SNAPSHOT_STATUS.OPEN;
}

export function lockedMessage(snapshot) {
  if (snapshot?.status !== SNAPSHOT_STATUS.LOCKED) return '';
  const when = snapshot.locked_at ? new Date(snapshot.locked_at).toLocaleString('vi-VN') : '';
  const period = snapshot.period_code || snapshot.periodCode || '';
  return `Kỳ ${period} đã khóa${when ? ' lúc ' + when : ''}. Không thể sửa số đếm. Chỉ he_thong được mở khóa.`;
}

export function uiError(err) {
  if (err instanceof RlsError && err.table === 'kk_snapshot_counts') {
    return 'Kỳ kiểm kê đã khóa hoặc tài khoản không có quyền ghi số đếm.';
  }
  return friendlyErrorMessage(err);
}
