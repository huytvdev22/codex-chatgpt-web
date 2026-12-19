import type { CodexRawRequestWire } from "./codex-raw-payload";
import type { HostSkillEntry, SelectedSkillEntry } from "../../../skills/types";

/**
 * Định danh chuẩn của công cụ, bảo toàn cả namespace và short name.
 */
export interface NormalizedToolIdentity {
  namespace?: string;
  name: string;
  qualifiedName: string;
}

/**
 * Công cụ kiểu function tiêu chuẩn (có raw JSON Schema parameters).
 * Lưu ý: rawParameters được bảo toàn đầy đủ để phục vụ cho ToolCallValidator,
 * không tự ý chuyển đổi hoặc thu gọn ở tầng canonical này.
 */
export interface NormalizedFunctionTool {
  kind: "function";
  identity: NormalizedToolIdentity;
  description: string;
  strict?: boolean;
  isToolSearch?: boolean;
  rawParameters: Record<string, unknown>;
}

/**
 * Công cụ tùy chỉnh (ví dụ apply_patch với freeform grammar).
 */
export interface NormalizedCustomTool {
  kind: "custom";
  identity: NormalizedToolIdentity;
  description: string;
  format?: unknown;
}

export type NormalizedTool = NormalizedFunctionTool | NormalizedCustomTool;

/**
 * Kết quả thực thi công cụ ở cuối turn (Trailing Tool Result).
 */
export interface NormalizedToolResult {
  callId: string;
  toolName?: string;
  /** Tóm tắt ngắn câu lệnh / đường dẫn mục tiêu từ tool_call tương ứng để tránh nhầm khi batch nhiều lệnh. */
  callSummary?: string;
  kind?: "function" | "custom";
  output: string;
}

/**
 * Lượt trao đổi trong hội thoại đã được chuẩn hóa.
 */
export interface NormalizedTurn {
  id?: string;
  role: "user" | "assistant" | "developer" | "tool";
  content: string;
  isUserText?: boolean;
  callId?: string;
  toolName?: string;
}

/**
 * Chính sách thực thi (Execution Policy) từ client.
 */
export interface NormalizedExecutionPolicy {
  parallelToolCalls: boolean;
  toolChoice?: unknown;
}

/**
 * Số lượng hình ảnh mặc định tối đa cho phép trong 1 lượt nhắn của Web adapter.
 */
export const DEFAULT_MAX_INPUT_IMAGES = 3;

/**
 * Đính kèm hình ảnh đã được chuẩn hóa (Canonical Image Attachment).
 */
export interface NormalizedImageAttachment {
  ref: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  buffer: Buffer;
  detail?: string;
}

/**
 * Đính kèm tệp văn bản nội bộ (vd: `conversation-history.txt` khi Branch in new chat quá dài).
 * Truyền in-memory qua `Buffer` tới Playwright `setInputFiles`, không ghi file rác ra đĩa.
 */
export interface NormalizedDocumentAttachment {
  name: string;
  mimeType: string;
  buffer: Buffer;
  kind?: "conversation_history";
  originalChars?: number;
}

/**
 * Phạm vi sandbox từ `<permissions instructions>` của Codex.
 */
export type NormalizedSandboxMode =
  | "danger-full-access"
  | "workspace-write"
  | "read-only";

/**
 * Cơ chế xin duyệt lệnh thực tế đang có hiệu lực trong phiên Codex.
 */
export type NormalizedApprovalMechanism =
  | "never"
  | "escalate_user"
  | "escalate_auto_review"
  | "granular_request_permissions"
  | "granular_blocked";

/**
 * Trạng thái quyền & cơ chế phê duyệt mới nhất được trích xuất từ Codex request.
 */
export interface NormalizedPermissionContext {
  sandboxMode: NormalizedSandboxMode;
  approvalMechanism: NormalizedApprovalMechanism;
  protectedReadOnlySubpaths?: string[];
  hasRequestPermissionsTool?: boolean;
}

/**
 * Đối tượng yêu cầu từ Codex đã được chuẩn hóa toàn diện (Canonical Boundary).
 * Đóng vai trò là đầu vào duy nhất cho các Prompt Builders và downstream adapters.
 */
export interface NormalizedCodexRequest {
  model: string;
  stream: boolean;
  threadId?: string;
  turnId?: string;
  systemInstructions?: string[];
  environmentContext?: string;
  permissionContext?: NormalizedPermissionContext;
  workspaceCwd?: string;
  developerInstructions?: string[];
  priorHistory: NormalizedTurn[];
  latestUserInstruction?: string;
  trailingToolResults: NormalizedToolResult[];
  tools: NormalizedTool[];
  activeCodingTools: NormalizedTool[];
  deferredNamespaces?: string[];
  executionPolicy: NormalizedExecutionPolicy;
  collaborationMode: "default" | "plan";
  rawSnapshot: CodexRawRequestWire;
  images?: NormalizedImageAttachment[];
  availableSkills?: HostSkillEntry[];
  selectedSkills?: SelectedSkillEntry[];
}

