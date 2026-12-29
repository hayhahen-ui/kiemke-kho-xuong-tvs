-- ============================================================================
-- supabase/supabase-kk-setup.sql
-- Wave 3 (Bản đối ứng Antigravity — vá đầy đủ P0-1..P0-9 sau review GPT)
--   14 bảng kk_* + RLS FORCE theo CẢ workspace_ids VÀ warehouse_ids
--   + Ma trận quyền ghi/xóa RIÊNG BIỆT theo từng vai trong 7 vai trò
--   + DB-level optimistic locking (SQLSTATE 40001 + RPC kk_update_versioned)
--   + row_uid ổn định cho dòng đếm không màu & thực xuất
--
-- Idempotent: chạy lại nhiều lần không vỡ dữ liệu hay cấu trúc.
-- CHỈ chạy trên Supabase project đích sau khi người phụ trách duyệt.
-- KHÔNG chạy supabase/schema.sql cũ. KHÔNG đụng bảng QuetDoc / Owly / flow.
--
-- Kho thật trong repo (src/lib/model.js):
--   HOA_MAU_LAF, HOA_MAU_LVF, LAF, LVF  (plant: HOA_MAU, LAF, LVF)
--
-- Bản vá P0 so với 0b754ef:
--   - P0-1: kk_user_roles thêm workspace_ids text[] NOT NULL DEFAULT '{}';
--     MỌI policy trên 14 bảng kiểm tra workspace_id = ANY(kk_my_workspaces())
--     (kể cả he_thong — fail-closed, không lộ chéo workspace).
--   - P0-2: Tách bạch ma trận quyền ghi giữa hoa_mau/laf/lvf/thu_mua/dinh_muc
--     trên 11 bảng nghiệp vụ (không còn 4 vai cùng ghi 11 bảng). Không vai vận
--     hành nào có quyền DELETE. Chỉ role sở hữu kho mới ghi được kho đó
--     (hoa_mau -> HOA_MAU*, laf -> LAF, lvf -> LVF).
--   - P0-3: kk_bom_guard_dinh_muc chặn sửa id, created_at, workspace_id,
--     warehouse_id, entity_key, material_code, unit, payload.
--   - P0-4: kk_bump_version kiểm tra version Ở TẦNG DB:
--       (a) NEW.version <> OLD.version -> SQLSTATE 40001 (kk_version_conflict)
--       (b) Khi gọi qua PostgREST (request.headers có giá trị) mà không qua
--           RPC kk_update_versioned -> bắt buộc header x-kk-expected-version
--           khớp OLD.version, thiếu/sai -> SQLSTATE 40001.
--       (c) Cung cấp RPC SECURITY INVOKER kk_update_versioned (tôn trọng 100% RLS).
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Bảng vai trò người dùng (không lưu role/workspace trong JWT để thu hồi tức thời)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kk_user_roles (
  user_id       uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role          text NOT NULL CHECK (role IN ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua','viewer')),
  workspace_ids text[] NOT NULL DEFAULT '{}',
  warehouse_ids text[] NOT NULL DEFAULT '{}',
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Nâng cấp idempotent nếu bảng đã được tạo từ bản 0b754ef trước đó
ALTER TABLE public.kk_user_roles
  ADD COLUMN IF NOT EXISTS workspace_ids text[] NOT NULL DEFAULT '{}';

-- ----------------------------------------------------------------------------
-- 2. 11 bảng nghiệp vụ kk_* (+ kk_user_roles + kk_migration_log + kk_audit_log = 14)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kk_material (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id           text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
  warehouse_id  text NOT NULL DEFAULT '',
  entity_key    text NOT NULL,
  meta_key      text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version       bigint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key)
);

CREATE TABLE IF NOT EXISTS public.kk_workshop_count (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     text NOT NULL CHECK (btrim(workspace_id) <> ''),
  warehouse_id     text NOT NULL CHECK (btrim(warehouse_id) <> ''),
  entity_key       text NOT NULL,
  material_code    text NOT NULL,
  unit             text NOT NULL,
  normalized_color text NOT NULL DEFAULT '',
  row_uid          uuid NOT NULL DEFAULT gen_random_uuid(),
  qty              numeric CONSTRAINT kk_workshop_count_qty_nonneg_chk CHECK (qty IS NULL OR qty >= 0),
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  version          bigint NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, entity_key),
  UNIQUE (workspace_id, warehouse_id, material_code, unit, normalized_color, row_uid)
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.kk_workshop_count'::regclass
       AND conname = 'kk_workshop_count_qty_nonneg_chk'
  ) THEN
    ALTER TABLE public.kk_workshop_count
      ADD CONSTRAINT kk_workshop_count_qty_nonneg_chk CHECK (qty IS NULL OR qty >= 0);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS kk_workshop_count_rowuid_uidx
  ON public.kk_workshop_count (row_uid);

