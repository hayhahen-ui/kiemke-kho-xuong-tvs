-- ============================================================================
-- supabase/supabase-kk-wave4-snapshots.sql
-- Wave 4 (Bản đối ứng Antigravity — vá đầy đủ P0-1, P0-4, P0-5, P0-6)
--   kk_snapshots + kk_snapshot_counts + khóa kỳ xuyên bảng + chống race condition
--
-- Idempotent. Chạy SAU supabase/supabase-kk-setup.sql.
-- KHÔNG chạy trên production khi chưa được người phụ trách duyệt.
--
-- Bản vá P0 so với 0b754ef:
--   - P0-1: kk_snapshots & kk_snapshot_counts kiểm tra workspace_id ∈ kk_my_workspaces()
--     (kể cả he_thong); cấm gắn count ws1 vào snapshot ws2.
--   - P0-4: kk_lock_snapshot / kk_unlock_snapshot (SECURITY INVOKER, FOR UPDATE)
--     + kk_bump_version kiểm version ở tầng DB (40001).
--   - P0-5: Trigger kk_live_counts_guard_locked_trg chặn INSERT/UPDATE/DELETE vào
--     kk_workshop_count VÀ kk_material_issue khi kỳ mới nhất của kho đang 'locked'
--     (mở khóa hoặc mở kỳ mới sau cutoff_at mới ghi tiếp được).
--   - P0-6: Chống ghi đồng thời lọt khóa kỳ bằng khóa thật của PostgreSQL:
--       * kk_snapshot_counts_guard_locked dùng SELECT ... FOR SHARE trên kk_snapshots
--         (xung đột trực tiếp với FOR UPDATE khi khóa kỳ -> zero race window!).
--       * kk_snapshots_guard_status & kk_live_counts_guard_locked dùng chung
--         pg_advisory_xact_lock(hashtextextended(ws || '|' || wh, 0)) (sắp tăng dần
--         chống deadlock) để tuần tự hóa khóa/mở kỳ với ghi số đếm live.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.kk_snapshots (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        text NOT NULL CHECK (btrim(workspace_id) <> ''),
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

CREATE TABLE IF NOT EXISTS public.kk_snapshot_counts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     text NOT NULL CHECK (btrim(workspace_id) <> ''),
  snapshot_id      uuid NOT NULL REFERENCES public.kk_snapshots(id) ON DELETE RESTRICT,
  warehouse_id     text NOT NULL CHECK (btrim(warehouse_id) <> ''),
  material_code    text NOT NULL,
  unit             text NOT NULL,
  normalized_color text NOT NULL DEFAULT '',
  row_uid          uuid NOT NULL DEFAULT gen_random_uuid(),
  qty              numeric CONSTRAINT kk_snapshot_counts_qty_nonneg_chk CHECK (qty IS NULL OR qty >= 0),
  base_qty         numeric,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  version          bigint NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, warehouse_id, material_code, unit, normalized_color, row_uid)
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.kk_snapshot_counts'::regclass
       AND conname = 'kk_snapshot_counts_qty_nonneg_chk'
  ) THEN
    ALTER TABLE public.kk_snapshot_counts
      ADD CONSTRAINT kk_snapshot_counts_qty_nonneg_chk CHECK (qty IS NULL OR qty >= 0);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS kk_snapshot_counts_rowuid_uidx
  ON public.kk_snapshot_counts (row_uid);
CREATE INDEX IF NOT EXISTS kk_snapshot_counts_snapshot_idx
  ON public.kk_snapshot_counts (snapshot_id);
CREATE INDEX IF NOT EXISTS kk_snapshots_ws_cutoff_idx
  ON public.kk_snapshots (workspace_id, cutoff_at DESC, created_at DESC);

-- ----------------------------------------------------------------------------
-- 1. Helpers (SECURITY DEFINER để đọc trạng thái khóa chính xác kể cả khi user
--    không có quyền đọc snapshot đó; không cho client lách khóa)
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

