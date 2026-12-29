-- ============================================================================
-- supabase/supabase-kk-perf-indexes.sql
-- Tối ưu truy vấn & polling cho bộ bảng kk_* (IDEMPOTENT, KHÔNG xóa dữ liệu,
-- KHÔNG nới lỏng RLS). An toàn khi chạy nhiều lần trên PostgreSQL/Supabase.
--
-- Giải quyết lỗi 57014 (statement timeout) trên kk_chemical_norm (28.732 dòng)
-- và kk_material_issue (6.753 dòng):
--   1. Index (workspace_id, id) cho phân trang keyset/range không phải Sort.
--   2. Index (workspace_id, updated_at DESC, version DESC) cho fingerprint O(1).
--   3. Index (workspace_id, warehouse_id, id) cho lọc theo kho trên bảng lớn.
--   4. RPC SECURITY INVOKER kk_workspace_fingerprint (tôn trọng RLS 100%).
-- ============================================================================

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'kk_material',
    'kk_bom',
    'kk_order',
    'kk_inventory',
    'kk_norm',
    'kk_production_order',
    'kk_product_mapping',
    'kk_chemical_norm',
    'kk_import_meta',
    'kk_workshop_count',
    'kk_material_issue'
  ] LOOP
    -- Phân trang ổn định theo id trong 1 workspace
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON public.%I (workspace_id, id)',
      t || '_ws_id_idx',
      t
    );
    -- Fingerprint nhẹ: MAX(updated_at), MAX(version) theo workspace
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON public.%I (workspace_id, updated_at DESC, version DESC)',
      t || '_ws_updated_ver_idx',
      t
    );
  END LOOP;

  -- Lọc phân trang theo kho cho các bảng nghiệp vụ nhiều dòng / theo kho
  FOREACH t IN ARRAY ARRAY[
    'kk_chemical_norm',
    'kk_material_issue',
    'kk_workshop_count',
    'kk_inventory',
    'kk_bom'
  ] LOOP
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON public.%I (workspace_id, warehouse_id, id)',
      t || '_ws_wh_id_idx',
      t
    );
  END LOOP;
END $$;

-- RPC chỉ đọc, SECURITY INVOKER (giữ nguyên toàn bộ RLS hiện hành, fail-closed).
-- Trả đúng 11 dòng metadata (< 1 KB) thay vì tải toàn bộ 36.669 dòng payload.
CREATE OR REPLACE FUNCTION public.kk_workspace_fingerprint(p_workspace_id text)
RETURNS TABLE (
  table_name     text,
  row_count      bigint,
  max_updated_at timestamptz,
  max_version    bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_table text;
BEGIN
  IF COALESCE(btrim(p_workspace_id), '') = '' THEN
    RETURN;
  END IF;

  FOREACH v_table IN ARRAY ARRAY[
    'kk_material',
    'kk_bom',
    'kk_order',
    'kk_inventory',
    'kk_norm',
    'kk_production_order',
    'kk_product_mapping',
    'kk_chemical_norm',
    'kk_import_meta',
    'kk_workshop_count',
    'kk_material_issue'
  ] LOOP
    IF v_table IN ('kk_chemical_norm', 'kk_material_issue') THEN
      -- Tránh quét COUNT(*) gọi hàm RLS 28.732 lần (từng tốn ~15.7s).
      -- Dùng index (workspace_id, updated_at DESC, version DESC) O(1) < 1ms.
      RETURN QUERY EXECUTE format(
        'WITH top_row AS ('
        '  SELECT updated_at, version FROM public.%I '
        '  WHERE workspace_id = $1 '
        '  ORDER BY updated_at DESC, version DESC LIMIT 1'
        ') '
        'SELECT %L::text, NULL::bigint, '
        '  (SELECT updated_at FROM top_row), '
        '  (SELECT version::bigint FROM top_row)',
        v_table,
        v_table
      ) USING p_workspace_id;
    ELSE
      RETURN QUERY EXECUTE format(
        'SELECT %L::text, count(*)::bigint, max(updated_at), max(version)::bigint '
        'FROM public.%I WHERE workspace_id = $1',
        v_table,
        v_table
      ) USING p_workspace_id;
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.kk_workspace_fingerprint(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kk_workspace_fingerprint(text) TO authenticated;
