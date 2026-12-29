-- ============================================================================
-- supabase/tests/rls_smoke_test.sql
-- Kiểm thử toàn diện P0-1..P0-6, RLS 7 vai, trigger, optimistic locking (40001)
-- và khóa kỳ xuyên bảng trên PostgreSQL 16 thật.
-- ============================================================================

\set ON_ERROR_STOP on

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-000000000001', 'he_thong@ws1.local'),
  ('00000000-0000-0000-0000-000000000002', 'hoa_mau@ws1.local'),
  ('00000000-0000-0000-0000-000000000003', 'laf@ws1.local'),
  ('00000000-0000-0000-0000-000000000004', 'lvf@ws1.local'),
  ('00000000-0000-0000-0000-000000000005', 'dinh_muc@ws1.local'),
  ('00000000-0000-0000-0000-000000000006', 'thu_mua@ws1.local'),
  ('00000000-0000-0000-0000-000000000007', 'viewer@ws1.local'),
  ('00000000-0000-0000-0000-000000000008', 'unassigned@test.local'),
  ('00000000-0000-0000-0000-000000000009', 'he_thong@ws2.local')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.kk_user_roles (user_id, role, workspace_ids, warehouse_ids, note) VALUES
  ('00000000-0000-0000-0000-000000000001', 'he_thong', ARRAY['ws1'], '{}', 'admin ws1'),
  ('00000000-0000-0000-0000-000000000002', 'hoa_mau',  ARRAY['ws1'], ARRAY['HOA_MAU_LAF','HOA_MAU_LVF'], 'hoa_mau ws1'),
  ('00000000-0000-0000-0000-000000000003', 'laf',      ARRAY['ws1'], ARRAY['LAF','LVF'], 'laf ws1 (gán dư LVF để test kk_role_owns_warehouse)'),
  ('00000000-0000-0000-0000-000000000004', 'lvf',      ARRAY['ws1'], ARRAY['LVF'], 'lvf ws1'),
  ('00000000-0000-0000-0000-000000000005', 'dinh_muc', ARRAY['ws1'], ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'dinh_muc ws1'),
  ('00000000-0000-0000-0000-000000000006', 'thu_mua',  ARRAY['ws1'], ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'thu_mua ws1'),
  ('00000000-0000-0000-0000-000000000007', 'viewer',   ARRAY['ws1'], ARRAY['LAF'], 'viewer ws1 only LAF'),
  ('00000000-0000-0000-0000-000000000009', 'he_thong', ARRAY['ws2'], '{}', 'admin ws2')
ON CONFLICT (user_id) DO UPDATE
  SET role = EXCLUDED.role, workspace_ids = EXCLUDED.workspace_ids, warehouse_ids = EXCLUDED.warehouse_ids;

-- Seed dữ liệu ws1 + ws2
INSERT INTO public.kk_material (workspace_id, warehouse_id, entity_key, material_code, unit, payload) VALUES
  ('ws1', '', '1', '003420', 'MÉT', '{"catalogNo":1}'::jsonb),
  ('ws2', '', '1', '003420', 'MÉT', '{"catalogNo":1}'::jsonb);

INSERT INTO public.kk_bom (workspace_id, warehouse_id, entity_key, material_code, unit, rate, payload) VALUES
  ('ws1', 'LAF', '1|LAF|LAF|MOD_BLK||||', '003420', 'MÉT', 1.5, '{"catalogNo":1}'::jsonb);

INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit, normalized_color, row_uid, qty) VALUES
  ('ws1', 'LAF', 'LAF|003420|MÉT||11111111-1111-4111-8111-111111111111', '003420', 'MÉT', '', '11111111-1111-4111-8111-111111111111', 12),
  ('ws1', 'LAF', 'LAF|003420|MÉT||22222222-2222-4222-8222-222222222222', '003420', 'MÉT', '', '22222222-2222-4222-8222-222222222222', 25),
  ('ws1', 'LVF', 'LVF|009999|KÍ||33333333-3333-4333-8333-333333333333',  '009999', 'KÍ',  '', '33333333-3333-4333-8333-333333333333', 7),
  ('ws2', 'LAF', 'LAF|003420|MÉT||99999999-9999-4999-8999-999999999999', '003420', 'MÉT', '', '99999999-9999-4999-8999-999999999999', 99);