CREATE TABLE IF NOT EXISTS public.kk_material_issue (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     text NOT NULL CHECK (btrim(workspace_id) <> ''),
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

CREATE TABLE IF NOT EXISTS public.kk_migration_log (
  entity_type   text NOT NULL,
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
  source_count  bigint NOT NULL,
  target_count  bigint NOT NULL,
  done          boolean NOT NULL DEFAULT false,
  migrated_at   timestamptz,
  PRIMARY KEY (entity_type, workspace_id)
);

CREATE TABLE IF NOT EXISTS public.kk_audit_log (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL CHECK (btrim(workspace_id) <> ''),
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
-- 3. Helper functions (STABLE, SECURITY DEFINER SET search_path = public)
--    P0-1: Mọi kiểm tra scope đều bắt buộc workspace_id ∈ kk_my_workspaces()
--          (kể cả he_thong — fail-closed khi workspace_ids rỗng).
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

CREATE OR REPLACE FUNCTION public.kk_my_workspaces()
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(workspace_ids, '{}') FROM public.kk_user_roles WHERE user_id = auth.uid();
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

CREATE OR REPLACE FUNCTION public.kk_is_workspace_member(p_workspace_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.kk_my_role() IS NOT NULL
     AND COALESCE(btrim(p_workspace_id), '') <> ''
     AND p_workspace_id = ANY(public.kk_my_workspaces());
$$;

-- P0-2: Chốt phạm vi kho cứng theo tên vai trò (ngăn ghi nhầm ngay cả khi admin gán dư warehouse_ids)
CREATE OR REPLACE FUNCTION public.kk_role_owns_warehouse(p_warehouse_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE public.kk_my_role()
    WHEN 'he_thong' THEN true
    WHEN 'hoa_mau'  THEN p_warehouse_id IN ('HOA_MAU', 'HOA_MAU_LAF', 'HOA_MAU_LVF')
    WHEN 'laf'      THEN p_warehouse_id = 'LAF'
    WHEN 'lvf'      THEN p_warehouse_id = 'LVF'
    WHEN 'dinh_muc' THEN p_warehouse_id = ANY(public.kk_my_warehouses())
    WHEN 'thu_mua'  THEN p_warehouse_id = ANY(public.kk_my_warehouses())
    ELSE false
  END;
$$;

-- P0-1: Scope chuẩn = workspace membership + warehouse ownership
CREATE OR REPLACE FUNCTION public.kk_can_access_scope(
  p_workspace_id text,
  p_warehouse_id text,
  p_allow_shared boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN NOT public.kk_is_workspace_member(p_workspace_id) THEN false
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

-- Giữ hàm cũ nhưng fail-closed nếu thiếu workspace (chỉ dùng nội bộ/tương thích)
CREATE OR REPLACE FUNCTION public.kk_can_access_warehouse(p_warehouse_id text, p_allow_shared boolean DEFAULT false)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT false;
$$;

REVOKE ALL ON FUNCTION public.kk_my_role() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_my_workspaces() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_my_warehouses() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_is_workspace_member(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_role_owns_warehouse(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_can_access_scope(text, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_can_access_warehouse(text, boolean) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.kk_my_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_my_workspaces() TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_my_warehouses() TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_is_workspace_member(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_role_owns_warehouse(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_can_access_scope(text, text, boolean) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Triggers: P0-4 optimistic locking ở tầng DB + immutability + P0-3 BOM guard
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_bump_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_headers_raw text;
  v_rpc_ver     text;
  v_hdr_ver     text;
  v_expected    bigint;
BEGIN
  -- (a) Nếu body UPDATE gửi version khác OLD.version -> xung đột ngay (40001)
  IF NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'kk_version_conflict: version gửi (%) khác version hiện tại (%)',
      NEW.version, OLD.version
      USING ERRCODE = '40001';
  END IF;

  -- (b) Kiểm tra expected version từ RPC kk_update_versioned hoặc header PostgREST
  v_rpc_ver := nullif(current_setting('kk.expected_version', true), '');
  IF v_rpc_ver IS NOT NULL THEN
    BEGIN
      v_expected := v_rpc_ver::bigint;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'kk_version_conflict: kk.expected_version không hợp lệ'
        USING ERRCODE = '40001';
    END;
    IF v_expected IS DISTINCT FROM OLD.version THEN
      RAISE EXCEPTION 'kk_version_conflict: expected_version (%) khác version hiện tại (%)',
        v_expected, OLD.version
        USING ERRCODE = '40001';
    END IF;
  ELSE
    v_headers_raw := nullif(current_setting('request.headers', true), '');
    IF v_headers_raw IS NOT NULL THEN
      BEGIN
        v_hdr_ver := nullif(btrim(v_headers_raw::jsonb ->> 'x-kk-expected-version'), '');
      EXCEPTION WHEN others THEN
        v_hdr_ver := NULL;
      END;
      IF v_hdr_ver IS NULL THEN
        RAISE EXCEPTION 'kk_version_required: UPDATE qua PostgREST bắt buộc dùng RPC kk_update_versioned hoặc header x-kk-expected-version khớp version (%)',
          OLD.version
          USING ERRCODE = '40001';
      END IF;
      BEGIN
        v_expected := v_hdr_ver::bigint;
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'kk_version_conflict: header x-kk-expected-version không hợp lệ (%)' , v_hdr_ver
          USING ERRCODE = '40001';
      END;
      IF v_expected IS DISTINCT FROM OLD.version THEN
        RAISE EXCEPTION 'kk_version_conflict: header x-kk-expected-version (%) khác version hiện tại (%)',
          v_expected, OLD.version
          USING ERRCODE = '40001';
      END IF;
    END IF;
  END IF;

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

-- P0-3: dinh_muc KHÔNG sửa được id, created_at, workspace_id, warehouse_id, entity_key, material_code, unit, payload
-- (version do kk_bump_version kiểm tra riêng ở tầng DB với 40001)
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
    IF NEW.rate IS NULL OR NEW.rate <= 0 THEN
      RAISE EXCEPTION 'kk_bom_guard_dinh_muc: rate phải là số dương (> 0)'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- P0-4: RPC nguyên tử SECURITY INVOKER (tôn trọng 100% RLS + trigger + khóa dòng FOR UPDATE)
CREATE OR REPLACE FUNCTION public.kk_update_versioned(
  p_table            text,
  p_workspace_id     text,
  p_entity_key       text,
  p_expected_version bigint,
  p_patch            jsonb
)
RETURNS TABLE (id uuid, version bigint, entity_key text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_allowed_tables constant text[] := ARRAY[
    'kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_chemical_norm',
    'kk_import_meta','kk_workshop_count','kk_material_issue'
  ];
  v_cols text[];
  v_set_parts text[] := ARRAY[]::text[];
  v_col text;
  v_val jsonb;
  v_found_id uuid;
  v_found_ver bigint;
  v_sql text;
BEGIN
  IF NOT (p_table = ANY(v_allowed_tables)) THEN
    RAISE EXCEPTION 'kk_update_versioned: bảng không hợp lệ (%)' , p_table USING ERRCODE = '42501';
  END IF;
  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'kk_version_required: p_expected_version bắt buộc >= 1' USING ERRCODE = '40001';
  END IF;

  -- Danh sách cột được phép patch (không cho chạm id/workspace_id/warehouse_id/entity_key/created_at/version/updated_at)
  v_cols := CASE p_table
    WHEN 'kk_material'         THEN ARRAY['material_code','unit','payload']
    WHEN 'kk_bom'              THEN ARRAY['material_code','unit','rate','received_warehouse_id','cong_doan','payload']
    WHEN 'kk_order'            THEN ARRAY['order_code','payload']
    WHEN 'kk_inventory'        THEN ARRAY['material_code','unit','qty','payload']
    WHEN 'kk_norm'             THEN ARRAY['material_code','unit','payload']
    WHEN 'kk_production_order' THEN ARRAY['po_code','payload']
    WHEN 'kk_product_mapping'  THEN ARRAY['product_code','payload']
    WHEN 'kk_chemical_norm'    THEN ARRAY['chemical_code','unit','payload']
    WHEN 'kk_import_meta'      THEN ARRAY['meta_key','payload']
    WHEN 'kk_workshop_count'   THEN ARRAY['material_code','unit','normalized_color','qty','payload']
    WHEN 'kk_material_issue'   THEN ARRAY['po','stage','material_code','unit','normalized_color','issue_code','payload']
  END;

  -- Khóa dòng FOR UPDATE để chống ghi đè đồng thời
  EXECUTE format('SELECT t.id, t.version FROM public.%I t WHERE t.workspace_id = $1 AND t.entity_key = $2 FOR UPDATE', p_table)
    INTO v_found_id, v_found_ver
    USING p_workspace_id, p_entity_key;

  IF v_found_id IS NULL THEN
    RAISE EXCEPTION 'kk_not_found_or_denied: không tìm thấy dòng hoặc không có quyền cập nhật % khóa %', p_table, p_entity_key
      USING ERRCODE = '42501';
  END IF;
  IF v_found_ver IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'kk_version_conflict: version hiện tại (%) khác expected_version (%) ở % khóa %',
      v_found_ver, p_expected_version, p_table, p_entity_key
      USING ERRCODE = '40001';
  END IF;

  FOREACH v_col IN ARRAY v_cols LOOP
    IF p_patch ? v_col THEN
      v_val := p_patch -> v_col;
      IF jsonb_typeof(v_val) = 'null' THEN
        v_set_parts := array_append(v_set_parts, format('%I = NULL', v_col));
      ELSIF v_col = 'payload' THEN
        v_set_parts := array_append(v_set_parts, format('%I = ($1 -> %L)::jsonb', v_col, v_col));
      ELSIF v_col IN ('rate','qty') THEN
        v_set_parts := array_append(v_set_parts, format('%I = ($1 ->> %L)::numeric', v_col, v_col));
      ELSE
        v_set_parts := array_append(v_set_parts, format('%I = ($1 ->> %L)::text', v_col, v_col));
      END IF;
    END IF;
  END LOOP;

  IF array_length(v_set_parts, 1) IS NULL THEN
    RAISE EXCEPTION 'kk_update_versioned: không có cột hợp lệ để cập nhật' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('kk.expected_version', p_expected_version::text, true);

  v_sql := format(
    'UPDATE public.%I SET %s WHERE workspace_id = $2 AND entity_key = $3 AND version = $4 RETURNING id, version, entity_key',
    p_table,
    array_to_string(v_set_parts, ', ')
  );
  RETURN QUERY EXECUTE v_sql USING p_patch, p_workspace_id, p_entity_key, p_expected_version;

  PERFORM set_config('kk.expected_version', '', true);
END $$;

REVOKE ALL ON FUNCTION public.kk_bump_version() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_guard_warehouse_move() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_bom_guard_dinh_muc() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_update_versioned(text, text, text, bigint, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kk_update_versioned(text, text, text, bigint, jsonb) TO authenticated;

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
-- 5. RLS ENABLE + FORCE; REVOKE ALL PUBLIC/anon; GRANT tối thiểu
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

  FOREACH t IN ARRAY ARRAY[
    'kk_user_roles','kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_chemical_norm',
    'kk_import_meta','kk_workshop_count','kk_material_issue',
    'kk_migration_log'
  ] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated', t);
  END LOOP;

  GRANT SELECT, INSERT ON TABLE public.kk_audit_log TO authenticated;
END $$;

REVOKE ALL ON SEQUENCE public.kk_audit_log_id_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.kk_audit_log_id_seq TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. Policies RLS — P0-1 (workspace) + P0-2 (ma trận quyền ghi/xóa riêng từng vai)
-- ----------------------------------------------------------------------------
-- Dọn sạch policy cũ từ 0b754ef (nếu upgrade)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_chemical_norm',
    'kk_import_meta','kk_workshop_count','kk_material_issue'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_select ON public.%1$I', t);
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_write ON public.%1$I', t);
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_insert ON public.%1$I', t);
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_update ON public.%1$I', t);
    EXECUTE format('DROP POLICY IF EXISTS p_%1$s_he_thong_delete ON public.%1$I', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS p_kk_bom_dinh_muc_update ON public.kk_bom;

-- ==== kk_user_roles: self_select + he_thong chỉ quản lý user trong workspace của mình ====
DROP POLICY IF EXISTS p_kk_user_roles_he_thong_all ON public.kk_user_roles;
CREATE POLICY p_kk_user_roles_he_thong_all ON public.kk_user_roles
  FOR ALL TO authenticated
  USING (
    public.kk_my_role() = 'he_thong'
    AND array_length(workspace_ids, 1) >= 1
    AND workspace_ids <@ public.kk_my_workspaces()
  )
  WITH CHECK (
    public.kk_my_role() = 'he_thong'
    AND array_length(workspace_ids, 1) >= 1
    AND workspace_ids <@ public.kk_my_workspaces()
  );

DROP POLICY IF EXISTS p_kk_user_roles_self_select ON public.kk_user_roles;
CREATE POLICY p_kk_user_roles_self_select ON public.kk_user_roles
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- ==== SELECT & DELETE (chỉ he_thong đúng workspace được DELETE) ====
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'kk_material','kk_bom','kk_order','kk_inventory','kk_norm',
    'kk_production_order','kk_product_mapping','kk_import_meta'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY p_%1$s_select ON public.%1$I FOR SELECT TO authenticated '
      'USING (public.kk_can_access_scope(workspace_id, warehouse_id, true))', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_he_thong_delete ON public.%1$I FOR DELETE TO authenticated '
      'USING (public.kk_my_role() = ''he_thong'' AND public.kk_is_workspace_member(workspace_id))', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['kk_chemical_norm','kk_workshop_count','kk_material_issue'] LOOP
    EXECUTE format(
      'CREATE POLICY p_%1$s_select ON public.%1$I FOR SELECT TO authenticated '
      'USING (public.kk_can_access_scope(workspace_id, warehouse_id, false))', t);
    EXECUTE format(
      'CREATE POLICY p_%1$s_he_thong_delete ON public.%1$I FOR DELETE TO authenticated '
      'USING (public.kk_my_role() = ''he_thong'' AND public.kk_is_workspace_member(workspace_id))', t);
  END LOOP;
END $$;

-- ==== MA TRẬN GHI (INSERT/UPDATE) RIÊNG BIỆT CHO TỪNG BẢNG ====
-- 1) kk_material: he_thong, thu_mua
CREATE POLICY p_kk_material_insert ON public.kk_material FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));
CREATE POLICY p_kk_material_update ON public.kk_material FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true))
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));

-- 2) kk_bom: INSERT chỉ he_thong; UPDATE he_thong (đầy đủ) + dinh_muc (chỉ 3 cột qua trigger)
CREATE POLICY p_kk_bom_insert ON public.kk_bom FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id));
CREATE POLICY p_kk_bom_update ON public.kk_bom FOR UPDATE TO authenticated
  USING (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id))
  WITH CHECK (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id));
CREATE POLICY p_kk_bom_dinh_muc_update ON public.kk_bom FOR UPDATE TO authenticated
  USING (public.kk_my_role() = 'dinh_muc' AND public.kk_can_access_scope(workspace_id, warehouse_id, true))
  WITH CHECK (public.kk_my_role() = 'dinh_muc' AND public.kk_can_access_scope(workspace_id, warehouse_id, true));

-- 3) kk_order: he_thong, thu_mua
CREATE POLICY p_kk_order_insert ON public.kk_order FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));
CREATE POLICY p_kk_order_update ON public.kk_order FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true))
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));

