import {
  TABLE_BY_TYPE,
  TYPES,
  assignRowUidsByVariant,
  fetchExistingRows,
  firstPayloadDiffKeys,
  jsonRoundTrip,
  recordToRow,
  samePayload,
} from './cloud.js';
import { unpackRealDataBundle } from './real-data.js';

const DEFAULT_PAGE_SIZE = 1000;
const DEFAULT_CHUNK_SIZE = 500;

export function bundleItemsByType(unpacked) {
  return {
    material: unpacked.materials || [],
    bom: unpacked.bom || [],
    order: unpacked.orders || [],
    inventory: Array.isArray(unpacked.inventory)
      ? unpacked.inventory
      : Object.values(unpacked.inventory || {}),
    norm: unpacked.norms || [],
    production_order: unpacked.productionOrders || [],
    product_mapping: unpacked.productMappings || [],
    chemical_norm: unpacked.chemicalNorms || [],
    import_meta: Array.isArray(unpacked.importMeta)
      ? unpacked.importMeta
      : Object.values(unpacked.importMeta || {}),
    workshop_count: Array.isArray(unpacked.workshopCounts)
      ? unpacked.workshopCounts
      : (unpacked.workshopCounts?.rows || []),
    material_issue: unpacked.materialIssues || [],
  };
}

/**
 * Kiểm đếm kế hoạch seed từ raw JSON bundle (không ghi vào DB).
 */
export function inspectBundlePlan(rawBundle, workspaceId = 'tvs-default') {
  const unpacked = unpackRealDataBundle(rawBundle);
  const byType = bundleItemsByType(unpacked);
  const entities = {};
  const errors = [];
  let totalSource = 0;
  let totalUnique = 0;

  for (const type of TYPES) {
    const table = TABLE_BY_TYPE[type];
    const items = byType[type] || [];
    totalSource += items.length;
    const prepared = assignRowUidsByVariant(type, items, workspaceId);
    const seen = new Set();
    let mapErrors = 0;
    for (let i = 0; i < prepared.length; i += 1) {
      try {
        const row = recordToRow(table, workspaceId, prepared[i], { includeVersion: true, version: 1 });
        seen.add(row.entity_key);
      } catch (e) {
        mapErrors += 1;
        if (errors.length < 20) {
          errors.push({ type, table, phase: 'map', code: 'MAP_ERROR', error: e.message || String(e), sampleKeys: [String(i)] });
        }
      }
    }
    totalUnique += seen.size;
    entities[type] = {
      table,
      source: items.length,
      uniqueSource: seen.size,
      duplicates: items.length - seen.size,
      mapErrors,
    };
  }

  return {
    workspaceId,
    generatedAt: unpacked.bundleGeneratedAt || '',
    sourceDir: unpacked.bundleSourceDir || '',
    entities,
    errors,
    totalSource,
    totalUnique,
  };
}

/**
 * Seed insert-only từ gói `real-data-bundle.json` vào 11 bảng `kk_*`.
 * - TUYỆT ĐỐI KHÔNG ghi đè dữ liệu đã tồn tại trên cloud (`entity_key` đã có sẽ bỏ qua).
 * - TUYỆT ĐỐI KHÔNG xóa bất kỳ dòng/bảng nào.
 * - Đối soát đếm + đọc lại kiểm chứng khóa (và payload khi `verifyPayload !== false`).
 * - Ghi kết quả vào `kk_migration_log`.
 */