CREATE OR REPLACE FUNCTION pg_temp.assert_eq(p_label text, p_actual text, p_expected text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_actual IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'FAIL [%]: got=%, expected=%', p_label, p_actual, p_expected;
  END IF;
  RAISE NOTICE 'PASS [%]', p_label;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.assert_fails_code(p_label text, p_code text, p_sql text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    RAISE EXCEPTION 'FAIL [%]: expected SQLSTATE % but succeeded', p_label, p_code;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE IS DISTINCT FROM p_code THEN
      RAISE EXCEPTION 'FAIL [%]: got SQLSTATE % (%), expected %', p_label, SQLSTATE, SQLERRM, p_code;
    END IF;
    RAISE NOTICE 'PASS [%] (blocked %: %)', p_label, SQLSTATE, SQLERRM;
  END;
END $$;

-- ============================================================================
-- T1: ANON & unassigned fail-closed
-- ============================================================================
SET LOCAL ROLE anon;
SELECT pg_temp.assert_fails_code('T1a anon SELECT kk_material', '42501', 'SELECT count(*) FROM public.kk_material');
SELECT pg_temp.assert_fails_code('T1b anon SELECT kk_workshop_count', '42501', 'SELECT count(*) FROM public.kk_workshop_count');
SELECT pg_temp.assert_fails_code('T1c anon SELECT kk_snapshots', '42501', 'SELECT count(*) FROM public.kk_snapshots');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000008","role":"authenticated"}', true);
SELECT pg_temp.assert_eq('T1d unassigned sees 0 materials', (SELECT count(*)::text FROM public.kk_material), '0');
SELECT pg_temp.assert_fails_code('T1e unassigned INSERT kk_material', '42501',
  $$INSERT INTO public.kk_material (workspace_id, warehouse_id, entity_key) VALUES ('ws1','','99')$$);
RESET ROLE;

-- ============================================================================
-- T2 (P0-1): Cách ly tuyệt đối theo workspace (kể cả he_thong!)
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
SELECT pg_temp.assert_eq('T2a he_thong ws1 sees only 1 material (ws1)', (SELECT count(*)::text FROM public.kk_material), '1');
SELECT pg_temp.assert_eq('T2b he_thong ws1 sees 0 ws2 counts', (SELECT count(*)::text FROM public.kk_workshop_count WHERE workspace_id='ws2'), '0');
SELECT pg_temp.assert_fails_code('T2c he_thong ws1 blocked INSERT into ws2', '42501',
  $$INSERT INTO public.kk_material (workspace_id, warehouse_id, entity_key) VALUES ('ws2','','X')$$);
SELECT pg_temp.assert_fails_code('T2d he_thong ws1 blocked creating role in ws2', '42501',
  $$INSERT INTO public.kk_user_roles (user_id, role, workspace_ids) VALUES ('00000000-0000-0000-0000-000000000008','viewer',ARRAY['ws2'])$$);
DO $$
DECLARE n int;
BEGIN
  UPDATE public.kk_material SET material_code='HACK' WHERE workspace_id='ws2';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T2e he_thong ws1 UPDATE ws2 affects 0 rows', n::text, '0');
  DELETE FROM public.kk_workshop_count WHERE workspace_id='ws2';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T2f he_thong ws1 DELETE ws2 affects 0 rows', n::text, '0');
END $$;
RESET ROLE;

-- ============================================================================
-- T3 (P0-2): Ma trận quyền ghi/xóa riêng biệt từng vai
-- ============================================================================
-- T3a-e: LAF bị chặn ghi bảng không thuộc quyền (kk_order, kk_material, kk_bom, kk_chemical_norm, LVF count dù warehouse_ids có dư LVF!)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
SELECT pg_temp.assert_fails_code('T3a laf blocked INSERT kk_order', '42501',
  $$INSERT INTO public.kk_order (workspace_id, warehouse_id, entity_key) VALUES ('ws1','','ORD-1')$$);
SELECT pg_temp.assert_fails_code('T3b laf blocked INSERT kk_material', '42501',
  $$INSERT INTO public.kk_material (workspace_id, warehouse_id, entity_key) VALUES ('ws1','','M-99')$$);
SELECT pg_temp.assert_fails_code('T3c laf blocked INSERT kk_bom', '42501',
  $$INSERT INTO public.kk_bom (workspace_id, warehouse_id, entity_key) VALUES ('ws1','LAF','B-99')$$);
SELECT pg_temp.assert_fails_code('T3d laf blocked INSERT kk_chemical_norm', '42501',
  $$INSERT INTO public.kk_chemical_norm (workspace_id, warehouse_id, entity_key) VALUES ('ws1','HOA_MAU_LAF','C-99')$$);
SELECT pg_temp.assert_fails_code('T3e laf blocked INSERT kk_workshop_count into LVF (kk_role_owns_warehouse)', '42501',
  $$INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit) VALUES ('ws1','LVF','k-lvf','M','u')$$);
DO $$
DECLARE n int;
BEGIN
  DELETE FROM public.kk_workshop_count WHERE workspace_id='ws1' AND warehouse_id='LAF';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM pg_temp.assert_eq('T3f laf DELETE affects 0 rows', n::text, '0');
END $$;
RESET ROLE;

-- T3g-j: THU_MUA ghi được kk_material/kk_order, bị chặn ghi kk_workshop_count & kk_bom
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000006","role":"authenticated"}', true);
INSERT INTO public.kk_order (workspace_id, warehouse_id, entity_key) VALUES ('ws1', '', 'ORD-TM');
SELECT pg_temp.assert_fails_code('T3g thu_mua blocked INSERT kk_workshop_count', '42501',
  $$INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit) VALUES ('ws1','LAF','k-tm','M','u')$$);
