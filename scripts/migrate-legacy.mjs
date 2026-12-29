import { createClient } from '@supabase/supabase-js';
import { migrateLegacy } from '../src/lib/migrate.js';

const {
  KK_URL,
  KK_PUBLIC_KEY,
  KK_EMAIL,
  KK_PASSWORD,
  KK_WORKSPACE,
  KK_LEGACY_WORKSPACE,
  KK_EXPECTED_ROWS,
  KK_REQUIRE_PRISTINE,
} = process.env;

if (![KK_URL, KK_PUBLIC_KEY, KK_EMAIL, KK_PASSWORD, KK_WORKSPACE, KK_EXPECTED_ROWS].every(Boolean)) {
  throw new Error('Thiếu biến môi trường (KK_URL, KK_PUBLIC_KEY, KK_EMAIL, KK_PASSWORD, KK_WORKSPACE, KK_EXPECTED_ROWS). Xem docs/GO-LIVE-KIEMKE.md.');
}

const expectedTotalCount = Number(KK_EXPECTED_ROWS);
if (!Number.isInteger(expectedTotalCount) || expectedTotalCount < 0) {
  throw new Error('KK_EXPECTED_ROWS phải là số nguyên >= 0 đã kiểm đếm độc lập.');
}

const requirePristine = KK_REQUIRE_PRISTINE === 'true' || KK_REQUIRE_PRISTINE === '1';

// Không dùng service_role: đăng nhập bằng tài khoản he_thong của operator, không lưu session
const client = createClient(KK_URL, KK_PUBLIC_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

try {
  const { error: authErr } = await client.auth.signInWithPassword({
    email: KK_EMAIL,
    password: KK_PASSWORD,
  });
  if (authErr) throw authErr;

  const result = await migrateLegacy(client, KK_WORKSPACE, {
    legacyWorkspaceId: KK_LEGACY_WORKSPACE || undefined,
    expectedTotalCount,
    requirePristine,
  });
  console.table(result.entities);
  console.log({
    status: result.status,
    sourceWorkspaceId: result.sourceWorkspaceId,
    workspaceId: result.workspaceId,
    totalSource: result.totalSource,
    totalExpected: result.totalExpected,
    totalInserted: result.totalInserted,
    totalSkippedExisting: result.totalSkippedExisting,
  });
} catch (error) {
  console.error('Chưa xác minh di trú:', error.message);
  process.exitCode = 1;
} finally {
  try {
    await client.auth.signOut();
  } catch {
    // ignore signOut failure on exit
  }
}