-- 4) kk_inventory: he_thong, hoa_mau (HOA_MAU*), laf (LAF), lvf (LVF)
CREATE POLICY p_kk_inventory_insert ON public.kk_inventory FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));
CREATE POLICY p_kk_inventory_update ON public.kk_inventory FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
         AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
         AND public.kk_role_owns_warehouse(warehouse_id))
  WITH CHECK (public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));

-- 5) kk_norm (định mức BTP): he_thong, dinh_muc
CREATE POLICY p_kk_norm_insert ON public.kk_norm FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','dinh_muc') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));
CREATE POLICY p_kk_norm_update ON public.kk_norm FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','dinh_muc') AND public.kk_can_access_scope(workspace_id, warehouse_id, true))
  WITH CHECK (public.kk_my_role() IN ('he_thong','dinh_muc') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));

-- 6) kk_production_order: he_thong, thu_mua, laf (LAF/chung), lvf (LVF/chung)
CREATE POLICY p_kk_production_order_insert ON public.kk_production_order FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, true)
              AND (public.kk_my_role() IN ('he_thong','thu_mua') OR warehouse_id = '' OR public.kk_role_owns_warehouse(warehouse_id)));
CREATE POLICY p_kk_production_order_update ON public.kk_production_order FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','thu_mua','laf','lvf')
         AND public.kk_can_access_scope(workspace_id, warehouse_id, true)
         AND (public.kk_my_role() IN ('he_thong','thu_mua') OR warehouse_id = '' OR public.kk_role_owns_warehouse(warehouse_id)))
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, true)
              AND (public.kk_my_role() IN ('he_thong','thu_mua') OR warehouse_id = '' OR public.kk_role_owns_warehouse(warehouse_id)));

