import { createClient } from '@supabase/supabase-js';
import { migrateLegacy } from '../src/lib/migrate.js';

const { KK_URL, KK_PUBLIC_KEY, KK_EMAIL, KK_PASSWORD, KK_WORKSPACE, KK_PERIOD, KK_EXPECTED_ROWS } = process.env;
if (![KK_URL, KK_PUBLIC_KEY, KK_EMAIL, KK_PASSWORD, KK_WORKSPACE, KK_PERIOD, KK_EXPECTED_ROWS].every(Boolean)) {
  throw new Error('Thiếu cấu hình chuyển dữ liệu. Xem hướng dẫn go-live.');
}
const client = createClient(KK_URL, KK_PUBLIC_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
try {
  const { error } = await client.auth.signInWithPassword({ email: KK_EMAIL, password: KK_PASSWORD });
  if (error) throw error;
  const result = await migrateLegacy(client, KK_WORKSPACE, KK_PERIOD, Number(KK_EXPECTED_ROWS));
  console.table(result.counts);
  console.log(result.status);
} catch (error) {
  console.error('Chưa xác minh di trú:', error.message);
  process.exitCode = 1;
}
