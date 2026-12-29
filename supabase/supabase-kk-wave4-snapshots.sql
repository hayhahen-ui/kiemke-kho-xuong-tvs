-- ============================================================================
-- supabase/supabase-kk-wave4-snapshots.sql
-- Wave 4 (Bản đối ứng Antigravity): kk_snapshots + kk_snapshot_counts (khóa kỳ)
--
-- Idempotent. Chạy SAU supabase/supabase-kk-setup.sql.
-- KHÔNG chạy trên production khi chưa được người phụ trách duyệt.
--
-- Đã tích hợp sửa lỗi River F1 + F4 và vá thêm lỗi bảo mật biên phát hiện:
--   - L4: kk_snapshot_counts_guard_locked dùng CASE TG_OP (không COALESCE NEW/OLD)
--   - BỔ SUNG CRITICAL: trên UPDATE, kiểm tra CẢ OLD.snapshot_id VÀ NEW.snapshot_id
--     + cấm đổi snapshot_id/warehouse_id/workspace_id (chặn lách khóa bằng cách
--     chuyển dòng từ kỳ locked sang kỳ open!)
--   - L6 + P14: kk_snapshots_audit_status SECURITY DEFINER SET search_path = public
--     + an toàn đổi OWNER TO postgres nếu role tồn tại; không grant EXECUTE cho client
--   - L3 + L29 + sửa mâu thuẫn P4: snapshot luôn phải có >= 1 kho
--     (array_length(warehouse_ids, 1) >= 1), riêng he_thong được bypass kiểm tra
--     warehouse_ids <@ kk_my_warehouses() (kể cả khi user he_thong để '{}')
--   - L31: KHÔNG có policy DELETE trên kk_snapshots lẫn kk_snapshot_counts
--     và thu hồi quyền DELETE/TRUNCATE ở tầng GRANT
--   - BỔ SUNG: cấm sửa metadata kỳ khi OLD.status='locked' AND NEW.status='locked'
--     (phải mở khóa -> open trước, mỗi lần khóa/mở đều ghi kk_audit_log)
--   - BỔ SUNG: created_by/created_at ép từ auth.uid()/now() trên INSERT và bất biến
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Bảng kk_snapshots (mốc giờ chung 4 kho, cơ sở tính, nguồn, open/locked)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kk_snapshots (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        text NOT NULL,
  period_code         text NOT NULL,
  cutoff_at           timestamptz NOT NULL,
  warehouse_ids       text[] NOT NULL DEFAULT '{}' CHECK (array_length(warehouse_ids, 1) >= 1),
  base_qty_source     text NOT NULL CHECK (base_qty_source IN ('don','phat_lenh','da_linh','wip','mix')),
  base_qty_detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_files        jsonb NOT NULL DEFAULT '[]'::jsonb,
  import_batch        text,
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open','locked')),
  created_by          uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  locked_by           uuid,
  locked_at           timestamptz,
  unlocked_by         uuid,
  unlocked_at         timestamptz,
  version             bigint NOT NULL DEFAULT 1,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, period_code)
);

-- ----------------------------------------------------------------------------
-- 2. Bảng kk_snapshot_counts — số đếm thuộc kỳ, bất biến sau khi khóa
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kk_snapshot_counts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     text NOT NULL,
  snapshot_id      uuid NOT NULL REFERENCES public.kk_snapshots(id) ON DELETE RESTRICT,
  warehouse_id     text NOT NULL CHECK (btrim(warehouse_id) <> ''),
  material_code    text NOT NULL,
  unit             text NOT NULL,
  normalized_color text NOT NULL DEFAULT '',
  row_uid          uuid NOT NULL DEFAULT gen_random_uuid(),
  qty              numeric,
  base_qty         numeric,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  version          bigint NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, warehouse_id, material_code, unit, normalized_color, row_uid)
);
CREATE UNIQUE INDEX IF NOT EXISTS kk_snapshot_counts_rowuid_uidx
  ON public.kk_snapshot_counts (row_uid);
CREATE INDEX IF NOT EXISTS kk_snapshot_counts_snapshot_idx
  ON public.kk_snapshot_counts (snapshot_id);

