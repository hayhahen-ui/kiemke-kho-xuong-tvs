# Checklist Go-Live — Kiểm kê kho xưởng TVS (Wave 3–5)

> **BLOCK MERGE / NO-GO** cho đến khi phụ trách dữ liệu ký xác nhận toàn bộ mục dưới đây.
> Nhãn bắt buộc trên màn hình kiểm kê và mọi file xuất:
> **"Tồn lý thuyết theo định mức × đơn dở dang — không chứng minh tồn sổ hay vật tư đã lĩnh thực tế"**

## 0. Bảo vệ dữ liệu đã phát hành & Điều kiện tiên quyết
- [ ] Repo `main` ở đúng commit đã duyệt (ghi SHA vào biên bản). **Không merge nhánh thử nghiệm trước khi duyệt.**
- [ ] **Quyền truy cập repo & lịch sử Git** *(lấy từ Devin PR #3)*: chủ repo chuyển repo public sang private; kiểm kê collaborator, fork, bản clone và lịch sử Git từng chứa dữ liệu; lập biên bản rà soát với chủ dữ liệu (lưu ý: RLS chỉ bảo vệ trong database).
- [ ] **Deployment cũ, preview & cache CDN**: giới hạn truy cập mọi deployment cũ/preview/cache CDN; dừng đồng bộ cũ trên máy quản trị.
- [ ] **Kiểm tra HTTP chưa đăng nhập**: gọi trực tiếp các đường dẫn JSON cũ và URL tĩnh từ phiên chưa đăng nhập; xác nhận nội dung trả về **không** chứa dữ liệu thật, kể cả khi SPA fallback trả HTTP `200`.
- [ ] **Đóng gói an toàn (`vite.config.js` + `.vercelignore`)**: file gốc `public/real-data-bundle.json` được giữ nguyên trên đĩa (không xóa theo luật bảo toàn), nhưng `publicDir: false` chặn Vite copy `public/` vào `dist/` và `server.fs.deny` chặn đọc trực tiếp `public/`, `private-data/`, `docs/archive/`, `.env*`, `*.log`. Chỉ deploy thư mục `dist/` sau khi xác nhận `test ! -e dist/real-data-bundle.json`.
  - Lưu ý: ở chế độ thiết bị, người dùng nạp file JSON/Excel thủ công thay vì tải `/real-data-bundle.json`.
- [ ] Xác nhận Supabase project chung (org `quetdoc`): **không** đụng bảng QuetDoc / Owly / flow; chỉ tạo bảng tiền tố `kk_*`. Lập danh sách bảng, quyền, hàm cũ, Auth, endpoint và ứng dụng phụ thuộc trước cutover.
- [ ] Chạy `supabase/supabase-kk-setup.sql` (Wave 3 — 14 bảng `kk_*`, RLS `ENABLE` + `FORCE`, `REVOKE ALL` từ `PUBLIC` / `anon`, `kk_workshop_count.qty >= 0`, `kk_bom.rate > 0` với `dinh_muc`).
- [ ] Chạy `supabase/supabase-kk-wave4-snapshots.sql` (Wave 4 — `kk_snapshots` + `kk_snapshot_counts` với `qty >= 0`, tổng 16 bảng `kk_*`, `kk_audit_log.reason`, `kk_set_snapshot_status` 4 tham số bắt buộc lý do).
- [ ] Chạy lại toàn bộ câu `SELECT` kiểm tra cuối hai file SQL:
  - 16 bảng `kk_*` tồn tại (`relrowsecurity = true`, `relforcerowsecurity = true`).
  - `anon` và `PUBLIC`: **0 dòng** quyền trên bảng `kk_*`.
  - `authenticated` trên `kk_audit_log`: chỉ `INSERT`, `SELECT` (không có `UPDATE`/`DELETE`/`TRUNCATE`).
  - `kk_snapshots` và `kk_snapshot_counts`: không có policy `DELETE`, không có quyền `DELETE`.
- [ ] Supabase Auth (thao tác tay trên Dashboard):
  - Tắt **Allow new users to sign up**.
  - Tắt **Allow anonymous sign-ins**.
  - Kiểm tra `POST $SUPABASE_URL/auth/v1/signup` trả HTTP `422` (`signup_disabled`).
- [ ] Không có `service_role` trong repo, frontend bundle hay Vercel env (`rg "service_role" src/ public/ scripts/` -> 0 kết quả key thật).
- [ ] **Chưa kiểm chứng trên Supabase thật** trước go-live: bắt buộc chạy lại bộ test RLS 7 vai, optimistic locking 2 phiên song song, PostgREST `range` 1000 / `max-rows`, và realtime/polling < 1 phút trên project staging/thật trước khi bật `VITE_KK_SCHEMA=true`.

## 1. Backup / restore Supabase đã test
- [ ] Bật daily backup / PITR trên Supabase Dashboard → Database → Backups.
- [ ] Chụp manual backup ngay trước go-live; ghi timestamp vào biên bản.
- [ ] Test restore trên project phụ/branch cách ly: đối chiếu `SELECT count(*)` từng bảng `kk_*` khớp trước backup.
- [ ] Ghi thời gian restore (mục tiêu < 30 phút).
- [ ] Giữ toàn bộ backup tối thiểu 30 ngày sau go-live (không xóa).

## 2. Tài khoản **7 nhóm vai trò** (khớp 7 vai trong `supabase-kk-setup.sql`)
*(Đã sửa lỗi River L44: tiêu đề cũ ghi "6 nhóm" nhưng liệt kê 7 vai.)*

Tạo user qua Dashboard (Authentication → Users → Add user) rồi gán vai trò bằng SQL mẫu mục 10 của `supabase/supabase-kk-setup.sql`.

| Nhóm | Vai trò (`kk_user_roles.role`) | SL tối thiểu | `warehouse_ids` mẫu |
|---|---|---|---|
| Quản trị hệ thống | `he_thong` | 2 | `'{}'` (toàn quyền 4 kho) |
| Hóa mẫu | `hoa_mau` | 2 | `ARRAY['HOA_MAU_LAF','HOA_MAU_LVF']` |
| Xưởng LAF | `laf` | 2 | `ARRAY['LAF']` |
| Xưởng LVF | `lvf` | 2 | `ARRAY['LVF']` |
| Định mức | `dinh_muc` | 2 | `ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF']` |
| Thu mua | `thu_mua` | 2 | `ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF']` |
| Chỉ xem | `viewer` | 2 | `ARRAY['HOA_MAU_LAF','HOA_MAU_LVF','LAF','LVF']` |

- [ ] Mỗi nhóm ≥ 2 tài khoản (dự phòng vận hành).
- [ ] Đăng nhập thử từng vai: xác nhận phạm vi kho và workspace đúng (`laf` không đọc/ghi được `LVF`, `HOA_MAU_*`).
- [ ] `viewer` thử ghi → nhận thông báo tiếng Việt "không có quyền ghi".
- [ ] `dinh_muc` thử sửa `material_code` / `unit` / `payload` trên `kk_bom` → bị trigger `kk_bom_guard_dinh_muc` chặn (`42501`); sửa `rate <= 0` → bị chặn (`22023`); sửa `rate > 0` / `received_warehouse_id` / `cong_doan` thành công và `version` tăng +1.
- [ ] Ghi `qty < 0` vào `kk_workshop_count` hoặc `kk_snapshot_counts` → bị `CHECK` chặn (`23514`).
- [ ] `he_thong` thử `UPDATE`/`DELETE` `kk_audit_log` → bị chặn (`42501`).
- [ ] Ghi danh sách `user_id` + `role` + `warehouse_ids` vào biên bản (KHÔNG ghi mật khẩu/token).

## 3. Di trú legacy (`workspace_records` → `kk_*`) và đối soát cutover
*(Bổ sung kiểm soát nghiêm ngặt từ Devin PR #3 trên nền P0-7/P0-8 insert-only của Anti)*
- [ ] Đóng băng toàn bộ người ghi vào `workspace_records` trước khi chạy.
- [ ] Kiểm đếm độc lập tổng số dòng `workspace_records` theo `workspace_id`, `entity_type`, kho và đơn vị → ghi `KK_EXPECTED_ROWS`.
- [ ] Giữ nguyên bảng legacy (tuyệt đối không xóa `workspace_records`).
- [ ] Chạy bằng tài khoản `he_thong` (không dùng `service_role`, không lưu session, không để lộ vào `VITE_*` / repo / log):
  ```sh
  KK_URL=... KK_PUBLIC_KEY=... KK_EMAIL=... KK_PASSWORD=... \
  KK_WORKSPACE=... KK_EXPECTED_ROWS=... KK_REQUIRE_PRISTINE=true \
  node scripts/migrate-legacy.mjs
  ```
- [ ] `migrateLegacy` kiểm tra đủ 4 lớp: (1) tổng dòng đọc được khớp `expectedTotalCount` (kèm exact count chống `max-rows < 1000`); (2) insert-only không ghi đè dữ liệu mới hơn (`requirePristine=true` chỉ cho lần cutover đầu vào bảng trống); (3) đọc lại bảng đích đối chiếu sâu `samePayload` từng dòng mới chèn; (4) đọc lại nguồn legacy không đổi trong lúc di trú.
- [ ] Chạy lại lần 2 (bỏ `KK_REQUIRE_PRISTINE=true`): phải trả `status: 'already-matched'`, `totalInserted: 0`.
- [ ] Nếu lỗi mạng / mất phản hồi / lệch payload / nguồn đổi: dừng, đọc lại hiện trạng trước khi thử tiếp.

## 4. Hướng dẫn 1 trang / nhóm
Mỗi nhóm 1 file `docs/huong-dan-<vai>.md` (tổng 7 file), gồm:
1. Cách đăng nhập (URL, email, quy trình đổi/cấp lại mật khẩu).
2. Việc được phép làm và kho phụ trách.
3. Việc bị chặn (`viewer` chỉ đọc; `dinh_muc` chỉ sửa 3 cột BOM với `rate > 0`; không âm `qty`; không thấy kho ngoài phạm vi; kỳ `locked` không ai sửa được số đếm kể cả `he_thong`).
4. Quy trình kỳ kiểm kê: tạo snapshot (`open`) → nhập/nạp số đếm → `he_thong` khóa kỳ (`locked`) **kèm lý do bắt buộc** → kiểm tra `kk_audit_log.reason` & `after.snapshot_counts_total` → xuất meta & Excel. Chỉ `he_thong` được mở khóa kèm lý do.
5. Nhãn bắt buộc nguyên văn:
   `Tồn lý thuyết theo định mức × đơn dở dang — không chứng minh tồn sổ hay vật tư đã lĩnh thực tế`
6. Kênh báo lỗi (chụp màn hình + thời gian + mã lỗi/bảng/khóa).

- [ ] Đủ 7 file hướng dẫn đã duyệt.
- [ ] In 1 bản / nhóm dán tại bàn làm việc.

## 5. Chạy song song Excel 1 tuần đối chiếu
- [ ] Tuần 1: vận hành app song song Excel gốc.
- [ ] Cuối mỗi ngày: đối chiếu app vs Excel theo từng mã vật tư / code màu / đơn vị tính / chỉ lệnh.
- [ ] Lập biên bản hàng ngày: ngày, người đối chiếu, số dòng khớp, số dòng lệch, nguyên nhân.
- [ ] Chỉ chuyển hẳn sang app khi 7 ngày liên tiếp lệch = 0 (hoặc mọi lệch đã giải trình và phê duyệt).
- [ ] Không xóa file Excel gốc tối thiểu 30 ngày sau go-live.

## 6. Đối chiếu từng mã / đơn vị / chỉ lệnh với nguồn gốc
- [ ] Đối chiếu từng `(material_code, materialColor, unit, po/stage)` với chứng từ/Excel gốc; **KHÔNG** dùng tiêu chí "4 kho > 0" để suy đoán tồn.
- [ ] Ghi rõ nguồn gốc: tên file, sheet, dòng, ngày chứng từ, người xác nhận.
- [ ] **Dòng hóa chất `SL = 0`**: giữ nguyên `0` hoặc giá trị gốc, không xóa, không tự điền. *(Lưu ý đối chiếu số liệu: brief đề cập 157 dòng hóa chất SL=0; quét trực tiếp `public/real-data-bundle.json` hiện có **783 dòng** `compactChemical` có `sourceQuantity === 0` — cần đối chiếu lại theo phạm vi sheet/kho trước khi chốt biên bản.)*
- [ ] **Dòng thực xuất trống PO**: giữ nguyên trống, **KHÔNG** tự điền `0`. *(Lưu ý đối chiếu số liệu: brief đề cập 467 dòng trống PO; quét trực tiếp `public/real-data-bundle.json` hiện có **481 dòng** `materialIssues` trống `po` — cần đối chiếu lại bản file nguồn mới nhất trước khi chốt biên bản.)*
- [ ] Dòng đếm gộp nhiều mã / không màu: giữ riêng từng biến thể bằng `row_uid` (UUID) và `sourceRowStt`, không gộp mất dữ liệu.

## 7. Lưu trữ 2 file `output/` Wave 1–2 (không xóa file)
- [x] Đã chuyển bằng `git mv` từ `output/` sang [`docs/archive/wave1-2/`](./archive/wave1-2/) (giữ nguyên tên và SHA-256 từng byte).
- [x] Đã thêm [`docs/archive/wave1-2/README.md`](./archive/wave1-2/README.md) ghi ngày, nhánh, lý do và checksum SHA-256.
- [ ] Không xóa hay chỉnh sửa nội dung 2 file archive.

## 8. Biên bản go-live
- [ ] Người duyệt: `___` | Ngày: `___` | Commit SHA: `___`
- [ ] Repo private / Git history / deployment cũ / CDN & HTTP chưa đăng nhập: `PASS / FAIL`
- [ ] `dist/real-data-bundle.json` không tồn tại sau `npm run build`: `PASS / FAIL`
- [ ] Backup timestamp: `___` | Restore test: `PASS / FAIL`
- [ ] Di trú `scripts/migrate-legacy.mjs` (lần 1 `migrated`, lần 2 `already-matched`): `PASS / FAIL`
- [ ] 7 nhóm tài khoản: `___` | 7 bản hướng dẫn: `___`
- [ ] Chạy song song Excel: từ `___` đến `___` | Số lệch cuối kỳ: `___`
- [ ] Đối chiếu dòng hóa chất `SL = 0` và dòng thực xuất trống PO (giữ nguyên gốc): `___`
- [ ] Kiểm thử RLS 7 vai + optimistic locking + snapshot lock (có lý do audit) trên Supabase thật: `PASS / FAIL`

