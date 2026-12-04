# 171: Chuẩn Hóa Kích Thước, Bo Cong Squircle và Biểu Tượng Trung Lập Cho Launcher Assets

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Phạm vi:** `launcher`, `assets`, `macos`, `windows`, `tray`  
> **Keywords:** `icon.png`, `icon.ico`, `trayTemplate.png`, `trayTemplate@2x.png`, `squircle`, `824x824`, `packaging-contract.test.cjs`

## ⚡ TL;DR
1. **Triệu chứng:** `launcher/assets/icon.png` cũ là ảnh vuông 1024×1024 không có kênh alpha (`hasAlpha: no`) khiến icon trên Dock macOS/Windows bị tràn viền vuông, kích thước to bất thường so với app native và mang hình logo ChatGPT đặc thù.
2. **Nguyên nhân gốc rễ:** Ảnh gốc vẽ đặc màu đen tràn mép không chừa lề trong suốt chuẩn Apple HIG (`824/1024`) và không cắt bo góc squircle; `icon.ico` cũng không có bo cong.
3. **Cách sửa:** Thiết kế lại biểu tượng trung lập (nhiều luồng hội tụ vào dấu nhắc `>_` trên nền tối `#0D111A`→`#132238`) và render lại bằng Apple Squircle (`n = 5`): [icon.png](../../launcher/assets/icon.png) (`1024×1024` RGBA, khối `824×824` có lề trong suốt `100px` + bóng đổ), [icon.ico](../../launcher/assets/icon.ico) (7 size `16..256` RGBA, squircle `92%`), cùng [trayTemplate.png](../../launcher/assets/trayTemplate.png) (`18×18`) / [trayTemplate@2x.png](../../launcher/assets/trayTemplate@2x.png) (`36×36`).

## Chi tiết thay đổi
- [launcher/assets/icon.png](../../launcher/assets/icon.png): PNG `1024×1024` RGBA (`hasAlpha: yes`), bo cong Apple squircle `824×824` chính giữa chuẩn macOS Dock kèm bóng đổ mềm và viền sáng nhẹ.
- [launcher/assets/icon.ico](../../launcher/assets/icon.ico): Multi-size PNG-in-ICO 32-bit RGBA (`16, 24, 32, 48, 64, 128, 256` px), nền trong suốt, squircle bo cong `92%` canvas.
- [launcher/assets/trayTemplate.png](../../launcher/assets/trayTemplate.png) & [launcher/assets/trayTemplate@2x.png](../../launcher/assets/trayTemplate@2x.png): Biểu tượng menu-bar macOS đồng bộ (khung squircle mảnh + `>_`, đen thuần `#000000` trên nền trong suốt).
- [launcher/tests/packaging-contract.test.cjs](../../launcher/tests/packaging-contract.test.cjs): Đồng bộ assertion của test CI/Release (dòng 199–229) để kiểm tra cả `.github/actions/release-build/action.yml` và runner `macos-26` + fallback `macos-15`.