-- 7) kk_product_mapping: he_thong, dinh_muc, thu_mua
CREATE POLICY p_kk_product_mapping_insert ON public.kk_product_mapping FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','dinh_muc','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));
CREATE POLICY p_kk_product_mapping_update ON public.kk_product_mapping FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','dinh_muc','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true))
  WITH CHECK (public.kk_my_role() IN ('he_thong','dinh_muc','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));

-- 8) kk_chemical_norm: he_thong, hoa_mau (HOA_MAU_LAF/HOA_MAU_LVF), dinh_muc
CREATE POLICY p_kk_chemical_norm_insert ON public.kk_chemical_norm FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','hoa_mau','dinh_muc')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));
CREATE POLICY p_kk_chemical_norm_update ON public.kk_chemical_norm FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','hoa_mau','dinh_muc')
         AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
         AND public.kk_role_owns_warehouse(warehouse_id))
  WITH CHECK (public.kk_my_role() IN ('he_thong','hoa_mau','dinh_muc')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));

-- 9) kk_import_meta: he_thong, thu_mua
CREATE POLICY p_kk_import_meta_insert ON public.kk_import_meta FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));
CREATE POLICY p_kk_import_meta_update ON public.kk_import_meta FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true))
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua') AND public.kk_can_access_scope(workspace_id, warehouse_id, true));

