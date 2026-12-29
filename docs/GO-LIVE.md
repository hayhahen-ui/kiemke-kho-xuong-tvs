# TVS · Điều kiện mở vận hành

**BLOCK MERGE / NO-GO** cho đến khi phụ trách dữ liệu ký xác nhận các mục dưới đây. Phạm vi là kiểm kê theo kỳ, chưa có sổ chứng từ kho.

## Bảo vệ dữ liệu đã phát hành

1. Chủ repo chuyển repo public sang private, kiểm kê quyền cộng tác, fork, bản clone và lịch sử Git chứa dữ liệu. Rà soát sự cố với chủ dữ liệu, lưu bản sao có phân quyền. RLS chỉ áp dụng trong database.
2. Giới hạn truy cập tất cả deployment cũ, preview và cache CDN. Dừng bản đồng bộ cũ trên máy quản trị. Kiểm tra từ phiên chưa đăng nhập cả đường dẫn JSON cũ và URL tĩnh trực tiếp. Xác nhận nội dung trả về không chứa dữ liệu thật, kể cả khi SPA trả HTTP 200.
3. Bản mới giữ file gốc theo yêu cầu bảo toàn. Vite bỏ public khi build và chặn public, private-data, archive ở dev. Chỉ phát hành thư mục dist đã kiểm tra. Không phục vụ thư mục repo. Script đồng bộ chỉ tạo gói riêng trong private-data. Gói JSON dùng qua thao tác chọn file ở chế độ thiết bị.
4. Trên project chung quetdoc, lập danh sách bảng, quyền, hàm cũ, Auth, endpoint và ứng dụng phụ thuộc. Chặn truy cập trái phép tới đường legacy và bản phát hành cũ trước cutover. Sao lưu và diễn tập phục hồi ở môi trường cách ly. Chỉ thay đổi cấu hình chung sau khi các chủ ứng dụng duyệt.

## Kiểm thử cách ly

Dùng Node 22+, Docker và Supabase CLI. Tạo thư mục trống riêng tên tvs-isolated, chạy `supabase init` và `supabase start`. Cần Auth tự xác nhận tài khoản thử, PostgREST và PostgreSQL. Dùng dữ liệu tổng hợp. Từ gốc repo chạy:

```sh
npm ci
npm test
npm run build
docker exec -i supabase_db_tvs-isolated psql -U postgres -v ON_ERROR_STOP=1 < supabase/schema.sql
node scripts/verify-supabase.mjs
```

Đặt `KK_LOCAL_ANON_KEY` trong môi trường riêng cho bước cuối, lấy khóa anon của stack cục bộ. Bộ thử chỉ dùng API loopback và container nêu trên. Cài schema một lần trên namespace trống bằng chủ DB có BYPASSRLS. Giao dịch dừng nếu trùng tên. SQL lưu trữ trong docs/archive chỉ để tra cứu.

## Cấp quyền và kỳ

Quản trị viên tạo user trong Auth. Tạo UUID workspace riêng, gán user vào kk_members và tạo một kỳ hoạt động trong kk_periods. Ví dụ cho bản sao cách ly, thay UUID mẫu bằng UUID đã xác minh:

```sql
begin;
insert into public.kk_members(workspace_id,user_id,role)
values ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','he_thong');
insert into public.kk_periods(workspace_id,period_id)
values ('00000000-0000-4000-8000-000000000001','2026-12');
commit;
```

Đặt VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY bằng URL và khóa công khai. Đặt VITE_KK_WORKSPACE_ID khi một tài khoản có nhiều workspace. Kiểm tra chính sách đăng ký của project chung. Tài khoản mới cần được cấp quyền rõ ràng.

| Vai | Quyền ghi trong kỳ mở |
|---|---|
| he_thong | 11 nguồn, di trú, khóa và mở khóa kèm lý do |
| hoa_mau | Số đếm HOA_MAU_LAF và HOA_MAU_LVF, kiểm kê HOA_MAU |
| laf | Số đếm và kiểm kê LAF |
| lvf | Số đếm và kiểm kê LVF |
| dinh_muc | Chỉ rate dương của BOM có sẵn |
| thu_mua | Danh mục vật tư |
| viewer | Chỉ đọc |

Mọi thành viên đọc dữ liệu workspace của mình. Client chỉ đọc bảng và ghi qua kk_apply. Từng lượt ghi kiểm tra phiên bản kỳ và dòng trong một giao dịch. Dùng tài khoản he_thong cho file nhiều kho. Số đếm nhập bổ sung theo row_uid, số 0 phải nhập rõ. Nguồn thay thế giữ lại dòng hết hiệu lực. Khi có cảnh báo phiên bản, tải lại và đối chiếu trước khi nhập tiếp.

## Di trú và đối soát

1. Đóng băng người ghi legacy. Kiểm đếm độc lập theo workspace, loại, kho và đơn vị. Chốt tổng số dòng được phép đọc. Kiểm tra khả năng đọc của user ở cả hai hệ. Giữ nguyên nguồn. Nếu chưa có workspace_records, bỏ qua di trú và nhập nguồn được duyệt vào kỳ trống.
2. Dùng tài khoản he_thong, đặt biến môi trường riêng KK_URL, KK_PUBLIC_KEY, KK_EMAIL, KK_PASSWORD, KK_WORKSPACE, KK_PERIOD và KK_EXPECTED_ROWS (tổng dòng legacy của workspace). Chạy `node scripts/migrate-legacy.mjs`. Giữ thông tin đăng nhập ngoài repo, log và VITE_*.
3. Lần đầu chỉ insert vào kỳ trống. Đối chiếu số lượng mỗi loại và từng khóa, payload, đọc lại nguồn. Chạy lại phải báo already-matched. Trùng khóa sau chuẩn hóa, lỗi mạng, sai kỳ hoặc khác dữ liệu phải dừng và rà soát thủ công. Giao dịch có thể đã commit nếu mất phản hồi. Đọc lại trước khi thử tiếp.
4. Đối chiếu Excel với kết quả sau đăng nhập lại, gồm dòng không màu, số 0, BOM, WIP, từng kho và từng đơn vị. Chạy thử khối lượng thực đã ẩn danh, giới hạn request, thời gian transaction và kích thước snapshot. Giữ kết quả kiểm thử đồng thời và biên bản duyệt quyền.

## Chốt kỳ và phục hồi

Chọn **Chốt và khóa kỳ**, nhập lý do và kiểm tra kk_audit theo workspace, kỳ, revision. Snapshot ghi 11 nguồn đang hiệu lực, phiên bản và số dòng tại thời điểm khóa. Đối chiếu số đếm từ phiên thứ hai. Chỉ he_thong được mở lại kèm lý do. Mỗi lần khóa tạo snapshot mới. Để bắt đầu kỳ mới, quản trị viên chuyển kỳ đã khóa sang active=false và tạo kỳ mới trong cùng giao dịch quản trị. Kỳ mới bắt đầu trống.

Nếu có sai lệch, dừng nhập, cô lập deployment, lưu audit và bản sao hiện trạng, đối chiếu snapshot với nguồn đã chốt. Khôi phục vào môi trường riêng, thử lại đủ vai và đối soát rồi mới xin duyệt chuyển hướng. Giữ nguyên cả legacy lẫn dữ liệu phát sinh sau cutover.
