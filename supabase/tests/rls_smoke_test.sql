-- ============================================================================
-- supabase/tests/rls_smoke_test.sql
-- Kiểm thử RLS, trigger, optimistic locking & bảo mật thực tế trên PostgreSQL 16
-- Chạy trong transaction rồi ROLLBACK để không để lại dữ liệu test.
-- Yêu cầu: đã chạy supabase-kk-setup.sql + supabase-kk-wave4-snapshots.sql
-- ============================================================================

\set ON_ERROR_STOP on

BEGIN;

-- Seed 7 users đại diện 7 vai + 1 user chưa được gán vai (fail-closed)
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-000000000001', 'he_thong@test.local'),
  ('00000000-0000-0000-0000-000000000002', 'hoa_mau@test.local'),
  ('00000000-0000-0000-0000-000000000003', 'laf@test.local'),
  ('00000000-0000-0000-0000-000000000004', 'lvf@test.local'),
  ('00000000-0000-0000-0000-000000000005', 'dinh_muc@test.local'),
  ('00000000-0000-0000-0000-000000000006', 'thu_mua@test.local'),
  ('00000000-0000-0000-0000-000000000007', 'viewer@test.local'),
  ('00000000-0000-0000-0000-000000000008', 'unassigned@test.local')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.kk_user_roles (user_id, role, warehouse_ids, note) VALUES
  ('00000000-0000-0000-0000-000000000001', 'he_thong', '{}', 'admin'),
  ('00000000-0000-0000-0000-000000000002', 'hoa_mau',  ARRAY['HOA_MAU_LAF','HOA_MAU_LVF'], 'hoa_mau'),
  ('00000000-0000-0000-0000-000000000003', 'laf',      ARRAY['LAF'], 'laf'),
  ('00000000-0000-0000-0000-000000000004', 'lvf',      ARRAY['LVF'], 'lvf'),
  ('00000000-0000-0000-0000-000000000005', 'dinh_muc', ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'dinh_muc'),
  ('00000000-0000-0000-0000-000000000006', 'thu_mua',  ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'thu_mua'),
  ('00000000-0000-0000-0000-000000000007', 'viewer',   ARRAY['LAF'], 'viewer only LAF')
ON CONFLICT (user_id) DO UPDATE
  SET role = EXCLUDED.role, warehouse_ids = EXCLUDED.warehouse_ids;

-- Seed dữ liệu mẫu (postgres)
INSERT INTO public.kk_material (workspace_id, warehouse_id, entity_key, material_code, unit, payload) VALUES
  ('ws1', '', '1', '003420', 'MÉT', '{"catalogNo":1}'::jsonb);

INSERT INTO public.kk_bom (workspace_id, warehouse_id, entity_key, material_code, unit, rate, payload) VALUES
  ('ws1', 'LAF', '1|LAF|LAF|MOD_BLK||||', '003420', 'MÉT', 1.5, '{"catalogNo":1}'::jsonb);

-- 2 dòng đếm KHÔNG MÀU cùng (LAF, 003420, MÉT) với 2 row_uid khác nhau
INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit, normalized_color, row_uid, qty) VALUES
  ('ws1', 'LAF', 'LAF|003420|MÉT||11111111-1111-4111-8111-111111111111', '003420', 'MÉT', '', '11111111-1111-4111-8111-111111111111', 12),
  ('ws1', 'LAF', 'LAF|003420|MÉT||22222222-2222-4222-8222-222222222222', '003420', 'MÉT', '', '22222222-2222-4222-8222-222222222222', 25),
  ('ws1', 'LVF', 'LVF|009999|KÍ||33333333-3333-4333-8333-333333333333',  '009999', 'KÍ',  '', '33333333-3333-4333-8333-333333333333', 7);

