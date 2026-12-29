-- ============================================================================
-- supabase/supabase-kk-setup.sql
-- Wave 3 (Bản đối ứng Antigravity): Schema kk_* (14 bảng) + RLS FORCE
--   + 7 vai trò + triggers + optimistic locking + row_uid + kiểm tra & test
--
-- Idempotent: chạy lại nhiều lần không vỡ dữ liệu hay cấu trúc.
-- CHỈ chạy trên Supabase project đích sau khi người phụ trách duyệt.
-- KHÔNG chạy supabase/schema.sql cũ (bảng chung workspace_records).
-- KHÔNG đụng bất kỳ bảng nào khác (QuetDoc / Owly / flow) trong project chung.
--
-- Các kho thật trong repo (src/lib/model.js):
--   HOA_MAU_LAF, HOA_MAU_LVF, LAF, LVF  (và plant: HOA_MAU, LAF, LVF)
--
-- Đã tích hợp sửa lỗi từ River F1–F4 + lỗi biên đối chiếu repo thật:
--   - L2: kk_bom_guard_dinh_muc không so NEW.version (do kk_bump_version quản)
--   - Entity key: mọi bảng nghiệp vụ dùng entity_key khớp keyFor() của repo
--     (tránh đụng unique key trên kk_bom, kk_chemical_norm, kk_material_issue,
--     kk_production_order, kk_norm, kk_import_meta...)
--   - Dòng đếm không màu (kk_workshop_count) và thực xuất (kk_material_issue):
--     row_uid UUID ổn định + UNIQUE(workspace_id, entity_key) + unique row_uid
--   - Nguyên tắc ít quyền nhất: REVOKE ALL FROM PUBLIC, anon; không cấp
--     UPDATE/DELETE trên kk_audit_log; không cấp DELETE cho vai vận hành
--   - Helper kk_my_role() / kk_my_warehouses() / kk_can_access_warehouse()
--     SECURITY DEFINER SET search_path = public, STABLE, fail-closed khi NULL
--   - he_thong có toàn quyền xuyên kho kể cả khi warehouse_ids = '{}'
--   - Trigger function KHÔNG grant EXECUTE cho authenticated/anon/PUBLIC
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. Extensions
-- ----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Bảng vai trò người dùng (không lưu role trong JWT để thu hồi tức thời)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kk_user_roles (
  user_id       uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role          text NOT NULL CHECK (role IN ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua','viewer')),
  warehouse_ids text[] NOT NULL DEFAULT '{}',
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 2. 11 bảng nghiệp vụ kk_* (khớp TYPES trong src/lib/cloud.js)
--    + kk_user_roles + kk_migration_log + kk_audit_log = 14 bảng Wave 3.
--    Lưu ý:
--      - entity_key: khóa chuẩn theo keyFor() của repo (với workshop_count và
--        material_issue đã nối thêm |<row_uid>).
--      - Bảng bắt buộc theo kho (kk_workshop_count, kk_material_issue,
--        kk_chemical_norm): CHECK (btrim(warehouse_id) <> '') để không lách RLS.
--      - Bảng danh mục/chung đa nhà máy (kk_material, kk_bom, kk_order,
--        kk_inventory, kk_norm, kk_production_order, kk_product_mapping,
--        kk_import_meta): warehouse_id DEFAULT '' (giữ rỗng khi nguồn gốc chung).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kk_material (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  material_code text,
  unit          text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_bom (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id           text NOT NULL,
  warehouse_id           text NOT NULL DEFAULT '',
  entity_key             text NOT NULL,
  material_code          text,
  unit                   text,
  rate                   numeric NOT NULL DEFAULT 0,
  received_warehouse_id  text,
  cong_doan              text,
  payload                jsonb NOT NULL DEFAULT '{}'::jsonb,
  version                bigint NOT NULL DEFAULT 1,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_order (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  order_code    text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_inventory (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  material_code text,
  unit          text,
  qty           numeric NOT NULL DEFAULT 0,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_norm (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  material_code text,
  unit          text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_production_order (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  po_code       text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_product_mapping (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  product_code  text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_chemical_norm (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL CHECK (btrim(warehouse_id) <> ''),
  entity_key    text NOT NULL,
  chemical_code text,
  unit          text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_import_meta (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL,
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  meta_key      text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

-- workshop_count: khóa 5 cột + row_uid ổn định cho dòng không màu
CREATE TABLE IF NOT EXISTS public.kk_workshop_count (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     text NOT NULL,
  warehouse_id     text NOT NULL CHECK (btrim(warehouse_id) <> ''),
  entity_key       text NOT NULL,
  material_code    text NOT NULL,
  unit             text NOT NULL,
  normalized_color text NOT NULL DEFAULT '',
  row_uid          uuid NOT NULL DEFAULT gen_random_uuid(),
  qty              numeric,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  version          bigint NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key),
  UNIQUE (workspace_id, warehouse_id, material_code, unit, normalized_color, row_uid)
);
CREATE UNIQUE INDEX IF NOT EXISTS kk_workshop_count_rowuid_uidx
  ON public.kk_workshop_count (row_uid);

-- material_issue: giữ định dạng khóa cũ + row_uid (không bắt buộc issue_code vì dữ liệu thật có dòng trống PO)
CREATE TABLE IF NOT EXISTS public.kk_material_issue (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     text NOT NULL,
  warehouse_id     text NOT NULL CHECK (btrim(warehouse_id) <> ''),
  entity_key       text NOT NULL,
  po               text NOT NULL DEFAULT '',
  stage            text NOT NULL DEFAULT '',
  material_code    text NOT NULL DEFAULT '',
  unit             text NOT NULL DEFAULT '',
  normalized_color text NOT NULL DEFAULT '',
  row_uid          uuid NOT NULL DEFAULT gen_random_uuid(),
  issue_code       text,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  version          bigint NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key),
  UNIQUE (workspace_id, warehouse_id, po, stage, material_code, unit, normalized_color, row_uid)
);
CREATE UNIQUE INDEX IF NOT EXISTS kk_material_issue_rowuid_uidx
  ON public.kk_material_issue (row_uid);

-- Indexes phục vụ phân trang/lọc theo workspace + warehouse
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_chemical_norm',
    'kk_import_meta','kk_workshop_count','kk_material_issue'
  ] LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (workspace_id, warehouse_id)', t || '_ws_wh_idx', t);
  END LOOP;
END $$;

-- Migration log (đường dự phòng workspace_records -> kk_*)
CREATE TABLE IF NOT EXISTS public.kk_migration_log (
  entity_type   text NOT NULL,
  workspace_id  text NOT NULL,
  source_count  bigint NOT NULL,
  target_count  bigint NOT NULL,
  done          boolean NOT NULL DEFAULT false,
  migrated_at   timestamptz,
  PRIMARY KEY (entity_type, workspace_id)
);

-- Audit log (append-only)
CREATE TABLE IF NOT EXISTS public.kk_audit_log (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL,
  warehouse_id  text,
  actor         uuid,
  role          text,
  table_name    text NOT NULL,
  op            text NOT NULL,
  row_id        uuid,
  before        jsonb,
  after         jsonb,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kk_audit_log_ws_at_idx ON public.kk_audit_log (workspace_id, at DESC);

-- ----------------------------------------------------------------------------
-- 3. Helper functions (STABLE, chỉ đọc, SECURITY DEFINER SET search_path = public)
--    Lưu ý vận hành (L1): không đổi sang SECURITY INVOKER vì kk_user_roles bị RLS chặn.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_my_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT role FROM public.kk_user_roles WHERE user_id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.kk_my_warehouses()
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(warehouse_ids, '{}') FROM public.kk_user_roles WHERE user_id = auth.uid();
$$;

-- Kiểm tra quyền truy cập theo kho thật (hỗ trợ cả plant HOA_MAU/LAF/LVF và dòng chung '')
CREATE OR REPLACE FUNCTION public.kk_can_access_warehouse(p_warehouse_id text, p_allow_shared boolean DEFAULT false)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN public.kk_my_role() IS NULL THEN false
    WHEN public.kk_my_role() = 'he_thong' THEN true
    WHEN p_allow_shared AND (p_warehouse_id IS NULL OR btrim(p_warehouse_id) = '' OR upper(btrim(p_warehouse_id)) = 'ALL') THEN true
    WHEN p_warehouse_id = 'HOA_MAU' THEN
      'HOA_MAU' = ANY(public.kk_my_warehouses())
      OR 'HOA_MAU_LAF' = ANY(public.kk_my_warehouses())
      OR 'HOA_MAU_LVF' = ANY(public.kk_my_warehouses())
    ELSE
      COALESCE(p_warehouse_id, '') = ANY(public.kk_my_warehouses())
  END;
$$;

REVOKE ALL ON FUNCTION public.kk_my_role() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_my_warehouses() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_can_access_warehouse(text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kk_my_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_my_warehouses() TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_can_access_warehouse(text, boolean) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Triggers: bump_version, guard_warehouse_move, bom_guard_dinh_muc
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_bump_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.kk_guard_warehouse_move()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'kk_guard_warehouse_move: id immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
    RAISE EXCEPTION 'kk_guard_warehouse_move: workspace_id immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id THEN
    RAISE EXCEPTION 'kk_guard_warehouse_move: warehouse_id immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.entity_key IS DISTINCT FROM OLD.entity_key THEN
    RAISE EXCEPTION 'kk_guard_warehouse_move: entity_key immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- L2 (đã sửa): KHÔNG kiểm tra NEW.version / NEW.updated_at vì kk_bump_version quản lý.
CREATE OR REPLACE FUNCTION public.kk_bom_guard_dinh_muc()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF public.kk_my_role() = 'dinh_muc' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
       OR NEW.entity_key IS DISTINCT FROM OLD.entity_key
       OR NEW.material_code IS DISTINCT FROM OLD.material_code
       OR NEW.unit IS DISTINCT FROM OLD.unit
       OR NEW.payload IS DISTINCT FROM OLD.payload
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'kk_bom_guard_dinh_muc: dinh_muc chỉ sửa rate/received_warehouse_id/cong_doan'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Thu hồi EXECUTE trực tiếp cho các trigger function
REVOKE ALL ON FUNCTION public.kk_bump_version() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_guard_warehouse_move() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_bom_guard_dinh_muc() FROM PUBLIC, anon, authenticated;

-- Gắn trigger lên kk_bom và 10 bảng nghiệp vụ còn lại
DROP TRIGGER IF EXISTS kk_bom_guard_dinh_muc_trg ON public.kk_bom;
CREATE TRIGGER kk_bom_guard_dinh_muc_trg
  BEFORE UPDATE ON public.kk_bom
  FOR EACH ROW EXECUTE FUNCTION public.kk_bom_guard_dinh_muc();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_chemical_norm',
    'kk_import_meta','kk_workshop_count','kk_material_issue'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS kk_bump_version_trg ON public.%I', t);
    EXECUTE format('CREATE TRIGGER kk_bump_version_trg BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.kk_bump_version()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS kk_guard_warehouse_move_trg ON public.%I', t);
    EXECUTE format('CREATE TRIGGER kk_guard_warehouse_move_trg BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.kk_guard_warehouse_move()', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 5. RLS ENABLE + FORCE mọi bảng kk_*; REVOKE ALL từ PUBLIC, anon; GRANT tối thiểu
-- ----------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'kk_user_roles','kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_chemical_norm',
    'kk_import_meta','kk_workshop_count','kk_material_issue',
    'kk_migration_log','kk_audit_log'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
  END LOOP;

  -- Nghiệp vụ: authenticated chỉ cần SELECT, INSERT, UPDATE, DELETE (RLS chặn theo vai — chỉ he_thong có policy DELETE)
  FOREACH t IN ARRAY ARRAY[
    'kk_user_roles','kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_chemical_norm',
    'kk_import_meta','kk_workshop_count','kk_material_issue',
    'kk_migration_log'
  ] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated', t);
  END LOOP;

  -- Audit log: append-only ngay cả ở tầng GRANT (không cấp UPDATE/DELETE/TRUNCATE)
  GRANT SELECT, INSERT ON TABLE public.kk_audit_log TO authenticated;
END $$;

REVOKE ALL ON SEQUENCE public.kk_audit_log_id_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.kk_audit_log_id_seq TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. Policies RLS cho 14 bảng kk_*
--    - viewer: chỉ SELECT trong phạm vi kho được gán
--    - dinh_muc: SELECT trong phạm vi kho + UPDATE kk_bom (trigger chặn cột cấm)
--    - hoa_mau / laf / lvf / thu_mua: SELECT + INSERT + UPDATE đúng kho được gán
--      (KHÔNG có policy DELETE theo luật không xóa dữ liệu)
--    - he_thong: toàn quyền xuyên kho trên bảng nghiệp vụ/role/migration_log;
--      riêng kk_audit_log chỉ INSERT + SELECT (không UPDATE/DELETE mọi vai)
-- ----------------------------------------------------------------------------

-- ==== kk_user_roles ====
DROP POLICY IF EXISTS p_kk_user_roles_he_thong_all ON public.kk_user_roles;
CREATE POLICY p_kk_user_roles_he_thong_all ON public.kk_user_roles
  FOR ALL TO authenticated
  USING (public.kk_my_role() = 'he_thong')
  WITH CHECK (public.kk_my_role() = 'he_thong');

DROP POLICY IF EXISTS p_kk_user_roles_self_select ON public.kk_user_roles;
CREATE POLICY p_kk_user_roles_self_select ON public.kk_user_roles
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- ==== Bảng nghiệp vụ có thể có dòng chung (allow_shared = true) ====
DO $$
DECLARE
  t text;
  shared_tables text[] := ARRAY[
    'kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_import_meta'
  ];
BEGIN
  FOREACH t IN ARRAY shared_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_select ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_select ON public.%1$I FOR SELECT TO authenticated '
      'USING (public.kk_can_access_warehouse(warehouse_id, true))', t);

    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_write ON public.%1$I', t);
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_insert ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_insert ON public.%1$I FOR INSERT TO authenticated '
      'WITH CHECK (public.kk_my_role() IN (''he_thong'',''hoa_mau'',''laf'',''lvf'',''thu_mua'') '
      'AND public.kk_can_access_warehouse(warehouse_id, true))', t);

    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_update ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_update ON public.%1$I FOR UPDATE TO authenticated '
      'USING (public.kk_my_role() IN (''he_thong'',''hoa_mau'',''laf'',''lvf'',''thu_mua'') '
      'AND public.kk_can_access_warehouse(warehouse_id, true)) '
      'WITH CHECK (public.kk_my_role() IN (''he_thong'',''hoa_mau'',''laf'',''lvf'',''thu_mua'') '
      'AND public.kk_can_access_warehouse(warehouse_id, true))', t);

    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_he_thong_delete ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_he_thong_delete ON public.%1$I FOR DELETE TO authenticated '
      'USING (public.kk_my_role() = ''he_thong'')', t);
  END LOOP;
END $$;

-- Policy UPDATE riêng cho dinh_muc trên kk_bom (trigger kk_bom_guard_dinh_muc chặn cột cấm)
DROP POLICY IF EXISTS p_kk_bom_dinh_muc_update ON public.kk_bom;
CREATE POLICY p_kk_bom_dinh_muc_update ON public.kk_bom
  FOR UPDATE TO authenticated
  USING (
    public.kk_my_role() = 'dinh_muc'
    AND public.kk_can_access_warehouse(warehouse_id, true)
  )
  WITH CHECK (
    public.kk_my_role() = 'dinh_muc'
    AND public.kk_can_access_warehouse(warehouse_id, true)
  );

-- ==== Bảng bắt buộc theo kho cụ thể (allow_shared = false) ====
DO $$
DECLARE
  t text;
  wh_tables text[] := ARRAY[
    'kk_chemical_norm','kk_workshop_count','kk_material_issue'
  ];
BEGIN
  FOREACH t IN ARRAY wh_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_select ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_select ON public.%1$I FOR SELECT TO authenticated '
      'USING (public.kk_can_access_warehouse(warehouse_id, false))', t);

    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_write ON public.%1$I', t);
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_insert ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_insert ON public.%1$I FOR INSERT TO authenticated '
      'WITH CHECK (public.kk_my_role() IN (''he_thong'',''hoa_mau'',''laf'',''lvf'',''thu_mua'') '
      'AND public.kk_can_access_warehouse(warehouse_id, false))', t);

    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_update ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_update ON public.%1$I FOR UPDATE TO authenticated '
      'USING (public.kk_my_role() IN (''he_thong'',''hoa_mau'',''laf'',''lvf'',''thu_mua'') '
      'AND public.kk_can_access_warehouse(warehouse_id, false)) '
      'WITH CHECK (public.kk_my_role() IN (''he_thong'',''hoa_mau'',''laf'',''lvf'',''thu_mua'') '
      'AND public.kk_can_access_warehouse(warehouse_id, false))', t);

    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_he_thong_delete ON public.%1$I', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_he_thong_delete ON public.%1$I FOR DELETE TO authenticated '
      'USING (public.kk_my_role() = ''he_thong'')', t);
  END LOOP;
END $$;

-- ==== kk_migration_log: chỉ he_thong ====
DROP POLICY IF EXISTS p_kk_migration_log_he_thong_all ON public.kk_migration_log;
CREATE POLICY p_kk_migration_log_he_thong_all ON public.kk_migration_log
  FOR ALL TO authenticated
  USING (public.kk_my_role() = 'he_thong')
  WITH CHECK (public.kk_my_role() = 'he_thong');

-- ==== kk_audit_log: append-only, chỉ he_thong INSERT + SELECT ====
DROP POLICY IF EXISTS p_kk_audit_log_he_thong_select ON public.kk_audit_log;
CREATE POLICY p_kk_audit_log_he_thong_select ON public.kk_audit_log
  FOR SELECT TO authenticated
  USING (public.kk_my_role() = 'he_thong');

DROP POLICY IF EXISTS p_kk_audit_log_he_thong_insert ON public.kk_audit_log;
CREATE POLICY p_kk_audit_log_he_thong_insert ON public.kk_audit_log
  FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() = 'he_thong');

-- ----------------------------------------------------------------------------
-- 7. Realtime publication (chỉ gắn khi publication supabase_realtime tồn tại)
-- ----------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH t IN ARRAY ARRAY[
      'kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
      'kk_production_order','kk_product_mapping','kk_chemical_norm',
      'kk_import_meta','kk_workshop_count','kk_material_issue'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
      END IF;
    END LOOP;
  END IF;
END $$;

COMMIT;

-- ============================================================================
-- 8. CÂU SELECT KIỂM TRA SAU KHI CHẠY (chạy bằng role postgres)
-- ============================================================================
-- 8a. Bảng kk_* Wave 3 tồn tại (kỳ vọng: 14 dòng; nếu đã chạy Wave 4: 16 dòng)
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public' AND table_name LIKE 'kk\_%' ESCAPE '\'
ORDER BY table_name;

-- 8b. RLS bật + FORCE trên mọi bảng kk_* (tất cả rls_enabled = true, rls_forced = true)
SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname LIKE 'kk\_%' ESCAPE '\' AND c.relkind = 'r'
ORDER BY c.relname;

-- 8c. Số policy theo bảng
--     (Wave 3: 8 bảng shared = 4, kk_bom = 5, 3 bảng wh = 4, kk_user_roles = 2,
--      kk_migration_log = 1, kk_audit_log = 2)
SELECT schemaname, tablename, count(*) AS policy_count
FROM pg_policies
WHERE schemaname = 'public' AND tablename LIKE 'kk\_%' ESCAPE '\'
GROUP BY schemaname, tablename
ORDER BY tablename;

-- 8d. anon KHÔNG có quyền trên bảng kk_* (kỳ vọng: 0 dòng)
SELECT table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'anon' AND table_schema = 'public' AND table_name LIKE 'kk\_%' ESCAPE '\';

-- 8e. PUBLIC KHÔNG có quyền trên bảng kk_* (kỳ vọng: 0 dòng)
SELECT table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'PUBLIC' AND table_schema = 'public' AND table_name LIKE 'kk\_%' ESCAPE '\';

-- 8f. authenticated KHÔNG có UPDATE/DELETE/TRUNCATE trên kk_audit_log (kỳ vọng: chỉ INSERT, SELECT)
SELECT table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'authenticated' AND table_schema = 'public' AND table_name = 'kk_audit_log'
ORDER BY privilege_type;

-- 8g. Trigger đã gắn
SELECT event_object_table, trigger_name
FROM information_schema.triggers
WHERE trigger_schema = 'public' AND event_object_table LIKE 'kk\_%' ESCAPE '\'
ORDER BY event_object_table, trigger_name;

-- ============================================================================
-- 9. TẮT ĐĂNG KÝ CÔNG KHAI TRONG SUPABASE AUTH (bắt buộc làm tay)
-- ============================================================================
--   Dashboard -> Authentication -> Providers -> Email -> TẮT "Allow new users to sign up"
--   Dashboard -> Authentication -> Sign In / Providers -> TẮT "Allow anonymous sign-ins"
--   Kiểm tra lại bằng REST (kỳ vọng HTTP 422 / signup_disabled):
--     curl -sS -X POST "$SUPABASE_URL/auth/v1/signup" \
--       -H "apikey: $SUPABASE_ANON_KEY" -H "Content-Type: application/json" \
--       -d '{"email":"probe@example.com","password":"probe-123456"}'

-- ============================================================================
-- 10. SQL MẪU GÁN VAI TRÒ THEO UUID (chạy bằng role postgres, KHÔNG chạy từ client)
-- ============================================================================
-- Thay UUID thật từ Authentication -> Users.
--
-- INSERT INTO public.kk_user_roles (user_id, role, warehouse_ids, note) VALUES
--   ('00000000-0000-0000-0000-000000000001', 'he_thong', '{}', 'Quản trị hệ thống (toàn quyền 4 kho)'),
--   ('00000000-0000-0000-0000-000000000002', 'hoa_mau',  ARRAY['HOA_MAU_LAF','HOA_MAU_LVF'], 'Kho Hóa mẫu'),
--   ('00000000-0000-0000-0000-000000000003', 'laf',      ARRAY['LAF'], 'Kho xưởng LAF'),
--   ('00000000-0000-0000-0000-000000000004', 'lvf',      ARRAY['LVF'], 'Kho xưởng LVF'),
--   ('00000000-0000-0000-0000-000000000005', 'dinh_muc', ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'Nhóm định mức'),
--   ('00000000-0000-0000-0000-000000000006', 'thu_mua',  ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'Nhóm thu mua'),
--   ('00000000-0000-0000-0000-000000000007', 'viewer',   ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'Chỉ xem')
-- ON CONFLICT (user_id) DO UPDATE
--   SET role = EXCLUDED.role,
--       warehouse_ids = EXCLUDED.warehouse_ids,
--       note = EXCLUDED.note,
--       updated_at = now();

-- ============================================================================
-- 11. CÂU TEST RLS TỪNG VAI TRÒ + KẾT QUẢ KỲ VỌNG
--     Chạy trong transaction rồi ROLLBACK để không để lại dữ liệu rác.
-- ============================================================================
-- Test tự động đầy đủ có trong script kiểm thử cục bộ trên Postgres (xem báo cáo).
-- Mẫu chạy tay trên Supabase SQL Editor:
--   1) viewer: SELECT kk_workshop_count -> thấy kho được gán; INSERT/UPDATE/DELETE -> 42501 / 0 dòng.
--   2) dinh_muc: UPDATE kk_bom SET rate=2.0 -> UPDATE 1 (version +1);
--      UPDATE kk_bom SET material_code='HACK' -> ERROR 42501 kk_bom_guard_dinh_muc;
--      UPDATE kk_bom SET payload='{"x":1}' -> ERROR 42501 kk_bom_guard_dinh_muc.
--   3) laf (chỉ ['LAF']): SELECT kk_workshop_count WHERE warehouse_id='LVF' -> 0;
--      INSERT kk_workshop_count (warehouse_id='LVF') -> ERROR 42501.
--   4) anon: SELECT kk_material -> ERROR 42501 permission denied.
--   5) viewer tự nâng role: UPDATE kk_user_roles SET role='he_thong' -> UPDATE 0;
--      INSERT kk_user_roles -> ERROR 42501.
--   6) he_thong: UPDATE kk_audit_log / DELETE kk_audit_log -> ERROR 42501 permission denied.
--   7) Optimistic locking: UPDATE ... WHERE version=<cũ> -> UPDATE 0 (client ném ConflictError).
