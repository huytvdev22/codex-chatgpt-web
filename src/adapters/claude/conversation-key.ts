import type { CodexParsedRequest } from "../../types";
import { buildWebConversationKey } from "../web/conversation/conversation-key";

/**
 * Tạo khóa định danh ổn định (SHA-256 hex) cho hội thoại Claude Web theo `(provider, source)`,
 * giữ nguyên tab Launcher & link chat khi đổi model hoặc mức effort trong cùng provider.
 */
export function claudeConversationKey(
  _parsed: CodexParsedRequest,
  rawConversationKey?: string,
): string | undefined {
  return buildWebConversationKey({
    provider: "claude",
    source: rawConversationKey,
  });
}
