import type { CodexParsedRequest } from "../../types";
import { buildWebConversationKey } from "../web/conversation/conversation-key";

/**
 * Tạo khóa định danh ổn định (SHA-256 hex) cho hội thoại Duck.ai theo `(provider, source)`,
 * giữ nguyên tab Launcher & `?chatID=` khi đổi model hoặc mức reasoning trong cùng provider.
 */
export function duckAiConversationKey(
  _parsed: CodexParsedRequest,
  rawConversationKey?: string,
): string | undefined {
  return buildWebConversationKey({
    provider: "duck-ai",
    source: rawConversationKey,
  });
}