-- Helper asserts chạy bằng plpgsql
CREATE OR REPLACE FUNCTION pg_temp.assert_eq(p_label text, p_actual text, p_expected text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_actual IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'FAIL [%]: got=%, expected=%', p_label, p_actual, p_expected;
  END IF;
  RAISE NOTICE 'PASS [%]', p_label;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.assert_fails_42501(p_label text, p_sql text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    RAISE EXCEPTION 'FAIL [%]: expected SQLSTATE 42501 but succeeded', p_label;
  EXCEPTION WHEN SQLSTATE '42501' THEN
    RAISE NOTICE 'PASS [%] (blocked 42501: %)', p_label, SQLERRM;
  END;
END $$;

-- ============================================================================
-- T1: ANON bị chặn hoàn toàn
-- ============================================================================
SET LOCAL ROLE anon;
SELECT pg_temp.assert_fails_42501('T1a anon SELECT kk_material', 'SELECT count(*) FROM public.kk_material');
SELECT pg_temp.assert_fails_42501('T1b anon SELECT kk_workshop_count', 'SELECT count(*) FROM public.kk_workshop_count');
SELECT pg_temp.assert_fails_42501('T1c anon SELECT kk_snapshots', 'SELECT count(*) FROM public.kk_snapshots');
RESET ROLE;

-- ============================================================================
-- T2: Unassigned authenticated user (chưa có trong kk_user_roles) — fail-closed
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000008","role":"authenticated"}', true);
SELECT pg_temp.assert_eq('T2a unassigned sees 0 materials', (SELECT count(*)::text FROM public.kk_material), '0');
SELECT pg_temp.assert_eq('T2b unassigned sees 0 counts', (SELECT count(*)::text FROM public.kk_workshop_count), '0');
SELECT pg_temp.assert_fails_42501('T2c unassigned INSERT kk_material',
  $$INSERT INTO public.kk_material (workspace_id, warehouse_id, entity_key) VALUES ('ws1','','99')$$);
RESET ROLE;

-- ============================================================================
-- T3: VIEWER chỉ đọc đúng kho được gán (LAF), chặn mọi ghi + tự nâng quyền
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000007","role":"authenticated"}', true);
SELECT pg_temp.assert_eq('T3a viewer sees 2 colorless LAF counts', (SELECT count(*)::text FROM public.kk_workshop_count WHERE warehouse_id='LAF'), '2');
SELECT pg_temp.assert_eq('T3b viewer sees 0 LVF counts', (SELECT count(*)::text FROM public.kk_workshop_count WHERE warehouse_id='LVF'), '0');
SELECT pg_temp.assert_eq('T3c viewer self_select role', (SELECT role FROM public.kk_user_roles WHERE user_id='00000000-0000-0000-0000-000000000007'), 'viewer');
SELECT pg_temp.assert_fails_42501('T3d viewer INSERT kk_material',
  $$INSERT INTO public.kk_material (workspace_id, warehouse_id, entity_key) VALUES ('ws1','','X1')$$);
SELECT pg_temp.assert_fails_42501('T3e viewer INSERT kk_user_roles privilege escalation',
  $$INSERT INTO public.kk_user_roles (user_id, role) VALUES ('00000000-0000-0000-0000-000000000008','he_thong')$$);
DO $$
DECLARE n int;
BEGIN
  UPDATE public.kk_workshop_count SET qty = 999 WHERE warehouse_id='LAF';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T3f viewer UPDATE affects 0 rows', n::text, '0');
  UPDATE public.kk_user_roles SET role = 'he_thong' WHERE user_id='00000000-0000-0000-0000-000000000007';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T3g viewer self-upgrade UPDATE affects 0 rows', n::text, '0');
  DELETE FROM public.kk_workshop_count WHERE warehouse_id='LAF';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T3h viewer DELETE affects 0 rows', n::text, '0');
END $$;
RESET ROLE;

-- ============================================================================
-- T4: DINH_MUC — sửa rate/received_warehouse_id/cong_doan OK; sửa cột cấm bị trigger chặn
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000005","role":"authenticated"}', true);
DO $$
DECLARE v bigint;
BEGIN
  UPDATE public.kk_bom SET rate = 2.0, received_warehouse_id = 'LAF', cong_doan = 'Chặt'
    WHERE workspace_id='ws1' AND entity_key='1|LAF|LAF|MOD_BLK||||' AND version = 1
    RETURNING version INTO v;
  PERFORM pg_temp.assert_eq('T4a dinh_muc UPDATE allowed cols bumps version to 2', v::text, '2');
  -- L2: gửi version cũ ở body không bị guard chặn nhầm
  UPDATE public.kk_bom SET rate = 2.5, version = 999
    WHERE workspace_id='ws1' AND entity_key='1|LAF|LAF|MOD_BLK||||' AND version = 2
    RETURNING version INTO v;
  PERFORM pg_temp.assert_eq('T4b L2 dinh_muc version ignored by guard & bumped by trigger to 3', v::text, '3');
END $$;
SELECT pg_temp.assert_fails_42501('T4c dinh_muc blocked editing material_code',
  $$UPDATE public.kk_bom SET material_code='HACK' WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_42501('T4d dinh_muc blocked editing unit',
  $$UPDATE public.kk_bom SET unit='kg' WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_42501('T4e dinh_muc blocked editing payload',
  $$UPDATE public.kk_bom SET payload='{"x":1}'::jsonb WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_42501('T4f dinh_muc blocked INSERT kk_bom',
  $$INSERT INTO public.kk_bom (workspace_id, warehouse_id, entity_key) VALUES ('ws1','LAF','new')$$);
RESET ROLE;

-- ============================================================================
-- T5: LAF kho isolation + optimistic locking + không xóa dữ liệu
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
SELECT pg_temp.assert_eq('T5a laf sees 2 LAF rows', (SELECT count(*)::text FROM public.kk_workshop_count WHERE warehouse_id='LAF'), '2');
SELECT pg_temp.assert_eq('T5b laf sees 0 LVF rows', (SELECT count(*)::text FROM public.kk_workshop_count WHERE warehouse_id='LVF'), '0');
SELECT pg_temp.assert_fails_42501('T5c laf blocked INSERT into LVF',
  $$INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit) VALUES ('ws1','LVF','k','M','u')$$);
SELECT pg_temp.assert_fails_42501('T5d laf blocked moving warehouse_id',
  $$UPDATE public.kk_workshop_count SET warehouse_id='LVF' WHERE row_uid='11111111-1111-4111-8111-111111111111'$$);
DO $$
DECLARE n int; v bigint;
BEGIN
  UPDATE public.kk_workshop_count SET qty = 15 WHERE row_uid='11111111-1111-4111-8111-111111111111' AND version = 1
    RETURNING version INTO v;
  PERFORM pg_temp.assert_eq('T5e laf update v1->v2', v::text, '2');
  UPDATE public.kk_workshop_count SET qty = 99 WHERE row_uid='11111111-1111-4111-8111-111111111111' AND version = 1;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T5f stale version=1 updates 0 rows', n::text, '0');
  DELETE FROM public.kk_workshop_count WHERE row_uid='11111111-1111-4111-8111-111111111111';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T5g operational role laf DELETE affects 0 rows', n::text, '0');
END $$;
RESET ROLE;

-- ============================================================================
-- T6: WAVE 4 — snapshot lock, hoa_mau audit SECURITY DEFINER, reparent bypass, locked metadata
-- ============================================================================
-- T6a: hoa_mau tạo snapshot (kiểm tra L6: audit trigger SECURITY DEFINER ghi được kk_audit_log dù FORCE RLS!)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000002","role":"authenticated"}', true);
INSERT INTO public.kk_snapshots (id, workspace_id, period_code, cutoff_at, warehouse_ids, base_qty_source, created_by)
VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ws1', '2026-12-HM', '2026-12-29T00:00:00Z', ARRAY['HOA_MAU_LAF'], 'don', '00000000-0000-0000-0000-000000000001');
-- L29: không ai tạo được kỳ rỗng
SELECT pg_temp.assert_fails_42501('T6b hoa_mau blocked empty warehouse_ids snapshot',
  $$INSERT INTO public.kk_snapshots (workspace_id, period_code, cutoff_at, warehouse_ids, base_qty_source) VALUES ('ws1','EMPTY','2026-12-29T00:00:00Z','{}','don')$$);
INSERT INTO public.kk_snapshot_counts (id, workspace_id, snapshot_id, warehouse_id, material_code, unit, row_uid, qty)
VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'ws1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'HOA_MAU_LAF', 'CHEM-1', 'KÍ', '44444444-4444-4444-8444-444444444444', 10);
RESET ROLE;

-- Kiểm tra created_by bị ép về hoa_mau (không spoof được admin UUID)
SELECT pg_temp.assert_eq('T6c created_by forced to auth.uid()',
  (SELECT created_by::text FROM public.kk_snapshots WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  '00000000-0000-0000-0000-000000000002');
SELECT pg_temp.assert_eq('T6d L6 hoa_mau insert logged to kk_audit_log',
  (SELECT count(*)::text FROM public.kk_audit_log WHERE table_name='kk_snapshots' AND op='insert' AND role='hoa_mau'),
  '1');

-- T6e: he_thong (với warehouse_ids='{}') tạo kỳ open thứ 2 (L3) & khóa kỳ 1
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
INSERT INTO public.kk_snapshots (id, workspace_id, period_code, cutoff_at, warehouse_ids, base_qty_source)
VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'ws1', '2026-12-OPEN', '2026-12-29T00:00:00Z', ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'don');
UPDATE public.kk_snapshots SET status = 'locked' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND version = 1;
-- Kỳ locked chặn CẢ he_thong sửa số đếm (RLS USING lọc 0 dòng; dữ liệu nguyên vẹn)
DO $$
DECLARE n int; q numeric; sid uuid;
BEGIN
  UPDATE public.kk_snapshot_counts SET qty = 999 WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T6f1 he_thong RLS UPDATE locked count affects 0 rows', n::text, '0');
  UPDATE public.kk_snapshot_counts SET snapshot_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T6g1 he_thong RLS reparent locked->open affects 0 rows', n::text, '0');
  SELECT qty, snapshot_id INTO q, sid FROM public.kk_snapshot_counts WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  PERFORM pg_temp.assert_eq('T6f2 locked count qty unchanged', q::text, '10');
  PERFORM pg_temp.assert_eq('T6g2 locked count snapshot_id unchanged', sid::text, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
END $$;
-- INSERT vào kỳ locked bị chặn 42501
SELECT pg_temp.assert_fails_42501('T6f3 he_thong INSERT into locked snapshot blocked',
  $$INSERT INTO public.kk_snapshot_counts (workspace_id, snapshot_id, warehouse_id, material_code, unit, row_uid, qty) VALUES ('ws1','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','LAF','M2','KÍ','55555555-5555-4555-8555-555555555555',1)$$);
-- RLS/CHECK chặn cả he_thong tạo kỳ rỗng warehouse_ids='{}' (vá mâu thuẫn P4)
DO $$
BEGIN
  INSERT INTO public.kk_snapshots (workspace_id, period_code, cutoff_at, warehouse_ids, base_qty_source)
    VALUES ('ws1','EMPTY-ADMIN','2026-12-29T00:00:00Z','{}','don');
  RAISE EXCEPTION 'FAIL [T6b2 he_thong empty warehouse_ids snapshot should fail]';
EXCEPTION
  WHEN SQLSTATE '42501' THEN
    RAISE NOTICE 'PASS [T6b2 he_thong empty warehouse_ids blocked by RLS 42501]';
  WHEN SQLSTATE '23514' THEN
    RAISE NOTICE 'PASS [T6b2 he_thong empty warehouse_ids blocked by CHECK 23514]';
END $$;
-- Chặn sửa metadata kỳ locked khi chưa mở khóa
SELECT pg_temp.assert_fails_42501('T6h locked snapshot metadata update blocked',
  $$UPDATE public.kk_snapshots SET import_batch='TAMPER' WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'$$);
-- Chặn DELETE trên kk_snapshot_counts và kk_snapshots ngay cả ở tầng GRANT
SELECT pg_temp.assert_fails_42501('T6i he_thong DELETE kk_snapshot_counts denied',
  $$DELETE FROM public.kk_snapshot_counts WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc'$$);
SELECT pg_temp.assert_fails_42501('T6j he_thong DELETE kk_snapshots denied',
  $$DELETE FROM public.kk_snapshots WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'$$);
-- Chặn UPDATE/DELETE kk_audit_log ngay cả he_thong
SELECT pg_temp.assert_fails_42501('T6k he_thong UPDATE kk_audit_log denied',
  $$UPDATE public.kk_audit_log SET op='hack'$$);
SELECT pg_temp.assert_fails_42501('T6l he_thong DELETE kk_audit_log denied',
  $$DELETE FROM public.kk_audit_log$$);
RESET ROLE;

-- Kiểm tra hàng rào cuối TRIGGER (kể cả khi superuser postgres bỏ qua RLS)
SELECT pg_temp.assert_fails_42501('T6f4 trigger blocks direct postgres UPDATE on locked count',
  $$UPDATE public.kk_snapshot_counts SET qty = 999 WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc'$$);
SELECT pg_temp.assert_fails_42501('T6g3 trigger blocks direct postgres reparent locked->open',
  $$UPDATE public.kk_snapshot_counts SET snapshot_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc'$$);
SELECT pg_temp.assert_fails_42501('T6f5 trigger blocks direct postgres DELETE on locked count (L4 fix)',
  $$DELETE FROM public.kk_snapshot_counts WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc'$$);

-- Mở khóa -> audit ghi 'unlock'
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
UPDATE public.kk_snapshots SET status = 'open' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND version = 2;
SELECT pg_temp.assert_eq('T6m audit has insert,lock,unlock events',
  (SELECT string_agg(op, ',' ORDER BY id) FROM public.kk_audit_log WHERE row_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  'insert,lock,unlock');
RESET ROLE;

ROLLBACK;
