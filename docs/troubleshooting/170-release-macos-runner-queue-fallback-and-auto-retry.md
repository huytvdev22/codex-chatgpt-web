# 170: Job Build macOS ARM64 (`macos-15`) Kẹt Queue Runner Khi Chạy Workflow Release

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Phạm vi:** `ci/cd`, `macos`, `release`, `github-actions`  
> **Keywords:** `macos-26`, `macos-15`, `release.yml`, `release-watchdog.yml`, `release-build`, `rerun-failed-jobs`, `runner-acquisition`

## ⚡ TL;DR
1. **Triệu chứng:** Khi push tag release (`v6.18.2`, run `47257488147`), 4 job còn lại (`macos-15-intel`, `ubuntu-latest`, `ubuntu-24.04-arm`, `windows-latest`) đều pass nhanh, nhưng riêng `build (macos-15, codex-chatgpt-web-darwin-arm64.tar.gz)` kẹt ở `Waiting for a hosted runner to come online` rồi `cancelled` với `steps: []`, làm `publish` bị `skipped` và phải canh bấm rerun thủ công.
2. **Nguyên nhân gốc rễ:** Pool runner `macos-15` của GitHub Actions thường xuyên quá tải/nghẽn slot Apple Silicon trong giờ cao điểm, trong khi [release.yml](../../.github/workflows/release.yml) chỉ ghim cứng `macos-15` và không có cơ chế fallback hoặc tự động retry riêng cho lỗi cấp phát runner.
3. **Cách sửa:** Tách bước build thành composite action [.github/actions/release-build/action.yml](../../.github/actions/release-build/action.yml), chuyển primary runner `darwin-arm64` sang `macos-26`, bổ sung job `check_fallback` + `build_macos_fallback` (`macos-15`) ngay trong [release.yml](../../.github/workflows/release.yml) khi chỉ riêng `macos-26` fail với `0` step, và thêm workflow [.github/workflows/release-watchdog.yml](../../.github/workflows/release-watchdog.yml) tự gọi `rerun-failed-jobs` (tối đa 4 attempts) nếu vẫn kẹt lỗi cấp phát runner.

## Chi tiết thay đổi
- [.github/actions/release-build/action.yml](../../.github/actions/release-build/action.yml): Gom toàn bộ bước setup Bun, cài dependency, `verify`, `app:package`, `app:smoke`, kiểm tra chữ ký macOS và upload artifact để dùng chung giữa `build` và `build_macos_fallback`.
- [.github/workflows/release.yml](../../.github/workflows/release.yml): Đổi `macos-15` thành `macos-26`; thêm `check_fallback` (`ubuntu-latest`) và `build_macos_fallback` (`macos-15`) qua [.github/scripts/release-runner-recovery.mjs](../../.github/scripts/release-runner-recovery.mjs); cập nhật điều kiện `publish` nhận đủ artifact từ cả hai nhánh.
- [.github/workflows/release-watchdog.yml](../../.github/workflows/release-watchdog.yml): Lắng nghe `workflow_run` của `Release`, chỉ tự động `rerun-failed-jobs` khi workflow `failure` và mọi job fail đều có `0` step (lỗi không lấy được runner), bỏ qua khi `cancelled` hoặc fail sau khi đã chạy code.
- [.github/actionlint.yaml](../../.github/actionlint.yaml) & [scripts/check-version.ts](../../scripts/check-version.ts): Bổ sung ignore `label "macos-26" is unknown` cho `actionlint v1.7.7` và đồng bộ kiểm tra pin `bun-version` across composite action / 3 jobs.
- [tests/release-runner-recovery.test.ts](../../tests/release-runner-recovery.test.ts): Bổ sung unit test cho logic quyết định `check_fallback` và `watchdog-retry`.