-- ----------------------------------------------------------------------------
-- 3. Helper: trạng thái snapshot
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_snapshot_status(p_snapshot_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT status FROM public.kk_snapshots WHERE id = p_snapshot_id;
$$;
REVOKE ALL ON FUNCTION public.kk_snapshot_status(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kk_snapshot_status(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Triggers bảo vệ kk_snapshot_counts (chặn cả he_thong khi kỳ locked)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_snapshot_counts_guard_locked()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_st text;
  new_st text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    new_st := public.kk_snapshot_status(NEW.snapshot_id);
    IF new_st IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: kỳ không ở trạng thái open, không thêm được số đếm (snapshot_id=%)', NEW.snapshot_id
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    old_st := public.kk_snapshot_status(OLD.snapshot_id);
    IF old_st = 'locked' THEN
      RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: kỳ đã khóa, không xóa số đếm (snapshot_id=%)', OLD.snapshot_id
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE: kiểm tra bất biến định danh + kiểm tra CẢ OLD.snapshot_id lẫn NEW.snapshot_id
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
     OR NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id THEN
    RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: id/workspace_id/warehouse_id/snapshot_id immutable'
      USING ERRCODE = '42501';
  END IF;

  old_st := public.kk_snapshot_status(OLD.snapshot_id);
  new_st := public.kk_snapshot_status(NEW.snapshot_id);
  IF old_st = 'locked' OR new_st = 'locked' THEN
    RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: kỳ đã khóa, không sửa số đếm (snapshot_id=%)', OLD.snapshot_id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.kk_snapshot_counts_guard_locked() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS kk_snapshot_counts_guard_locked_trg ON public.kk_snapshot_counts;
CREATE TRIGGER kk_snapshot_counts_guard_locked_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.kk_snapshot_counts
  FOR EACH ROW EXECUTE FUNCTION public.kk_snapshot_counts_guard_locked();

DROP TRIGGER IF EXISTS kk_bump_version_trg ON public.kk_snapshot_counts;
CREATE TRIGGER kk_bump_version_trg
  BEFORE UPDATE ON public.kk_snapshot_counts
  FOR EACH ROW EXECUTE FUNCTION public.kk_bump_version();

-- ----------------------------------------------------------------------------
-- 5. Triggers bảo vệ & audit kk_snapshots
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_snapshots_guard_status()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'kk_snapshots_guard_status: kỳ mới phải ở trạng thái open'
        USING ERRCODE = '42501';
    END IF;
    NEW.created_by := auth.uid();
    NEW.created_at := now();
    NEW.locked_by := NULL;
    NEW.locked_at := NULL;
    NEW.unlocked_by := NULL;
    NEW.unlocked_at := NULL;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'kk_snapshots_guard_status: id/workspace_id/created_by/created_at immutable'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF public.kk_my_role() IS DISTINCT FROM 'he_thong' THEN
      RAISE EXCEPTION 'kk_snapshots_guard_status: chỉ he_thong được khóa/mở kỳ'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'locked' THEN
      NEW.locked_by := auth.uid();
      NEW.locked_at := now();
      NEW.unlocked_by := OLD.unlocked_by;
      NEW.unlocked_at := OLD.unlocked_at;
    ELSIF NEW.status = 'open' THEN
      NEW.unlocked_by := auth.uid();
      NEW.unlocked_at := now();
      NEW.locked_by := OLD.locked_by;
      NEW.locked_at := OLD.locked_at;
    END IF;
  ELSIF OLD.status = 'locked' THEN
    -- Cấm sửa metadata kỳ đang locked mà chưa mở khóa (mở khóa phải có audit)
    RAISE EXCEPTION 'kk_snapshots_guard_status: kỳ đã khóa, cần mở khóa trước khi sửa thông tin kỳ'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.kk_snapshots_audit_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.kk_audit_log (workspace_id, warehouse_id, actor, role, table_name, op, row_id, after)
    VALUES (NEW.workspace_id, NULL, auth.uid(), public.kk_my_role(), 'kk_snapshots', 'insert', NEW.id, to_jsonb(NEW));
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO public.kk_audit_log (workspace_id, warehouse_id, actor, role, table_name, op, row_id, before, after)
    VALUES (
      NEW.workspace_id,
      NULL,
      auth.uid(),
      public.kk_my_role(),
      'kk_snapshots',
      CASE NEW.status WHEN 'locked' THEN 'lock' ELSE 'unlock' END,
      NEW.id,
      to_jsonb(OLD),
      to_jsonb(NEW)
    );
  END IF;
  RETURN NEW;
END $$;

-- P14: đảm bảo owner là postgres (bỏ qua an toàn nếu chạy trên Postgres test không có role postgres)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    EXECUTE 'ALTER FUNCTION public.kk_snapshots_audit_status() OWNER TO postgres';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.kk_snapshots_guard_status() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_snapshots_audit_status() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS kk_snapshots_guard_status_trg ON public.kk_snapshots;
CREATE TRIGGER kk_snapshots_guard_status_trg
  BEFORE INSERT OR UPDATE ON public.kk_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.kk_snapshots_guard_status();

DROP TRIGGER IF EXISTS kk_bump_version_trg ON public.kk_snapshots;
CREATE TRIGGER kk_bump_version_trg
  BEFORE UPDATE ON public.kk_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.kk_bump_version();

DROP TRIGGER IF EXISTS kk_snapshots_audit_status_trg ON public.kk_snapshots;
CREATE TRIGGER kk_snapshots_audit_status_trg
  AFTER INSERT OR UPDATE ON public.kk_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.kk_snapshots_audit_status();

-- ----------------------------------------------------------------------------
-- 6. RLS FORCE + thu hồi PUBLIC/anon + GRANT tối thiểu (KHÔNG cấp DELETE)
-- ----------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['kk_snapshots','kk_snapshot_counts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO authenticated', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 7. Policies kk_snapshots & kk_snapshot_counts
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS p_kk_snapshots_select ON public.kk_snapshots;
CREATE POLICY p_kk_snapshots_select ON public.kk_snapshots
  FOR SELECT TO authenticated
  USING (
    public.kk_my_role() = 'he_thong'
    OR (
      public.kk_my_role() IS NOT NULL
      AND warehouse_ids && public.kk_my_warehouses()
    )
  );

DROP POLICY IF EXISTS p_kk_snapshots_insert ON public.kk_snapshots;
CREATE POLICY p_kk_snapshots_insert ON public.kk_snapshots
  FOR INSERT TO authenticated
  WITH CHECK (
    public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua')
    AND status = 'open'
    AND array_length(warehouse_ids, 1) >= 1
    AND (
      public.kk_my_role() = 'he_thong'
      OR warehouse_ids <@ public.kk_my_warehouses()
    )
  );

DROP POLICY IF EXISTS p_kk_snapshots_update ON public.kk_snapshots;
CREATE POLICY p_kk_snapshots_update ON public.kk_snapshots
  FOR UPDATE TO authenticated
  USING (public.kk_my_role() = 'he_thong')
  WITH CHECK (public.kk_my_role() = 'he_thong');

DROP POLICY IF EXISTS p_kk_snapshots_delete ON public.kk_snapshots;
-- Không tạo policy DELETE cho kk_snapshots.

DROP POLICY IF EXISTS p_kk_snapshot_counts_select ON public.kk_snapshot_counts;
CREATE POLICY p_kk_snapshot_counts_select ON public.kk_snapshot_counts
  FOR SELECT TO authenticated
  USING (public.kk_can_access_warehouse(warehouse_id, false));

DROP POLICY IF EXISTS p_kk_snapshot_counts_insert ON public.kk_snapshot_counts;
CREATE POLICY p_kk_snapshot_counts_insert ON public.kk_snapshot_counts
  FOR INSERT TO authenticated
  WITH CHECK (
    public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua')
    AND public.kk_can_access_warehouse(warehouse_id, false)
    AND public.kk_snapshot_status(snapshot_id) = 'open'
  );

DROP POLICY IF EXISTS p_kk_snapshot_counts_update ON public.kk_snapshot_counts;
CREATE POLICY p_kk_snapshot_counts_update ON public.kk_snapshot_counts
  FOR UPDATE TO authenticated
  USING (
    public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua')
    AND public.kk_can_access_warehouse(warehouse_id, false)
    AND public.kk_snapshot_status(snapshot_id) = 'open'
  )
  WITH CHECK (
    public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua')
    AND public.kk_can_access_warehouse(warehouse_id, false)
    AND public.kk_snapshot_status(snapshot_id) = 'open'
  );

-- L31: bỏ hẳn policy DELETE trên kk_snapshot_counts
DROP POLICY IF EXISTS p_kk_snapshot_counts_delete ON public.kk_snapshot_counts;

-- Realtime publication (tùy chọn khi chạy trên Supabase)
DO $$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH t IN ARRAY ARRAY['kk_snapshots','kk_snapshot_counts'] LOOP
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

-- Kiểm tra nhanh sau khi chạy
SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname IN ('kk_snapshots','kk_snapshot_counts')
ORDER BY c.relname;

SELECT table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'anon' AND table_schema = 'public'
  AND table_name IN ('kk_snapshots','kk_snapshot_counts');

SELECT tablename, count(*) AS policy_count
FROM pg_policies
WHERE schemaname = 'public' AND tablename IN ('kk_snapshots','kk_snapshot_counts')
GROUP BY tablename ORDER BY tablename;
