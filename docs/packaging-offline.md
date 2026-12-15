## Đóng gói bản cài đặt Windows hoàn toàn Offline (`package:win:offline`)

Quy trình đóng gói mặc định (`bun run --cwd launcher package:win`) sẽ tải binary của Electron (`42.11.18`), bộ công cụ đóng gói NSIS/winCodeSign và kiểm tra metadata của các package runtime từ internet. Khi làm việc trong môi trường mạng hạn chế hoặc chặn kết nối ngoài, bạn có thể đóng gói hoàn toàn từ cache cục bộ.

### 1. Thay đổi trong mã nguồn

* **`scripts/build-runtime-bundle.ts`**: Tự động bổ sung cờ `--offline` cho lệnh `bun install --production --frozen-lockfile --ignore-scripts` khi phát hiện biến môi trường `BUN_OFFLINE=1` hoặc `npm_config_offline=true`.
* **`launcher/.env.offline`**: Khai báo các biến môi trường trỏ về thư mục cache cố định trên ổ `D:\` và bật chế độ offline cho Bun/npm:
  ```env
  ELECTRON_CACHE=D:\Tools\electron-cache\electron
  ELECTRON_BUILDER_CACHE=D:\Tools\electron-cache\electron-builder
  npm_config_offline=true
  BUN_OFFLINE=1

```

* **`launcher/package.json`**: Bổ sung script `package:win:offline` nạp trực tiếp file `.env.offline`:
```json
"package:win:offline": "bun --env-file=.env.offline run package:win"

```



### 2. Chuẩn bị Cache cố định (Chỉ thực hiện 1 lần khi có mạng)

Sau khi chạy thành công lệnh đóng gói online một lần, sao chép toàn bộ cache từ `%LOCALAPPDATA%` sang thư mục cố định trên ổ `D:\` để tránh bị hệ thống tự động dọn dẹp:

```powershell
New-Item -ItemType Directory -Force -Path "D:\Tools\electron-cache\electron", "D:\Tools\electron-cache\electron-builder"
Copy-Item "$env:LOCALAPPDATA\electron\Cache\*" "D:\Tools\electron-cache\electron\" -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item "$env:LOCALAPPDATA\electron-builder\Cache\*" "D:\Tools\electron-cache\electron-builder\" -Recurse -Force -ErrorAction SilentlyContinue

```

### 3. Lệnh build Offline

Từ các lần sau, chạy trực tiếp lệnh sau mà không cần kết nối internet hay cấu hình proxy:

```powershell
bun run --cwd launcher package:win:offline

```

> **Lưu ý:** Khi nâng cấp phiên bản `electron` hoặc thay đổi dependencies trong `package.json`, cần chạy lại bản build có mạng một lần và cập nhật lại thư mục `D:\Tools\electron-cache`.