-- 10) kk_workshop_count: he_thong, hoa_mau (HOA_MAU*), laf (LAF), lvf (LVF) — thu_mua CHỈ ĐỌC
CREATE POLICY p_kk_workshop_count_insert ON public.kk_workshop_count FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));
CREATE POLICY p_kk_workshop_count_update ON public.kk_workshop_count FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
         AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
         AND public.kk_role_owns_warehouse(warehouse_id))
  WITH CHECK (public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));

-- 11) kk_material_issue: he_thong, thu_mua, hoa_mau (HOA_MAU*), laf (LAF), lvf (LVF)
CREATE POLICY p_kk_material_issue_insert ON public.kk_material_issue FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua','hoa_mau','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));
CREATE POLICY p_kk_material_issue_update ON public.kk_material_issue FOR UPDATE TO authenticated
  USING (public.kk_my_role() IN ('he_thong','thu_mua','hoa_mau','laf','lvf')
         AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
         AND public.kk_role_owns_warehouse(warehouse_id))
  WITH CHECK (public.kk_my_role() IN ('he_thong','thu_mua','hoa_mau','laf','lvf')
              AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
              AND public.kk_role_owns_warehouse(warehouse_id));

-- ==== kk_migration_log: chỉ he_thong trong workspace của mình ====
DROP POLICY IF EXISTS p_kk_migration_log_he_thong_all ON public.kk_migration_log;
CREATE POLICY p_kk_migration_log_he_thong_all ON public.kk_migration_log
  FOR ALL TO authenticated
  USING (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id))
  WITH CHECK (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id));

