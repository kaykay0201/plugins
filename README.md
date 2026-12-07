# SalBot Plugins

Agent Plugins kết nối AI với [Meta](plugins/meta), [KiotViet](plugins/kiotviet) và kho dữ liệu [SalBot Insights](plugins/insights) qua MCP.

Developer: **Toan Doan** — <toandev.95@gmail.com>

License: [MIT](LICENSE)

## Kho plugin

SalBot đọc danh sách plugin từ [marketplace.json](marketplace.json). Mỗi bản plugin là một GitHub release, kèm gói zip đã đóng sẵn để chạy chỉ với Node. Muốn phát hành, tăng `version` trong `plugin.json` và `package.json`, rồi chạy:

```sh
pnpm install
pnpm release <thư mục plugin>...
```

Script tạo release và ghi phiên bản, đường dẫn tải, sha256 vào `marketplace.json`; commit và push file này để SalBot thấy bản mới. Thêm `--dry-run` để chỉ đóng gói.
