# SalBot Insights

Kho dữ liệu cục bộ cho inbox, bài viết Fanpage và quảng cáo Meta. Plugin tự đọc Meta bằng token trong kết nối, lưu vào SQLite, tính báo cáo bằng SQL, để AI của phiên đánh giá hội thoại và gắn nhãn bài (có trích dẫn, gắn với đúng nội dung đã đọc), và áp luật bảo vệ ngân sách quảng cáo với nhật ký thao tác.

- **Inbox và bài viết:** cần Page access token. Đọc theo chu kỳ tiếp nối: liệt kê hội thoại, đọc tin của hội thoại có hoạt động mới kể từ lần trước, mỗi phản hồi Graph được lưu cùng mốc tiếp theo trong một transaction nên lượt dừng giữa chừng tiếp đúng chỗ.
- **Quảng cáo:** token User/System User có `ads_read` (`ads_management` để tạm dừng/mở lại). Đọc lại vài ngày gần nhất theo múi giờ tài khoản, gồm ad set, ngân sách, trạng thái, số dư và kết quả theo action.

Mỗi Page là một kết nối; các kết nối cùng tên kho dùng chung dữ liệu. Token chỉ nằm trong cấu hình kết nối, không vào kho hay kết quả tool. Kho nằm ở `INSIGHTS_DATA_DIR/<tên-kho>/` (trong SalBot là `PLUGIN_DATA`), giữ lại khi cập nhật plugin; `insights_delete` xóa dữ liệu một Page hoặc tài khoản.

Host MCP khác chạy `node dist/cli.js` với các biến trong `--help`, hoặc truyền chúng trong `--config FILE`. Cần Node ≥ 24.21 với SQLite ≥ 3.51.3. Phát triển: `pnpm install`, `pnpm check`, `pnpm build`.

Developer: **Toan Doan** · <toandev.95@gmail.com>
