import type { DiagnosticsEventCategory } from "./types";

export interface ClassifiedRuntimeDiagnosticError {
  category: Exclude<DiagnosticsEventCategory, "parse" | "loop_guard">;
  errorCode: string;
  errorMessage: string;
  stack?: string;
}

/**
 * Phân loại lỗi runtime (ngoài bước parse protocol) thành category & mã lỗi chuẩn
 * để hiển thị thống nhất trên Diagnostics UI. Trả về `null` với AbortError.
 */
export function classifyRuntimeDiagnosticError(
  error: unknown,
): ClassifiedRuntimeDiagnosticError | null {
  const errorName = error instanceof Error ? error.name : "";
  const errorMessage =
    error instanceof Error
      ? error.message || errorName || "Unknown error"
      : String(error || "Unknown error");
  const stack = error instanceof Error ? error.stack : undefined;
  const lower = errorMessage.toLowerCase();

  if (
    errorName === "AbortError" ||
    lower.includes("turn aborted") ||
    lower.includes("operation was aborted")
  ) {
    return null;
  }

  if (
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    /\b429\b/.test(lower)
  ) {
    return { category: "quota", errorCode: "RATE_LIMIT", errorMessage, stack };
  }

  if (
    lower.includes("insufficient_quota") ||
    lower.includes("quota exceeded") ||
    lower.includes("usage limit") ||
    lower.includes("daily limit") ||
    lower.includes("limit reached") ||
    lower.includes("limit resets") ||
    lower.includes("message limit") ||
    lower.includes("reached your limit") ||
    lower.includes("hit your limit") ||
    lower.includes("out of free messages") ||
    lower.includes("out of messages") ||
    lower.includes("đạt đến giới hạn") ||
    lower.includes("đã đạt giới hạn") ||
    lower.includes("hết hạn mức") ||
    lower.includes("hết lượt") ||
    lower.includes("hết tin nhắn") ||
    lower.includes("daily chat limit")
  ) {
    return {
      category: "quota",
      errorCode: "INSUFFICIENT_QUOTA",
      errorMessage,
      stack,
    };
  }

  if (errorName === "BrowserHardTimeoutError") {
    return {
      category: "browser",
      errorCode: "BROWSER_HARD_TIMEOUT",
      errorMessage,
      stack,
    };
  }

  if (errorName === "BrowserIdleTimeoutError") {
    return {
      category: "browser",
      errorCode: "BROWSER_IDLE_TIMEOUT",
      errorMessage,
      stack,
    };
  }

  if (errorName === "BrowserComposerBusyError") {
    return {
      category: "browser",
      errorCode: "BROWSER_COMPOSER_BUSY",
      errorMessage,
      stack,
    };
  }

  if (
    lower.includes("model picker") ||
    lower.includes("không thể chuyển sang model") ||
    lower.includes("capability")
  ) {
    return {
      category: "browser",
      errorCode: "MODEL_PICKER_ERROR",
      errorMessage,
      stack,
    };
  }

  if (
    errorName === "AiStudioAuthRequiredError" ||
    lower.includes("đăng nhập") ||
    lower.includes("login") ||
    lower.includes("session has expired") ||
    lower.includes("signed out") ||
    lower.includes("sign in") ||
    lower.includes("unauthenticated") ||
    lower.includes("cloudflare") ||
    lower.includes("permission denied") ||
    /\b403\b/.test(lower)
  ) {
    return {
      category: "browser",
      errorCode: "BROWSER_AUTH_REQUIRED",
      errorMessage,
      stack,
    };
  }

  if (
    lower.includes("model isn't available right now") ||
    lower.includes("service is unavailable") ||
    lower.includes("model is currently unavailable") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("model overloaded")
  ) {
    return {
      category: "bridge",
      errorCode: "MODEL_UNAVAILABLE",
      errorMessage,
      stack,
    };
  }

  if (
    lower.includes("safeguards flagged") ||
    lower.includes("safeguard flagged") ||
    lower.includes("reasoning_extraction") ||
    lower.includes("content_policy_violation")
  ) {
    return {
      category: "bridge",
      errorCode: "SAFEGUARD_BLOCKED",
      errorMessage,
      stack,
    };
  }

  if (
    lower.includes("cdp") ||
    lower.includes("playwright") ||
    lower.includes("target closed") ||
    lower.includes("browser") ||
    lower.includes("composer") ||
    lower.includes("submit") ||
    lower.includes("upload") ||
    lower.includes("locator") ||
    lower.includes("timeout")
  ) {
    return {
      category: "browser",
      errorCode: "BROWSER_EXECUTION_ERROR",
      errorMessage,
      stack,
    };
  }

  return {
    category: "bridge",
    errorCode: "RUNTIME_ERROR",
    errorMessage,
    stack,
  };
}
