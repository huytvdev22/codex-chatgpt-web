# 172: Đồng Bộ Tên Hiển Thị ("Vỏ") Sang `Codex Hub` (Giữ Nguyên Định Danh Lưu Trữ & Updater)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Phạm vi:** `launcher`, `ui`, `packaging`, `installer`, `cli`  
> **Keywords:** `Codex Hub`, `productName`, `displayName`, `install-launcher.sh`, `install-launcher.ps1`, `tray-controller`

## ⚡ TL;DR
1. **Triệu chứng:** Tên hiển thị ứng dụng bị phân mảnh giữa 3 tên (`Codex M365 Copilot`, `Codex Web GPT`, `codex-chatgpt-web`), không còn phản ánh đúng vai trò cầu nối đa AI và gây lệch tên binary trong `install-launcher.sh`/`.ps1`.
2. **Nguyên nhân gốc rễ:** Qua các đợt mở rộng adapter, mỗi lớp UI/tray/autostart/installer cập nhật không đồng nhất, trong khi việc đổi thẳng các định danh kỹ thuật (`userData`, `coreHome`, `artifactName`, `nsis.guid`) sẽ làm mất session đăng nhập và gãy Auto-Updater của người dùng cũ.
3. **Cách sửa:** Áp dụng chiến lược "Đổi vỏ, giữ lõi" thống nhất toàn bộ Tầng 1 sang **`Codex Hub`** (`Codex Hub DEV` cho profile dev), bổ sung dọn app macOS tên cũ trong [install-launcher.sh](../../scripts/install-launcher.sh), và giữ nguyên hoàn toàn Tầng 2 (`nsis.guid`, `appId`, `artifactName`, `userData`, `coreHome`, `browserPartition`, marker `config.toml`).

## Chi tiết thay đổi
- **Tầng 1 đã đổi sang `Codex Hub`:** [launcher/package.json](../../launcher/package.json) (`productName`, `description`), [profile.cjs](../../launcher/electron/infra/profile.cjs) (`displayName`), [index.html](../../launcher/index.html), [App.tsx](../../launcher/src/App.tsx), [i18n.ts](../../launcher/src/i18n.ts), [tray-controller.cjs](../../launcher/electron/app/tray-controller.cjs), [autostart.cjs](../../launcher/electron/app/autostart.cjs), [update-controller.cjs](../../launcher/electron/app/update-controller.cjs), [main.cjs](../../launcher/electron/main.cjs), [runtime-host.cjs](../../launcher/electron/runtime/runtime-host.cjs), [src/cli.ts](../../src/cli.ts), [.github/actions/release-build/action.yml](../../.github/actions/release-build/action.yml), [install-launcher.sh](../../scripts/install-launcher.sh), [install-launcher.ps1](../../scripts/install-launcher.ps1), [README.md](../../README.md), [tests/cli.test.ts](../../tests/cli.test.ts), và [packaging-contract.test.cjs](../../launcher/tests/packaging-contract.test.cjs).
- **Tầng 2 cố ý giữ nguyên:** `nsis.guid`, `appId` (`dev.codexm365.launcher`), `artifactName` (`codex-m365-copilot-${version}-...`), `userData`, `coreHome`, `browserPartition`, Windows AUMID (`dev.codexwebgpt.launcher`), Linux `.desktop` filename, và tên gói CLI/service `codex-chatgpt-web`.