CREATE OR REPLACE FUNCTION public.kk_snapshot_workspace(p_snapshot_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT workspace_id FROM public.kk_snapshots WHERE id = p_snapshot_id;
$$;

-- P0-5: Kỳ mới nhất phủ (workspace_id, warehouse_id) có đang locked không?
CREATE OR REPLACE FUNCTION public.kk_is_warehouse_locked(
  p_workspace_id text,
  p_warehouse_id text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT s.status = 'locked'
      FROM public.kk_snapshots s
      WHERE s.workspace_id = p_workspace_id
        AND p_warehouse_id = ANY(s.warehouse_ids)
      ORDER BY s.cutoff_at DESC, s.created_at DESC, s.id DESC
      LIMIT 1
    ),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.kk_snapshot_status(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_snapshot_workspace(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.kk_is_warehouse_locked(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kk_snapshot_status(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_snapshot_workspace(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.kk_is_warehouse_locked(text, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Trigger P0-6: kk_snapshot_counts_guard_locked (dùng FOR SHARE thật!)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_snapshot_counts_guard_locked()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
  v_ws     text;
  v_whs    text[];
  v_old_st text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Khóa chia sẻ dòng snapshot -> nếu tx khác đang khóa kỳ (FOR UPDATE), tx này PHẢI CHỜ
    -- rồi đọc trạng thái MỚI NHẤT sau commit (zero race condition!)
    SELECT status, workspace_id, warehouse_ids
      INTO v_status, v_ws, v_whs
      FROM public.kk_snapshots
      WHERE id = NEW.snapshot_id
      FOR SHARE;

    IF v_status IS NULL THEN
      RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: snapshot không tồn tại (%)' , NEW.snapshot_id
        USING ERRCODE = '42501';
    END IF;
    IF v_ws IS DISTINCT FROM NEW.workspace_id THEN
      RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: workspace_id không khớp snapshot'
        USING ERRCODE = '42501';
    END IF;
    IF NOT (NEW.warehouse_id = ANY(v_whs)) THEN
      RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: kho % không thuộc kỳ snapshot (%)', NEW.warehouse_id, NEW.snapshot_id
        USING ERRCODE = '42501';
    END IF;
    IF v_status IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: kỳ đã khóa, không thêm được số đếm (snapshot_id=%)', NEW.snapshot_id
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    SELECT status INTO v_old_st
      FROM public.kk_snapshots
      WHERE id = OLD.snapshot_id
      FOR SHARE;
    IF v_old_st = 'locked' THEN
      RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: kỳ đã khóa, không xóa số đếm (snapshot_id=%)', OLD.snapshot_id
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE: cấm đổi định danh/reparent + FOR SHARE cả OLD.snapshot_id lẫn NEW.snapshot_id
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
     OR NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id THEN
    RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: id/workspace_id/warehouse_id/snapshot_id immutable'
      USING ERRCODE = '42501';
  END IF;

  SELECT status INTO v_old_st
    FROM public.kk_snapshots
    WHERE id = OLD.snapshot_id
    FOR SHARE;
  IF v_old_st = 'locked' THEN
    RAISE EXCEPTION 'kk_snapshot_counts_guard_locked: kỳ đã khóa, không sửa số đếm (snapshot_id=%)', OLD.snapshot_id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Trigger P0-5 + P0-6: chặn ghi bảng live kk_workshop_count / kk_material_issue
--    khi kỳ mới nhất của kho đang 'locked' (tuần tự hóa bằng advisory lock).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_live_counts_guard_locked()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ws text;
  v_wh text;
BEGIN
  v_ws := CASE TG_OP WHEN 'DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END;
  v_wh := CASE TG_OP WHEN 'DELETE' THEN OLD.warehouse_id ELSE NEW.warehouse_id END;

  -- Tuần tự hóa với kk_snapshots_guard_status (lock/unlock/new period)
  PERFORM pg_advisory_xact_lock(hashtextextended(v_ws || '|' || v_wh, 0));

  IF public.kk_is_warehouse_locked(v_ws, v_wh) THEN
    RAISE EXCEPTION 'kk_period_locked: kỳ kiểm kê hiện tại của kho % đang khóa, không thể ghi %', v_wh, TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Trigger bảo vệ & audit kk_snapshots (khóa advisory tăng dần chống deadlock)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kk_snapshots_guard_status()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_wh  text;
  v_whs text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'kk_snapshots_guard_status: kỳ mới phải ở trạng thái open'
        USING ERRCODE = '42501';
    END IF;
    SELECT array_agg(DISTINCT w ORDER BY w) INTO v_whs FROM unnest(NEW.warehouse_ids) AS w;
    FOREACH v_wh IN ARRAY COALESCE(v_whs, '{}') LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.workspace_id || '|' || v_wh, 0));
    END LOOP;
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

  -- Lấy advisory lock theo thứ tự tăng dần trên hợp OLD + NEW warehouse_ids
  SELECT array_agg(DISTINCT w ORDER BY w)
    INTO v_whs
    FROM unnest(COALESCE(OLD.warehouse_ids, '{}') || COALESCE(NEW.warehouse_ids, '{}')) AS w;
  FOREACH v_wh IN ARRAY COALESCE(v_whs, '{}') LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(OLD.workspace_id || '|' || v_wh, 0));
  END LOOP;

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
    RAISE EXCEPTION 'kk_snapshots_guard_status: kỳ đã khóa, cần mở khóa trước khi sửa thông tin kỳ'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

ALTER TABLE public.kk_audit_log
  ADD COLUMN IF NOT EXISTS reason text;

CREATE OR REPLACE FUNCTION public.kk_snapshots_audit_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reason text;
  v_count  bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.kk_audit_log (workspace_id, warehouse_id, actor, role, table_name, op, row_id, after, reason)
    VALUES (NEW.workspace_id, NULL, auth.uid(), public.kk_my_role(), 'kk_snapshots', 'insert', NEW.id, to_jsonb(NEW), nullif(btrim(current_setting('kk.status_reason', true)), ''));
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    v_reason := nullif(btrim(current_setting('kk.status_reason', true)), '');
    SELECT count(*) INTO v_count FROM public.kk_snapshot_counts WHERE snapshot_id = NEW.id;
    INSERT INTO public.kk_audit_log (workspace_id, warehouse_id, actor, role, table_name, op, row_id, before, after, reason)
    VALUES (
      NEW.workspace_id,
      NULL,
      auth.uid(),
      public.kk_my_role(),
      'kk_snapshots',
      CASE NEW.status WHEN 'locked' THEN 'lock' ELSE 'unlock' END,
      NEW.id,
      to_jsonb(OLD),
      to_jsonb(NEW) || jsonb_build_object('snapshot_counts_total', v_count),
      v_reason
    );
  END IF;
  RETURN NEW;
END $$;

-- Dọn chữ ký 3 tham số cũ nếu nâng cấp từ 813ca34
DROP FUNCTION IF EXISTS public.kk_set_snapshot_status(uuid, text, bigint);

-- P0-4 + P0-6: RPC khóa/mở kỳ nguyên tử (FOR UPDATE + expected_version + bắt buộc lý do audit + SECURITY INVOKER)
CREATE OR REPLACE FUNCTION public.kk_set_snapshot_status(
  p_snapshot_id      uuid,
  p_target_status    text,
  p_expected_version bigint,
  p_reason           text DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  status text,
  version bigint,
  period_code text,
  locked_by uuid,
  locked_at timestamptz,
  unlocked_by uuid,
  unlocked_at timestamptz
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_found_ver bigint;
  v_reason    text;
BEGIN
  IF p_target_status NOT IN ('open','locked') THEN
    RAISE EXCEPTION 'kk_set_snapshot_status: trạng thái không hợp lệ (%)' , p_target_status USING ERRCODE = '22023';
  END IF;
  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'kk_version_required: p_expected_version bắt buộc >= 1' USING ERRCODE = '40001';
  END IF;
  v_reason := nullif(btrim(p_reason), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'kk_reason_required: cần ghi lý do khóa hoặc mở kỳ' USING ERRCODE = '22023';
  END IF;

  SELECT s.version INTO v_found_ver
    FROM public.kk_snapshots s
    WHERE s.id = p_snapshot_id
    FOR UPDATE;

  IF v_found_ver IS NULL THEN
    RAISE EXCEPTION 'kk_not_found_or_denied: không tìm thấy kỳ kiểm kê hoặc không có quyền' USING ERRCODE = '42501';
  END IF;
  IF v_found_ver IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'kk_version_conflict: version hiện tại (%) khác expected_version (%)',
      v_found_ver, p_expected_version USING ERRCODE = '40001';
  END IF;

  PERFORM set_config('kk.expected_version', p_expected_version::text, true);
  PERFORM set_config('kk.status_reason', v_reason, true);
  RETURN QUERY
    UPDATE public.kk_snapshots s
       SET status = p_target_status
     WHERE s.id = p_snapshot_id AND s.version = p_expected_version
    RETURNING s.id, s.status, s.version, s.period_code, s.locked_by, s.locked_at, s.unlocked_by, s.unlocked_at;
  PERFORM set_config('kk.expected_version', '', true);
  PERFORM set_config('kk.status_reason', '', true);
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    EXECUTE 'ALTER FUNCTION public.kk_snapshot_counts_guard_locked() OWNER TO postgres';
    EXECUTE 'ALTER FUNCTION public.kk_live_counts_guard_locked() OWNER TO postgres';
    EXECUTE 'ALTER FUNCTION public.kk_snapshots_audit_status() OWNER TO postgres';
    EXECUTE 'ALTER FUNCTION public.kk_is_warehouse_locked(text, text) OWNER TO postgres';
    EXECUTE 'ALTER FUNCTION public.kk_snapshot_status(uuid) OWNER TO postgres';
    EXECUTE 'ALTER FUNCTION public.kk_snapshot_workspace(uuid) OWNER TO postgres';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.kk_snapshot_counts_guard_locked() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_live_counts_guard_locked() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_snapshots_guard_status() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_snapshots_audit_status() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kk_set_snapshot_status(uuid, text, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kk_set_snapshot_status(uuid, text, bigint, text) TO authenticated;

-- Gắn trigger lên kk_snapshot_counts, kk_snapshots và bảng live kk_workshop_count / kk_material_issue
DROP TRIGGER IF EXISTS kk_snapshot_counts_guard_locked_trg ON public.kk_snapshot_counts;
CREATE TRIGGER kk_snapshot_counts_guard_locked_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.kk_snapshot_counts
  FOR EACH ROW EXECUTE FUNCTION public.kk_snapshot_counts_guard_locked();

DROP TRIGGER IF EXISTS kk_bump_version_trg ON public.kk_snapshot_counts;
CREATE TRIGGER kk_bump_version_trg
  BEFORE UPDATE ON public.kk_snapshot_counts
  FOR EACH ROW EXECUTE FUNCTION public.kk_bump_version();

DROP TRIGGER IF EXISTS kk_live_counts_guard_locked_trg ON public.kk_workshop_count;
CREATE TRIGGER kk_live_counts_guard_locked_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.kk_workshop_count
  FOR EACH ROW EXECUTE FUNCTION public.kk_live_counts_guard_locked();

DROP TRIGGER IF EXISTS kk_live_counts_guard_locked_trg ON public.kk_material_issue;
CREATE TRIGGER kk_live_counts_guard_locked_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.kk_material_issue
  FOR EACH ROW EXECUTE FUNCTION public.kk_live_counts_guard_locked();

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
-- 5. RLS FORCE + thu hồi PUBLIC/anon + GRANT tối thiểu (KHÔNG cấp DELETE)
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
-- 6. Policies kk_snapshots & kk_snapshot_counts (P0-1 workspace + P0-2 vai/kho)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS p_kk_snapshots_select ON public.kk_snapshots;
CREATE POLICY p_kk_snapshots_select ON public.kk_snapshots
  FOR SELECT TO authenticated
  USING (
    public.kk_is_workspace_member(workspace_id)
    AND (
      public.kk_my_role() = 'he_thong'
      OR warehouse_ids && public.kk_my_warehouses()
    )
  );

DROP POLICY IF EXISTS p_kk_snapshots_insert ON public.kk_snapshots;
CREATE POLICY p_kk_snapshots_insert ON public.kk_snapshots
  FOR INSERT TO authenticated
  WITH CHECK (
    public.kk_is_workspace_member(workspace_id)
    AND public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua')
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
  USING (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id))
  WITH CHECK (public.kk_my_role() = 'he_thong' AND public.kk_is_workspace_member(workspace_id));

DROP POLICY IF EXISTS p_kk_snapshots_delete ON public.kk_snapshots;

DROP POLICY IF EXISTS p_kk_snapshot_counts_select ON public.kk_snapshot_counts;
CREATE POLICY p_kk_snapshot_counts_select ON public.kk_snapshot_counts
  FOR SELECT TO authenticated
  USING (public.kk_can_access_scope(workspace_id, warehouse_id, false));

DROP POLICY IF EXISTS p_kk_snapshot_counts_insert ON public.kk_snapshot_counts;
CREATE POLICY p_kk_snapshot_counts_insert ON public.kk_snapshot_counts
  FOR INSERT TO authenticated
  WITH CHECK (
    public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
    AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
    AND public.kk_role_owns_warehouse(warehouse_id)
    AND public.kk_snapshot_workspace(snapshot_id) = workspace_id
    AND public.kk_snapshot_status(snapshot_id) = 'open'
  );

DROP POLICY IF EXISTS p_kk_snapshot_counts_update ON public.kk_snapshot_counts;
CREATE POLICY p_kk_snapshot_counts_update ON public.kk_snapshot_counts
  FOR UPDATE TO authenticated
  USING (
    public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
    AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
    AND public.kk_role_owns_warehouse(warehouse_id)
    AND public.kk_snapshot_workspace(snapshot_id) = workspace_id
    AND public.kk_snapshot_status(snapshot_id) = 'open'
  )
  WITH CHECK (
    public.kk_my_role() IN ('he_thong','hoa_mau','laf','lvf')
    AND public.kk_can_access_scope(workspace_id, warehouse_id, false)
    AND public.kk_role_owns_warehouse(warehouse_id)
    AND public.kk_snapshot_workspace(snapshot_id) = workspace_id
    AND public.kk_snapshot_status(snapshot_id) = 'open'
  );

DROP POLICY IF EXISTS p_kk_snapshot_counts_delete ON public.kk_snapshot_counts;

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

SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname IN ('kk_snapshots','kk_snapshot_counts')
ORDER BY c.relname;
