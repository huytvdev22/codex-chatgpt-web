# 194: Lỗi `Unsupported external Chrome login provider: claude` khi Import đăng nhập Claude

> **Trạng thái:** ✅ Đã Confirm  
> **Providers:** `claude`, `launcher`, `electron`  
> **Keywords:** `launcher:browser-external-login-complete`, `extract-chrome-session`, `CHROME_COOKIE_ROOT_DOMAINS_BY_PROVIDER`, `AUTO_SWITCH_PROVIDERS`, `state-store`

## ⚡ TL;DR
1. **Triệu chứng:** Bấm **Import** sau khi đăng nhập Claude qua Chrome ngoài báo lỗi `Unsupported external Chrome login provider: claude`.
2. **Nguyên nhân gốc rễ:** `CHROME_COOKIE_ROOT_DOMAINS_BY_PROVIDER` trong `src/chrome-session-extractor.ts` mới chỉ khai báo `ai-studio`, `gemini`, `chatgpt` nên `resolveChromeCookieRootDomains("claude")` ném lỗi; đồng thời `launcher/electron/infra/state-store.cjs` cũng thiếu `"claude"` trong `AUTO_SWITCH_PROVIDERS` và `cloneDefaultProviderProfiles()`.
3. **Cách sửa:** Bổ sung `"claude"` (`["claude.ai", "anthropic.com"]`), nhánh `isInteractiveExternalLoginUrl` và `probeExtractedPageSignedInDom` vào `src/chrome-session-extractor.ts`; thêm `"claude"` vào `AUTO_SWITCH_PROVIDERS` và `cloneDefaultProviderProfiles()` trong `launcher/electron/infra/state-store.cjs`.

## Thay đổi chính
- [src/chrome-session-extractor.ts](../../src/chrome-session-extractor.ts): Khai báo `claude` trong `CHROME_COOKIE_ROOT_DOMAINS_BY_PROVIDER`, xử lý auth/Cloudflare URL cho Claude và kiểm tra DOM `[data-testid="user-menu-button"]` / `[data-testid="chat-input"]` khi refresh session.
- [launcher/electron/infra/state-store.cjs](../../launcher/electron/infra/state-store.cjs): Thêm `"claude"` vào `AUTO_SWITCH_PROVIDERS` và `cloneDefaultProviderProfiles()`.
- [tests/chrome-session-extractor.test.ts](../../tests/chrome-session-extractor.test.ts), [launcher/tests/state.test.cjs](../../launcher/tests/state.test.cjs): Bổ sung test coverage cho `claude`.

## Kiểm chứng
- `bun test tests/chrome-session-extractor.test.ts tests/claude-model-provider.test.ts tests/claude-adapter-contract.test.ts`
- `node --test launcher/tests/state.test.cjs launcher/tests/browser-providers.test.cjs`
- `bun run build`
