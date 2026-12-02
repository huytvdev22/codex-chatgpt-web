const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Smoke test trên trình duyệt nhúng cho Duck.ai (`https://duck.ai/`).
 */
class DuckAiSmokeTester {
  async run({
    view,
    show,
    activateHomeSurface,
    waitForSurfaceReady,
    setState,
    logger,
    idleBrowserUrl,
    homeUrl,
  }) {
    show();
    activateHomeSurface();
    await waitForSurfaceReady();
    setState({ status: "testing", message: "Running Duck.ai smoke test..." });

    let currentUrl = view.webContents.getURL() || "";
    if (
      !currentUrl
      || currentUrl === idleBrowserUrl
      || currentUrl === "about:blank"
      || !currentUrl.includes("duck.ai")
    ) {
      await view.webContents.loadURL(homeUrl);
      currentUrl = view.webContents.getURL() || "";
    }

    const editorReady = await view.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const selectors = [
          'form textarea[aria-label="Ask anything privately"]',
          'form textarea[aria-label="Reply to Duck.ai"]',
          'form textarea',
        ];
        for (const selector of selectors) {
          const el = document.querySelector(selector);
          if (el) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return true;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return false;
    })()`, true);

    if (!editorReady) {
      throw new Error("Không tìm thấy ô nhập prompt của Duck.ai!");
    }

    const baselineCount = await view.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('h3')).filter((el) => (el.textContent || '').trim() === 'Duck.ai said').length`,
      true,
    ).catch(() => 0);

    const promptText = "Reply with exactly: CODEX WEB GPT READY";
    setState({ status: "testing", message: "Sending smoke test prompt to Duck.ai..." });

    view.webContents.focus();
    await view.webContents.executeJavaScript(`((text) => {
      const selectors = [
        'form textarea[aria-label="Ask anything privately"]',
        'form textarea[aria-label="Reply to Duck.ai"]',
        'form textarea',
      ];
      let composer = null;
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (el) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            composer = el;
            break;
          }
        }
      }
      if (!composer) return false;
      composer.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(composer, text);
      else composer.value = text;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })(${JSON.stringify(promptText)})`, true);

    await sleep(300);

    await view.webContents.executeJavaScript(`(() => {
      const selectors = [
        'form button[aria-label="Send"]',
        'form button[type="submit"][aria-label*="Send" i]',
        'form button[type="submit"]',
      ];
      for (const selector of selectors) {
        for (const btn of document.querySelectorAll(selector)) {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (!btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
            btn.click();
            return true;
          }
        }
      }
      return false;
    })()`, true);

    setState({ status: "testing", message: "Waiting for Duck.ai response..." });
    const deadline = Date.now() + 60_000;
    let passed = false;

    while (Date.now() < deadline) {
      const probe = await view.webContents.executeJavaScript(`((baseCount) => {
        const headings = Array.from(document.querySelectorAll('h3'))
          .filter((el) => (el.textContent || '').trim() === 'Duck.ai said');
        if (headings.length <= baseCount) return { ok: false };
        const lastHeading = headings[headings.length - 1];
        let container = lastHeading.parentElement;
        while (container && container.parentElement && container.parentElement.tagName !== 'MAIN') {
          const allH3 = Array.from(container.parentElement.querySelectorAll('h3'));
          const hasUser = allH3.some((h) => (h.textContent || '').trim() === 'You said');
          const count = allH3.filter((h) => (h.textContent || '').trim() === 'Duck.ai said').length;
          if (hasUser || count !== 1) break;
          container = container.parentElement;
        }
        const text = (container?.textContent || '');
        const stopVisible = Array.from(document.querySelectorAll('form button[aria-label*="Stop" i]'))
          .some((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          });
        if (!stopVisible && text.includes("CODEX WEB GPT READY")) return { ok: true };
        const err = document.querySelector('[role="alert"]');
        const errText = err ? (err.innerText || err.textContent || '').trim() : '';
        if (errText && /rate limit|daily limit|too many requests|something went wrong|error occurred/i.test(errText)) {
          return { ok: false, error: errText };
        }
        return { ok: false };
      })(${Number(baselineCount) || 0})`, true).catch(() => ({ ok: false }));

      if (probe?.error) {
        throw new Error(`Duck.ai từ chối yêu cầu: ${probe.error}`);
      }
      if (probe?.ok) {
        passed = true;
        break;
      }
      await sleep(500);
    }

    if (!passed) {
      throw new Error("Duck.ai smoke test không nhận được phản hồi 'CODEX WEB GPT READY' kịp thời. Vui lòng thử lại!");
    }

    logger?.info?.("smoke.duck_ai_completed");
    setState({ status: "ready", message: "Smoke test passed", authenticated: true });
    return { ok: true, effort: "low", response: "CODEX WEB GPT READY" };
  }
}

module.exports = { DuckAiSmokeTester };