-- ==== kk_audit_log: append-only, chỉ he_thong trong workspace của mình ====
DROP POLICY IF EXISTS p_kk_audit_log_he_thong_select ON public.kk_audit_log;
CREATE POLICY p_kk_audit_log_he_thong_select ON public.kk_audit_log
  FOR SELECT TO authenticated
  USING (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id));

DROP POLICY IF EXISTS p_kk_audit_log_he_thong_insert ON public.kk_audit_log;
CREATE POLICY p_kk_audit_log_he_thong_insert ON public.kk_audit_log
  FOR INSERT TO authenticated
  WITH CHECK (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id));

-- ----------------------------------------------------------------------------
-- 7. Realtime publication (chỉ khi supabase_realtime tồn tại)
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
-- 8. Kiểm tra cuối file + mẫu gán vai trò theo UUID (gồm workspace_ids)
-- ============================================================================
SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname LIKE 'kk\_%' ESCAPE '\' AND c.relkind = 'r'
ORDER BY c.relname;

SELECT table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee IN ('anon','PUBLIC') AND table_schema = 'public' AND table_name LIKE 'kk\_%' ESCAPE '\';

-- SQL mẫu gán 7 vai (chạy bằng postgres; thay UUID thật & workspace_id thật):
-- INSERT INTO public.kk_user_roles (user_id, role, workspace_ids, warehouse_ids, note) VALUES
--   ('00000000-0000-0000-0000-000000000001', 'he_thong', ARRAY['tvs-default'], '{}', 'Quản trị'),
--   ('00000000-0000-0000-0000-000000000002', 'hoa_mau',  ARRAY['tvs-default'], ARRAY['HOA_MAU_LAF','HOA_MAU_LVF'], 'Hóa mẫu'),
--   ('00000000-0000-0000-0000-000000000003', 'laf',      ARRAY['tvs-default'], ARRAY['LAF'], 'LAF'),
--   ('00000000-0000-0000-0000-000000000004', 'lvf',      ARRAY['tvs-default'], ARRAY['LVF'], 'LVF'),
--   ('00000000-0000-0000-0000-000000000005', 'dinh_muc', ARRAY['tvs-default'], ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'Định mức'),
--   ('00000000-0000-0000-0000-000000000006', 'thu_mua',  ARRAY['tvs-default'], ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'Thu mua'),
--   ('00000000-0000-0000-0000-000000000007', 'viewer',   ARRAY['tvs-default'], ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF'], 'Viewer')
-- ON CONFLICT (user_id) DO UPDATE
--   SET role = EXCLUDED.role,
--       workspace_ids = EXCLUDED.workspace_ids,
--       warehouse_ids = EXCLUDED.warehouse_ids,
--       note = EXCLUDED.note,
--       updated_at = now();