SELECT pg_temp.assert_fails_code('T3h thu_mua blocked INSERT kk_bom', '42501',
  $$INSERT INTO public.kk_bom (workspace_id, warehouse_id, entity_key) VALUES ('ws1','LAF','b-tm')$$);
RESET ROLE;

-- T3i-j: HOA_MAU ghi được HOA_MAU_LAF, bị chặn ghi LAF
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000002","role":"authenticated"}', true);
INSERT INTO public.kk_chemical_norm (workspace_id, warehouse_id, entity_key) VALUES ('ws1', 'HOA_MAU_LAF', 'C-HM-1');
SELECT pg_temp.assert_fails_code('T3i hoa_mau blocked INSERT kk_workshop_count in LAF', '42501',
  $$INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit) VALUES ('ws1','LAF','k-hm','M','u')$$);
RESET ROLE;

-- ============================================================================
-- T4 (P0-3 + P0-4): DINH_MUC chặn sửa id/created_at/material_code/unit/payload + DB version check (40001)
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000005","role":"authenticated"}', true);
SELECT pg_temp.assert_fails_code('T4a P0-4 stale version in body rejected 40001', '40001',
  $$UPDATE public.kk_bom SET rate = 2.0, version = 999 WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_code('T4b P0-3 dinh_muc blocked editing id', '42501',
  $$UPDATE public.kk_bom SET id='aaaaaaaa-1111-4111-8111-111111111111' WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_code('T4c P0-3 dinh_muc blocked editing created_at', '42501',
  $$UPDATE public.kk_bom SET created_at='2020-01-01T00:00:00Z' WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_code('T4d P0-3 dinh_muc blocked editing material_code', '42501',
  $$UPDATE public.kk_bom SET material_code='HACK' WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_code('T4e P0-3 dinh_muc blocked editing payload', '42501',
  $$UPDATE public.kk_bom SET payload='{"x":1}'::jsonb WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT pg_temp.assert_fails_code('T4f dinh_muc blocked INSERT kk_workshop_count', '42501',
  $$INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit) VALUES ('ws1','LAF','k-dm','M','u')$$);

-- P0-4 PostgREST header enforcement
SELECT set_config('request.headers', '{"accept":"application/json"}', true);
SELECT pg_temp.assert_fails_code('T4g P0-4 PostgREST UPDATE without x-kk-expected-version blocked 40001', '40001',
  $$UPDATE public.kk_bom SET rate = 2.0 WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT set_config('request.headers', '{"x-kk-expected-version":"9"}', true);
SELECT pg_temp.assert_fails_code('T4h P0-4 PostgREST UPDATE with stale header blocked 40001', '40001',
  $$UPDATE public.kk_bom SET rate = 2.0 WHERE entity_key='1|LAF|LAF|MOD_BLK||||'$$);
SELECT set_config('request.headers', '{"x-kk-expected-version":"1"}', true);
UPDATE public.kk_bom SET rate = 2.0, received_warehouse_id = 'LAF', cong_doan = 'Chặt' WHERE entity_key='1|LAF|LAF|MOD_BLK||||';
SELECT pg_temp.assert_eq('T4i P0-4 matching header bumps version to 2',
  (SELECT version::text FROM public.kk_bom WHERE entity_key='1|LAF|LAF|MOD_BLK||||'), '2');
SELECT set_config('request.headers', '', true);

-- P0-4 RPC kk_update_versioned
SELECT pg_temp.assert_fails_code('T4j P0-4 RPC stale expected_version blocked 40001', '40001',
  $$SELECT * FROM public.kk_update_versioned('kk_bom','ws1','1|LAF|LAF|MOD_BLK||||',1,'{"rate":3.0}'::jsonb)$$);
SELECT pg_temp.assert_eq('T4k P0-4 RPC valid expected_version bumps to 3',
  (SELECT version::text FROM public.kk_update_versioned('kk_bom','ws1','1|LAF|LAF|MOD_BLK||||',2,'{"rate":3.0}'::jsonb)), '3');
SELECT pg_temp.assert_fails_code('T4l P0-3 RPC dinh_muc payload blocked 42501', '42501',
  $$SELECT * FROM public.kk_update_versioned('kk_bom','ws1','1|LAF|LAF|MOD_BLK||||',3,'{"payload":{"hack":1}}'::jsonb)$$);
SELECT pg_temp.assert_fails_code('T4m dinh_muc rate = 0 blocked 22023', '22023',
  $$SELECT * FROM public.kk_update_versioned('kk_bom','ws1','1|LAF|LAF|MOD_BLK||||',3,'{"rate":0}'::jsonb)$$);
SELECT pg_temp.assert_fails_code('T4n dinh_muc rate = -1 blocked 22023', '22023',
  $$SELECT * FROM public.kk_update_versioned('kk_bom','ws1','1|LAF|LAF|MOD_BLK||||',3,'{"rate":-1}'::jsonb)$$);
RESET ROLE;

-- Kiểm tra qty âm bị chặn CHECK (23514) trên cả kk_workshop_count và kk_snapshot_counts
SELECT pg_temp.assert_fails_code('T4o kk_workshop_count negative qty blocked 23514', '23514',
  $$INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit, qty) VALUES ('ws1','LAF','k-neg-qty','M','u',-1)$$);

-- ============================================================================
-- T5 (P0-5 + P0-1): Khóa kỳ chặn CẢ bảng live kk_workshop_count / kk_material_issue + chặn gắn chéo workspace
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000002","role":"authenticated"}', true);
INSERT INTO public.kk_snapshots (id, workspace_id, period_code, cutoff_at, warehouse_ids, base_qty_source)
VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ws1', '2026-12-HM', '2026-12-29T00:00:00Z', ARRAY['HOA_MAU_LAF'], 'don');
INSERT INTO public.kk_snapshot_counts (id, workspace_id, snapshot_id, warehouse_id, material_code, unit, row_uid, qty)
VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'ws1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'HOA_MAU_LAF', 'CHEM-1', 'KÍ', '44444444-4444-4444-8444-444444444444', 10);
SELECT pg_temp.assert_fails_code('T5-neg kk_snapshot_counts negative qty blocked 23514', '23514',
  $$INSERT INTO public.kk_snapshot_counts (workspace_id, snapshot_id, warehouse_id, material_code, unit, row_uid, qty) VALUES ('ws1','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','HOA_MAU_LAF','CHEM-NEG','KÍ','55555555-5555-4555-8555-555555555555',-2)$$);
RESET ROLE;

-- Kiểm tra ws2 admin KHÔNG gắn được count ws2 vào snapshot ws1 (P0-1)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000009","role":"authenticated"}', true);
SELECT pg_temp.assert_fails_code('T5a P0-1 ws2 cannot attach count to ws1 snapshot', '42501',
  $$INSERT INTO public.kk_snapshot_counts (workspace_id, snapshot_id, warehouse_id, material_code, unit, row_uid, qty) VALUES ('ws2','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','HOA_MAU_LAF','X','KÍ','66666666-6666-4666-8666-666666666666',1)$$);
RESET ROLE;

-- he_thong ws1 khóa kỳ qua RPC nguyên tử kk_set_snapshot_status (4 tham số, bắt buộc lý do)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
SELECT pg_temp.assert_fails_code('T5b0 RPC lock blank reason blocked 22023', '22023',
  $$SELECT * FROM public.kk_set_snapshot_status('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','locked',1,'   ')$$);
SELECT pg_temp.assert_fails_code('T5b1 RPC lock null reason blocked 22023', '22023',
  $$SELECT * FROM public.kk_set_snapshot_status('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','locked',1,NULL)$$);
SELECT pg_temp.assert_fails_code('T5b RPC lock stale version blocked 40001', '40001',
  $$SELECT * FROM public.kk_set_snapshot_status('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','locked',99,'Kiểm thử version cũ')$$);
SELECT pg_temp.assert_eq('T5c RPC lock v1->v2',
  (SELECT status || ':' || version::text FROM public.kk_set_snapshot_status('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','locked',1,'Chốt kỳ smoke test')),
  'locked:2');
RESET ROLE;

-- P0-5: Kỳ HOA_MAU_LAF đã locked -> chặn ghi trực tiếp vào bảng LIVE kk_workshop_count VÀ kk_material_issue!
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000002","role":"authenticated"}', true);
SELECT pg_temp.assert_fails_code('T5d P0-5 live kk_workshop_count blocked while HOA_MAU_LAF locked', '42501',
  $$INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit) VALUES ('ws1','HOA_MAU_LAF','k-locked-wc','CHEM-1','KÍ')$$);
SELECT pg_temp.assert_fails_code('T5e P0-5 live kk_material_issue blocked while HOA_MAU_LAF locked', '42501',
  $$INSERT INTO public.kk_material_issue (workspace_id, warehouse_id, entity_key, material_code, unit) VALUES ('ws1','HOA_MAU_LAF','k-locked-mi','CHEM-1','KÍ')$$);
-- Kho HOA_MAU_LVF chưa khóa vẫn ghi được bình thường!
INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit)
VALUES ('ws1', 'HOA_MAU_LVF', 'k-open-lvf', 'CHEM-2', 'KÍ');
SELECT pg_temp.assert_eq('T5f unlocked HOA_MAU_LVF still writable',
  (SELECT count(*)::text FROM public.kk_workshop_count WHERE warehouse_id='HOA_MAU_LVF'), '1');
RESET ROLE;

-- Mở kỳ mới HOA_MAU_LAF sau cutoff_at -> bảng live ghi lại được bình thường, nhưng kk_snapshot_counts của kỳ cũ VẪN bất biến!
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-000000000002","role":"authenticated"}', true);
INSERT INTO public.kk_snapshots (id, workspace_id, period_code, cutoff_at, warehouse_ids, base_qty_source)
VALUES ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'ws1', '2026-12-HM-NEXT', '2026-12-30T00:00:00Z', ARRAY['HOA_MAU_LAF'], 'don');
INSERT INTO public.kk_workshop_count (workspace_id, warehouse_id, entity_key, material_code, unit)
VALUES ('ws1', 'HOA_MAU_LAF', 'k-after-new-period', 'CHEM-1', 'KÍ');
SELECT pg_temp.assert_eq('T5g live writes resume after newer open period',
  (SELECT count(*)::text FROM public.kk_workshop_count WHERE warehouse_id='HOA_MAU_LAF'), '1');
RESET ROLE;

-- Dòng trong kỳ cũ (locked) VẪN bất biến cả khi superuser chạy thẳng
SELECT pg_temp.assert_fails_code('T5h historical locked snapshot count still immutable', '42501',
  $$UPDATE public.kk_snapshot_counts SET qty = 999 WHERE id='cccccccc-cccc-4ccc-8ccc-cccccccccccc'$$);

-- Audit log ghi đủ insert, lock kèm reason và snapshot_counts_total
SELECT pg_temp.assert_eq('T5i audit logged insert+lock',
  (SELECT string_agg(op, ',' ORDER BY id) FROM public.kk_audit_log WHERE row_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  'insert,lock');
SELECT pg_temp.assert_eq('T5j audit recorded reason and snapshot_counts_total',
  (SELECT coalesce(reason,'') || ':' || coalesce(after->>'snapshot_counts_total','') FROM public.kk_audit_log WHERE row_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND op='lock'),
  'Chốt kỳ smoke test:1');

ROLLBACK;