export async function seedFromBundle(client, workspaceId, rawBundle, opts = {}) {
  if (!client || typeof client.from !== 'function') {
    throw new Error('Thiếu Supabase client hợp lệ để seed bundle.');
  }
  const targetWorkspaceId = String(workspaceId ?? '').trim();
  if (!targetWorkspaceId) {
    throw new Error('Thiếu workspaceId đích khi seed bundle.');
  }

  const pageSize = opts.pageSize ?? DEFAULT_PAGE_SIZE;
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const verifyPayload = opts.verifyPayload !== false;
  const requirePristine = Boolean(opts.requirePristine);
  const typesToRun = Array.isArray(opts.types) && opts.types.length ? opts.types : TYPES;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const sourceFile = opts.sourceFile || 'real-data-bundle.json';

  const unpacked = unpackRealDataBundle(rawBundle);
  const byType = bundleItemsByType(unpacked);

  const report = {
    status: 'seeded',
    source: 'bundle',
    sourceFile,
    sourceWorkspaceId: `bundle:${sourceFile}`,
    targetWorkspaceId,
    generatedAt: unpacked.bundleGeneratedAt || '',
    entities: {},
    errors: [],
    totalSource: 0,
    totalUnique: 0,
    totalInserted: 0,
    totalSkippedExisting: 0,
    totalTarget: 0,
  };

  for (const type of typesToRun) {
    const table = TABLE_BY_TYPE[type];
    const items = byType[type] || [];
    report.totalSource += items.length;

    // 1. Gán row_uid ổn định theo biến thể (workshop_count, material_issue)
    const prepared = assignRowUidsByVariant(type, items, targetWorkspaceId);

    // 2. Đọc khóa hiện có trên kk_* (insert-only: không ghi đè dòng đã có)
    const { byKey: existingByKey, error: targetReadErr } = await fetchExistingRows(client, table, targetWorkspaceId, pageSize);
    if (targetReadErr) {
      report.errors.push({
        type,
        table,
        phase: 'read_target',
        code: targetReadErr.code || '',
        error: targetReadErr.message || String(targetReadErr),
      });
      report.entities[type] = {
        table,
        source: items.length,
        uniqueSource: 0,
        inserted: 0,
        skippedExisting: 0,
        missing: 0,
        payloadMismatch: 0,
        target: 0,
        writeFailed: true,
        done: false,
      };
      continue;
    }

    if (requirePristine && existingByKey.size > 0) {
      report.errors.push({
        type,
        table,
        phase: 'require_pristine',
        code: 'TARGET_NOT_EMPTY',
        error: `Bảng đích ${table} đã có ${existingByKey.size} dòng (requirePristine=true).`,
      });
      report.entities[type] = {
        table,
        source: items.length,
        uniqueSource: 0,
        inserted: 0,
        skippedExisting: existingByKey.size,
        missing: 0,
        payloadMismatch: 0,
        target: existingByKey.size,
        writeFailed: true,
        done: false,
      };
      continue;
    }

    // 3. Map sang row kk_*, khử trùng theo entity_key và lọc chỉ dòng chưa có
    const uniqueByKey = new Map();
    const toInsertRows = [];
    const insertedKeySet = new Set();
    let skippedExisting = 0;
    let mapFailed = false;

    for (let i = 0; i < prepared.length; i += 1) {
      let row;
      try {
        row = recordToRow(table, targetWorkspaceId, prepared[i], { includeVersion: true, version: 1 });
      } catch (e) {
        mapFailed = true;
        report.errors.push({
          type,
          table,
          phase: 'map',
          code: 'MAP_ERROR',
          error: e.message || String(e),
          sampleKeys: [String(i)],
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

    report.totalUnique += uniqueByKey.size;

    // 4. INSERT-only theo chunk (fallback từng dòng khi đụng 23505)
    let writeFailed = mapFailed;
    let inserted = 0;
    if (!writeFailed && toInsertRows.length > 0) {
      for (let i = 0; i < toInsertRows.length; i += chunkSize) {
        const chunk = toInsertRows.slice(i, i + chunkSize);
        const { data, error } = await client.from(table).insert(chunk).select('id,version,entity_key');
        if (!error) {
          inserted += (data || chunk).length;
          onProgress?.({ type, table, phase: 'insert', inserted, skippedExisting, total: toInsertRows.length, done: false });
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
              report.errors.push({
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
          onProgress?.({ type, table, phase: 'insert', inserted, skippedExisting, total: toInsertRows.length, done: false });
          if (writeFailed) break;
        } else {
          writeFailed = true;
          report.errors.push({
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

    // 5. Đọc lại đối soát đếm + khóa (và payload các dòng mới chèn)
    let afterByKey = existingByKey;
    let missingCount = 0;
    let payloadMismatchCount = 0;
    const missingSamples = [];
    const mismatchSamples = [];

    if (items.length > 0 || existingByKey.size > 0) {
      const verify = await fetchExistingRows(client, table, targetWorkspaceId, pageSize);
      if (verify.error) {
        writeFailed = true;
        missingCount = uniqueByKey.size;
        report.errors.push({
          type,
          table,
          phase: 'verify_target',
          code: verify.error.code || '',
          error: verify.error.message || String(verify.error),
        });
      } else {
        afterByKey = verify.byKey;
        for (const [k, expectedRow] of uniqueByKey.entries()) {
          const saved = afterByKey.get(k);
          if (!saved) {
            missingCount += 1;
            if (missingSamples.length < 5) missingSamples.push(k);
            continue;
          }
          if (verifyPayload && insertedKeySet.has(k) && expectedRow.payload !== undefined) {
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
          report.errors.push({
            type,
            table,
            phase: 'verify_missing',
            code: 'MISSING_ROWS',
            error: `Thiếu ${missingCount} dòng sau khi seed vào ${table}.`,
            sampleKeys: missingSamples,
          });
        }
        if (payloadMismatchCount > 0) {
          report.errors.push({
            type,
            table,
            phase: 'verify_payload',
            code: 'PAYLOAD_MISMATCH',
            error: `Lệch payload ở ${payloadMismatchCount} dòng mới seed vào ${table}.`,
            sampleKeys: mismatchSamples,
          });
        }
      }
    }

    const targetCount = afterByKey.size;
    const done = !writeFailed && missingCount === 0 && payloadMismatchCount === 0;

    // 6. Ghi kk_migration_log (KHÔNG báo done khi có lỗi/thiếu/lệch)
    const { error: logErr } = await client
      .from('kk_migration_log')
      .upsert(
        {
          entity_type: type,
          workspace_id: targetWorkspaceId,
          source_count: items.length,
          target_count: targetCount,
          done,
          migrated_at: done ? new Date().toISOString() : null,
        },
        { onConflict: 'entity_type,workspace_id' },
      );
    if (logErr) {
      report.errors.push({
        type,
        table: 'kk_migration_log',
        phase: 'log',
        code: logErr.code || '',
        error: logErr.message || String(logErr),
      });
    }

    report.totalInserted += inserted;
    report.totalSkippedExisting += skippedExisting;
    report.totalTarget += targetCount;

    report.entities[type] = {
      table,
      source: items.length,
      uniqueSource: uniqueByKey.size,
      inserted,
      skippedExisting,
      missing: missingCount,
      payloadMismatch: payloadMismatchCount,
      target: targetCount,
      writeFailed,
      done: done && !logErr,
    };

    onProgress?.({
      type,
      table,
      phase: 'verified',
      inserted,
      skippedExisting,
      total: items.length,
      target: targetCount,
      done: done && !logErr,
    });
  }

  const hasFailedEntity = Object.values(report.entities).some((st) => !st.done);
  if (report.errors.length > 0 || hasFailedEntity) {
    report.status = 'failed';
  } else if (report.totalInserted === 0 && (report.totalSkippedExisting > 0 || report.totalSource === 0)) {
    report.status = 'already-matched';
  } else {
    report.status = 'seeded';
  }

  return report;
}
