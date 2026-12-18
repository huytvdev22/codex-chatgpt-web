const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Smoke test trên trình duyệt nhúng cho Claude Web (`claude.ai`).
 */
class ClaudeSmokeTester {
  async run({
    view,
    show,
    activateHomeSurface,
    waitForSurfaceReady,
    setState,
    logger,
    idleBrowserUrl,
    homeUrl,
    probeAuthentication,
  }) {
    show();
    activateHomeSurface();
    await waitForSurfaceReady();
    setState({ status: "testing", message: "Running Claude smoke test..." });

    let currentUrl = view.webContents.getURL() || "";
    if (!currentUrl || currentUrl === idleBrowserUrl || currentUrl === "about:blank" || !currentUrl.includes("claude.ai")) {
      await view.webContents.loadURL(homeUrl);
      currentUrl = view.webContents.getURL() || "";
    }

    const authCheck = typeof probeAuthentication === "function"
      ? await probeAuthentication(view.webContents).catch(() => null)
      : null;
    if (authCheck && authCheck.authenticated === false) {
      throw new Error("Vui lòng đăng nhập vào Claude trước khi chạy kiểm tra!");
    }

    const editorReady = await view.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const editors = Array.from(document.querySelectorAll('[data-testid="chat-input"][contenteditable="true"], [data-testid="chat-input"][role="textbox"]'));
        const visible = editors.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (visible) return true;
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return false;
    })()`, true);

    if (!editorReady) {
      throw new Error("Không tìm thấy ô nhập prompt của Claude!");
    }

    const promptText = "Reply with exactly: CODEX WEB GPT READY";
    setState({ status: "testing", message: "Sending smoke test prompt to Claude..." });

    view.webContents.focus();
    await view.webContents.executeJavaScript(`((text) => {
      const editors = Array.from(document.querySelectorAll('[data-testid="chat-input"][contenteditable="true"], [data-testid="chat-input"][role="textbox"]'));
      const composer = editors.find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }) || editors[0];
      if (!composer) return false;
      composer.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(composer);
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand("delete", false, undefined);
      document.execCommand("insertText", false, text);
      composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })(${JSON.stringify(promptText)})`, true);

    await sleep(350);

    await view.webContents.executeJavaScript(`(() => {
      const selectors = [
        'button[data-testid="chat-input-send"]',
        'button[aria-label="Send message"]',
      ];
      for (const selector of selectors) {
        for (const btn of document.querySelectorAll(selector)) {
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (!btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
            btn.click();
            return true;
          }
        }
      }
      return false;
    })()`, true);

    setState({ status: "testing", message: "Waiting for Claude response..." });
    const deadline = Date.now() + 60_000;
    let passed = false;

    while (Date.now() < deadline) {
      const probe = await view.webContents.executeJavaScript(`(() => {
        const messages = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'));
        const last = messages[messages.length - 1];
        const text = last ? (last.textContent || "") : "";
        if (text.includes("CODEX WEB GPT READY")) return { ok: true };
        for (const alertEl of document.querySelectorAll('[data-testid="hub-composer-notices"], [data-testid="hub-turn-failure-announcer"], [role="alert"]')) {
          if (alertEl.closest('[data-testid="assistant-message"]')) continue;
          const r = alertEl.getBoundingClientRect();
          if (r.width <= 0 && r.height <= 0) continue;
          const alertText = (alertEl.innerText || alertEl.textContent || "").trim();
          if (alertText && /limit|error|expired|too many|overloaded|try again|safeguards?\s+flagged|reasoning_extraction/i.test(alertText)) {
            return { ok: false, error: alertText };
          }
        }
        return { ok: false };
      })()`, true).catch(() => ({ ok: false }));

      if (probe?.error) {
        throw new Error(`Claude từ chối yêu cầu: ${probe.error}`);
      }
      if (probe?.ok) {
        passed = true;
        break;
      }
      await sleep(500);
    }

    if (!passed) {
      throw new Error("Claude smoke test không nhận được phản hồi 'CODEX WEB GPT READY' kịp thời. Vui lòng thử lại!");
    }

    logger?.info?.("smoke.claude_completed");
    setState({ status: "ready", message: "Smoke test passed", authenticated: true });
    return { ok: true, effort: "medium", response: "CODEX WEB GPT READY" };
  }
}

module.exports = { ClaudeSmokeTester };
