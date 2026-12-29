# Checklist Go-Live — Kiểm kê kho xưởng TVS (Wave 3–5)

> Nhãn bắt buộc trên màn hình kiểm kê và mọi file xuất:
> **"Tồn lý thuyết theo định mức × đơn dở dang — không chứng minh tồn sổ hay vật tư đã lĩnh thực tế"**

## 0. Điều kiện tiên quyết
- [ ] Repo `main` ở đúng commit đã duyệt (ghi SHA vào biên bản). **Không merge nhánh thử nghiệm trước khi duyệt.**
- [ ] Xác nhận Supabase project chung (org `quetdoc`): **không** đụng bảng QuetDoc / Owly / flow; chỉ tạo bảng tiền tố `kk_*`.
- [ ] Chạy `supabase/supabase-kk-setup.sql` (Wave 3 — 14 bảng `kk_*`, RLS `ENABLE` + `FORCE`, `REVOKE ALL` từ `PUBLIC` / `anon`).
- [ ] Chạy `supabase/supabase-kk-wave4-snapshots.sql` (Wave 4 — `kk_snapshots` + `kk_snapshot_counts`, tổng 16 bảng `kk_*`).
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
- [ ] **Chưa kiểm chứng trên Supabase thật** trước go-live: bắt buộc chạy lại bộ test RLS 7 vai, optimistic locking 2 phiên song song, PostgREST `range` 1000, và realtime/polling < 1 phút trên project staging/thật trước khi bật `VITE_KK_SCHEMA=true`.

## 1. Backup / restore Supabase đã test
- [ ] Bật daily backup / PITR trên Supabase Dashboard → Database → Backups.
- [ ] Chụp manual backup ngay trước go-live; ghi timestamp vào biên bản.
- [ ] Test restore trên project phụ/branch: đối chiếu `SELECT count(*)` từng bảng `kk_*` khớp trước backup.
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
- [ ] Đăng nhập thử từng vai: xác nhận phạm vi kho đúng (`laf` không đọc/ghi được `LVF`, `HOA_MAU_*`).
- [ ] `viewer` thử ghi → nhận thông báo tiếng Việt "không có quyền ghi".
- [ ] `dinh_muc` thử sửa `material_code` / `unit` / `payload` trên `kk_bom` → bị trigger `kk_bom_guard_dinh_muc` chặn (`42501`); sửa `rate` / `received_warehouse_id` / `cong_doan` thành công và `version` tăng +1.
- [ ] `he_thong` thử `UPDATE`/`DELETE` `kk_audit_log` → bị chặn (`42501`).
- [ ] Ghi danh sách `user_id` + `role` + `warehouse_ids` vào biên bản (KHÔNG ghi mật khẩu/token).

## 3. Hướng dẫn 1 trang / nhóm
Mỗi nhóm 1 file `docs/huong-dan-<vai>.md` (tổng 7 file), gồm:
1. Cách đăng nhập (URL, email, quy trình đổi/cấp lại mật khẩu).
2. Việc được phép làm và kho phụ trách.
3. Việc bị chặn (`viewer` chỉ đọc; `dinh_muc` chỉ sửa 3 cột BOM; không thấy kho ngoài phạm vi; kỳ `locked` không ai sửa được số đếm kể cả `he_thong`).
4. Quy trình kỳ kiểm kê: tạo snapshot (`open`) → nhập/nạp số đếm → `he_thong` khóa kỳ (`locked`) → xuất meta & Excel.
5. Nhãn bắt buộc nguyên văn:
   `Tồn lý thuyết theo định mức × đơn dở dang — không chứng minh tồn sổ hay vật tư đã lĩnh thực tế`
6. Kênh báo lỗi (chụp màn hình + thời gian + mã lỗi/bảng/khóa).

- [ ] Đủ 7 file hướng dẫn đã duyệt.
- [ ] In 1 bản / nhóm dán tại bàn làm việc.

## 4. Chạy song song Excel 1 tuần đối chiếu
- [ ] Tuần 1: vận hành app song song Excel gốc.
- [ ] Cuối mỗi ngày: đối chiếu app vs Excel theo từng mã vật tư / code màu / đơn vị tính / chỉ lệnh.
- [ ] Lập biên bản hàng ngày: ngày, người đối chiếu, số dòng khớp, số dòng lệch, nguyên nhân.
- [ ] Chỉ chuyển hẳn sang app khi 7 ngày liên tiếp lệch = 0 (hoặc mọi lệch đã giải trình và phê duyệt).
- [ ] Không xóa file Excel gốc tối thiểu 30 ngày sau go-live.

## 5. Đối chiếu từng mã / đơn vị / chỉ lệnh với nguồn gốc
- [ ] Đối chiếu từng `(material_code, materialColor, unit, po/stage)` với chứng từ/Excel gốc; **KHÔNG** dùng tiêu chí "4 kho > 0" để suy đoán tồn.
- [ ] Ghi rõ nguồn gốc: tên file, sheet, dòng, ngày chứng từ, người xác nhận.
- [ ] **Dòng hóa chất `SL = 0`**: giữ nguyên `0` hoặc giá trị gốc, không xóa, không tự điền. *(Lưu ý đối chiếu số liệu: brief đề cập 157 dòng hóa chất SL=0; quét trực tiếp `public/real-data-bundle.json` hiện có **783 dòng** `compactChemical` có `sourceQuantity === 0` — cần đối chiếu lại theo phạm vi sheet/kho trước khi chốt biên bản.)*
- [ ] **Dòng thực xuất trống PO**: giữ nguyên trống, **KHÔNG** tự điền `0`. *(Lưu ý đối chiếu số liệu: brief đề cập 467 dòng trống PO; quét trực tiếp `public/real-data-bundle.json` hiện có **481 dòng** `materialIssues` trống `po` — cần đối chiếu lại bản file nguồn mới nhất trước khi chốt biên bản.)*
- [ ] Dòng đếm gộp nhiều mã / không màu: giữ riêng từng biến thể bằng `row_uid`, không gộp mất dữ liệu.

## 6. Lưu trữ 2 file `output/` Wave 1–2 (không xóa file)
- [x] Đã chuyển bằng `git mv` từ `output/` sang [`docs/archive/wave1-2/`](./archive/wave1-2/) (giữ nguyên tên và SHA-256 từng byte).
- [x] Đã thêm [`docs/archive/wave1-2/README.md`](./archive/wave1-2/README.md) ghi ngày, nhánh, lý do và checksum SHA-256.
- [ ] Không xóa hay chỉnh sửa nội dung 2 file archive.

## 7. Biên bản go-live
- [ ] Người duyệt: `___` | Ngày: `___` | Commit SHA: `___`
- [ ] Backup timestamp: `___` | Restore test: `PASS / FAIL`
- [ ] 7 nhóm tài khoản: `___` | 7 bản hướng dẫn: `___`
- [ ] Chạy song song Excel: từ `___` đến `___` | Số lệch cuối kỳ: `___`
- [ ] Đối chiếu dòng hóa chất `SL = 0` và dòng thực xuất trống PO (giữ nguyên gốc): `___`
- [ ] Kiểm thử RLS 7 vai + optimistic locking + snapshot lock trên Supabase thật: `PASS / FAIL`
