import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { inspectBundlePlan, seedFromBundle } from '../src/lib/seed-bundle.js';

const {
  KK_URL,
  KK_PUBLIC_KEY,
  VITE_SUPABASE_URL,
  VITE_SUPABASE_ANON_KEY,
  KK_EMAIL,
  KK_PASSWORD,
  KK_WORKSPACE = 'tvs-default',
  KK_BUNDLE_PATH = 'public/real-data-bundle.json',
  KK_CHUNK_SIZE = '500',
  KK_REQUIRE_PRISTINE,
  KK_VERIFY_PAYLOAD,
  KK_DRY_RUN,
} = process.env;

const url = (KK_URL || VITE_SUPABASE_URL || '').trim();
const publicKey = (KK_PUBLIC_KEY || VITE_SUPABASE_ANON_KEY || '').trim();
const chunkSize = Number(KK_CHUNK_SIZE);
if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 1000) {
  throw new Error('KK_CHUNK_SIZE phải là số nguyên từ 1 đến 1000.');
}

const rawBundle = JSON.parse(readFileSync(KK_BUNDLE_PATH, 'utf8'));
const dryRun = KK_DRY_RUN === 'true' || KK_DRY_RUN === '1';

if (dryRun) {
  const plan = inspectBundlePlan(rawBundle, KK_WORKSPACE);
  console.table(plan.entities);
  console.log({
    mode: 'dry-run',
    workspaceId: plan.workspaceId,
    bundlePath: KK_BUNDLE_PATH,
    generatedAt: plan.generatedAt,
    totalSource: plan.totalSource,
    totalUnique: plan.totalUnique,
    mapErrors: plan.errors.length,
  });
  if (plan.errors.length > 0) {
    console.error('Lỗi ánh xạ dữ liệu:', plan.errors);
    process.exitCode = 1;
  }
  process.exit();
}

if (![url, publicKey, KK_EMAIL, KK_PASSWORD, KK_WORKSPACE].every(Boolean)) {
  throw new Error('Thiếu biến môi trường (KK_URL, KK_PUBLIC_KEY, KK_EMAIL, KK_PASSWORD, KK_WORKSPACE). Hoặc chạy với KK_DRY_RUN=true để kiểm tra kế hoạch.');
}

// Không dùng service_role: đăng nhập bằng tài khoản he_thong của operator, không lưu session
const client = createClient(url, publicKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

try {
  const { error: authErr } = await client.auth.signInWithPassword({
    email: KK_EMAIL,
    password: KK_PASSWORD,
  });
  if (authErr) throw authErr;

  const result = await seedFromBundle(client, KK_WORKSPACE, rawBundle, {
    sourceFile: basename(KK_BUNDLE_PATH),
    chunkSize,
    requirePristine: KK_REQUIRE_PRISTINE === 'true' || KK_REQUIRE_PRISTINE === '1',
    verifyPayload: KK_VERIFY_PAYLOAD !== 'false',
    onProgress: (ev) => {
      if (ev.phase === 'verified') {
        console.log(`[OK=${ev.done}] ${ev.type} -> ${ev.table}: inserted=${ev.inserted}, skipped=${ev.skippedExisting}, target=${ev.target}`);
      } else if (ev.phase === 'insert' && ev.inserted % 2000 === 0) {
        console.log(`  ... ${ev.type}: ${ev.inserted}/${ev.total}`);
      }
    },
  });

  console.table(result.entities);
  console.log({
    status: result.status,
    workspaceId: result.targetWorkspaceId,
    sourceFile: result.sourceFile,
    totalSource: result.totalSource,
    totalUnique: result.totalUnique,
    totalInserted: result.totalInserted,
    totalSkippedExisting: result.totalSkippedExisting,
    totalTarget: result.totalTarget,
    errorCount: result.errors.length,
  });

  if (result.status === 'failed') {
    console.error('Chi tiết lỗi seed:', result.errors);
    process.exitCode = 1;
  }
} catch (error) {
  console.error('Seed bundle thất bại:', error.message || String(error));
  process.exitCode = 1;
} finally {
  try {
    await client.auth.signOut();
  } catch {
    // ignore signOut failure on exit
  }
}
