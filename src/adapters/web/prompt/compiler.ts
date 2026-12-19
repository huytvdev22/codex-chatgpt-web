
import type { CodexParsedRequest } from "../../../types";
import type {
  NormalizedCodexRequest,
  NormalizedDocumentAttachment,
  NormalizedPermissionContext,
  NormalizedTool,
} from "../normalization/canonical-types";
import {
  APPROVAL_REJECTED_HINT,
  PLAN_MODE_PROMPT,
  IMPLEMENT_PLAN_PROMPT,
  SANDBOX_AUTO_REVIEW_ESCALATION_HINT,
  SANDBOX_BLOCKED_NO_ESCALATION_HINT,
  SANDBOX_ESCALATION_HINT,
  SANDBOX_REQUEST_PERMISSIONS_HINT,
  TOOL_REMINDER_PROMPT,
  buildApplyPatchErrorRecoveryHint,
  buildBridgeRefreshCard,
  buildStructuredJsonOutputProtocol,
  buildUnifiedToolProtocol,
  UNIFIED_TOOL_PROTOCOL as UNIFIED_TOOL_PROTOCOL_TEMPLATE,
  MINIMAL_TOOL_PROTOCOL as MINIMAL_TOOL_PROTOCOL_TEMPLATE,
  SHORT_OUTPUT_FORMAT_ANCHOR,
  SHORT_OUTPUT_FORMAT_PLAN_ANCHOR,
  formatUserInputAnswers,
} from "./templates";
import { conversationScenarioBuilder, type ConversationScenario } from "./conversation-scenario-builder";
import { priorHistoryPackager, type PriorHistoryPackageResult } from "./prior-history-packager";
import { taskAnchorBuilder } from "./task-anchor-builder";
import { sanitizeCodexBoilerplate } from "../normalization/instruction-sanitizer";
import { WebToolRegistry } from "../tools/web-tool-registry";
import {
  mcpToolCatalogRenderer,
  type McpToolDeltaOptions,
} from "./mcp-tool-catalog-renderer";
import { hasActualPriorAssistantReply } from "../../base";
import {
  personalizationPromptBuilder,
  personalizationStore,
} from "../../../personalization";
import {
  skillPromptBuilder,
  skillsStore,
} from "../../../skills";

export const DEFAULT_MAX_WEB_PROMPT_CHARS = 95_000;

/**
 * Loại bỏ instruction nội bộ của Codex khỏi prompt gửi sang web model.
 * Dùng chung bộ sanitize chuẩn với CodexPayloadNormalizer.
 */
export function sanitizeCodexInstructions(text: string): string {
  return sanitizeCodexBoilerplate(text);
}

/**
 * Thực hiện xử lý truncateToolResult cho quy trình M365 Copilot Adapter.
 */
export function truncateToolResult(content: string, maxChars?: number): string {

  if (!maxChars || content.length <= maxChars) return content;
  const half = Math.floor((maxChars - 200) / 2);
  const head = content.slice(0, half);
  const tail = content.slice(-half);
  const omitted = content.length - (head.length + tail.length);
  return `${head}\n\n[... Đã lược bớt ${omitted} ký tự ở giữa để tối ưu kích thước phản hồi ...]\n\n${tail}`;
}
/**
 * Rút gọn mô tả công cụ thông minh, loại bỏ các tài liệu dông dài của OpenAI và control tokens rác.
 */
export function cleanToolDescription(name: string, rawDesc?: string): string {
  return WebToolRegistry.cleanDescription(name, rawDesc);
}

/**
 * Render MCP Tool Catalog cho Turn 1 (Core inline schema + Extended catalog 1 dòng + tools.describe).
 */
export function renderDynamicToolDeclarations(
  tools: NormalizedTool[] = [],
  assistantName: string = "trợ lý web",
  deferredNamespaces: string[] = [],
): string {
  return mcpToolCatalogRenderer.renderInitialCatalog({
    tools,
    assistantName,
    deferredNamespaces,
  });
}

/**
 * Render bản tóm tắt tên tool không kèm ví dụ dài dòng (chỉ dùng cho trường hợp cần liệt kê nhanh).
 */
export function renderCompactDynamicToolDeclarations(tools: NormalizedTool[] = []): string {
  if (tools.length === 0) {
    return "[MCP TOOL CATALOG (RÚT GỌN)]: Hiện không có công cụ nào khả dụng.";
  }

  const summary = tools.map(tool => {
    const wireName = tool.identity.qualifiedName || tool.identity.name;
    return `- ${wireName} [${tool.kind === "custom" ? "freeform" : "function"}] — ${WebToolRegistry.getCuratedDescription(tool, true)}`;
  }).join("\n");

  return `[MCP TOOL CATALOG (RÚT GỌN)]\n${summary}`;
}

export interface PromptSectionMetrics {
  toolDeclaration: number;
  developerInstructions: number;
  history: number;
  toolResults: number;
  environment: number;
  userRequest: number;
  finalPrompt: number;
  largestSection: string;
}

export interface PromptAuditData {
  threadId?: string;
  turnId?: string;
  toolsCount: number;
  developerRulesCount: number;
  historyTurns: number;
  toolResultsCount: number;
  toolPromptChars: number;
  historyChars: number;
  developerChars: number;
  environmentChars: number;
  finalPromptChars: number;
}

export interface PromptCompileInput {
  normalized: NormalizedCodexRequest;
  parsed?: CodexParsedRequest;
  isPlanMode?: boolean;
  isImplementingPlan?: boolean;
  isNewConversation?: boolean;
  assistantName?: string;
  maxPromptChars?: number;
  toolDelta?: McpToolDeltaOptions;
  includeEnvironment?: boolean;
  includeUserInstruction?: boolean;
  includeBridgeRefresh?: boolean;
  includePersonalization?: boolean;
  personalizationText?: string;
  workspaceMemoryHintText?: string;
  includeSkills?: boolean;
  availableSkillsText?: string;
  selectedSkillsText?: string;
  allowHistoryAttachment?: boolean;
  historyAttachThresholdChars?: number;
}

export interface PromptCompileResult {
  finalPrompt: string;
  documentAttachments?: NormalizedDocumentAttachment[];
  fallbackPromptWithoutDocuments?: string;
  metrics: PromptSectionMetrics;
  audit: PromptAuditData;
  collaborationMode: "default" | "plan";
  isPlanMode: boolean;
  isImplementingPlan: boolean;
  scenario: ConversationScenario;
}

/**
 * Đo đạc kích thước các section và xác định section chiếm nhiều token/ký tự nhất.
 */
export function calculatePromptMetrics(sections: {
  toolDeclaration: string;
  developerInstructions: string;
  history: string;
  toolResults: string;
  environment: string;
  userRequest: string;
  finalPrompt: string;
}): PromptSectionMetrics {

  const lengths: Record<string, number> = {
    toolDeclaration: sections.toolDeclaration.length,
    developerInstructions: sections.developerInstructions.length,
    history: sections.history.length,
    toolResults: sections.toolResults.length,
    environment: sections.environment.length,
    userRequest: sections.userRequest.length,
  };

  let largestSection = "toolDeclaration";
  let maxLen = -1;
  for (const [key, len] of Object.entries(lengths)) {
    if (len > maxLen) {
      maxLen = len;
      largestSection = key;
    }
  }

  return {
    toolDeclaration: lengths.toolDeclaration,
    developerInstructions: lengths.developerInstructions,
    history: lengths.history,
    toolResults: lengths.toolResults,
    environment: lengths.environment,
    userRequest: lengths.userRequest,
    finalPrompt: sections.finalPrompt.length,
    largestSection,
  };
}

/**
 * Ghi nhận các chỉ số đo lường chi tiết về kích thước từng phần của prompt đã biên dịch.
 */
export function logPromptMetrics(metrics: PromptSectionMetrics): void {

  console.log(
    `[prompt-metrics]\n` +
    `toolDeclaration=${metrics.toolDeclaration}\n` +
    `developerInstructions=${metrics.developerInstructions}\n` +
    `history=${metrics.history}\n` +
    `toolResults=${metrics.toolResults}\n` +
    `environment=${metrics.environment}\n` +
    `finalPrompt=${metrics.finalPrompt}`
  );
}

/**
 * Ghi nhận thông tin kiểm toán (audit log) về số lượng công cụ, lượt hội thoại và kích thước prompt.
 */
export function logPromptAudit(audit: PromptAuditData): void {

  console.log(
    `[prompt-audit]\n` +
    `threadId=${audit.threadId || "n/a"}\n` +
    `turnId=${audit.turnId || "n/a"}\n\n` +
    `toolsCount=${audit.toolsCount}\n` +
    `developerRulesCount=${audit.developerRulesCount}\n` +
    `historyTurns=${audit.historyTurns}\n` +
    `toolResultsCount=${audit.toolResultsCount}\n\n` +
    `toolPromptChars=${audit.toolPromptChars}\n` +
    `historyChars=${audit.historyChars}\n` +
    `developerChars=${audit.developerChars}\n` +
    `environmentChars=${audit.environmentChars}\n\n` +
    `finalPromptChars=${audit.finalPromptChars}`
  );
}

/**
 * Kiểm tra xem người dùng có vừa bấm xác nhận triển khai kế hoạch hay không
 */
export function isImplementingPlanRequest(parsed?: CodexParsedRequest): boolean {

  const messages = parsed?.context?.messages || [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "user") {
      const text = typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map(c => (c.type === "text" ? c.text : "")).join(" ")
          : "";
      if (/PLEASE IMPLEMENT THIS PLAN/i.test(text) || /Yes, implement this plan/i.test(text)) {
        return true;
      }
      break;
    }
  }
  return false;
}

export function isStructuredJsonOutputTurn(
  parsed?: CodexParsedRequest,
  hasToolResults = false,
): boolean {
  return parsed?.options?.outputFormat?.type === "json_schema" && !hasToolResults;
}

/**
 * Nhận diện kết quả tool `apply_patch` bị từ chối khi verify hunk / context lines.
 */
export function isApplyPatchVerificationError(result: {
  toolName?: string;
  output: string;
}): boolean {
  const output = result.output.trim();
  if (!output) return false;
  return (
    /^apply_patch verification failed\b/im.test(output) ||
    /^apply_patch\b[^\n]*\bfailed\b/im.test(output) ||
    (result.toolName === "apply_patch" &&
      (/Failed to find expected lines\b/i.test(output) ||
        /invalid hunk\b/i.test(output) ||
        /^Error:/i.test(output)))
  );
}

/**
 * Nhận diện kết quả công cụ bị từ chối duyệt (bởi người dùng, auto_review hoặc chính sách never/granular).
 */
export function isApprovalRejectedError(result: {
  toolName?: string;
  output: string;
}): boolean {
  const output = result.output.trim();
  if (!output) return false;
  if (/Process exited with code 0\b/i.test(output) || /[Ee]xit code:\s*0\b/.test(output)) {
    return false;
  }
  return (
    /\b(?:exec command|command)\s+rejected\b/i.test(output) ||
    /\brejected\s+by\s+(?:user|policy|auto_review|approval|reviewer)\b/i.test(output) ||
    /\bapproval\s+(?:was\s+)?(?:rejected|denied|declined)\b/i.test(output) ||
    /\bautomatically\s+rejected\b/i.test(output) ||
    /\buser\s+(?:declined|rejected|denied)\b/i.test(output) ||
    /\bsandbox_permissions\b[^\n]*\brejected\b/i.test(output)
  );
}

/**
 * Nhận diện lỗi bị sandbox chặn quyền ghi hoặc chặn mạng khi chạy lệnh.
 */
export function isSandboxBlockedError(
  result: { toolName?: string; output: string },
  permissionContext?: NormalizedPermissionContext,
): boolean {
  if (permissionContext?.sandboxMode === "danger-full-access") return false;
  if (isApplyPatchVerificationError(result)) return false;
  if (isApprovalRejectedError(result)) return false;
  const output = result.output.trim();
  if (!output) return false;
  if (/Process exited with code 0\b/i.test(output) || /[Ee]xit code:\s*0\b/.test(output)) {
    return false;
  }
  return (
    /\b(?:Operation not permitted|Read-only file system|Permission denied|EPERM|EROFS|EACCES)\b/i.test(output) ||
    /\bsandbox(?:ed|ing)?\b[^\n]*(?:denied|blocked|failed|restrict|error|permission)/i.test(output) ||
    /\b(?:Could not resolve host|Temporary failure in name resolution|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|getaddrinfo)\b/i.test(output)
  );
}

/**
 * Chọn lời nhắc động phù hợp nhất khi lượt tool result vừa gặp lỗi phê duyệt hoặc bị sandbox chặn.
 */
export function resolvePermissionRecoveryHint(
  results: readonly { toolName?: string; output: string }[],
  permissionContext?: NormalizedPermissionContext,
): string | undefined {
  if (results.length === 0) return undefined;

  if (results.some(isApprovalRejectedError)) {
    return APPROVAL_REJECTED_HINT;
  }

  if (!permissionContext) return undefined;
  if (!results.some((res) => isSandboxBlockedError(res, permissionContext))) {
    return undefined;
  }

  if (permissionContext.approvalMechanism === "escalate_auto_review") {
    return SANDBOX_AUTO_REVIEW_ESCALATION_HINT;
  }

  if (permissionContext.approvalMechanism === "escalate_user") {
    return SANDBOX_ESCALATION_HINT;
  }

  if (permissionContext.approvalMechanism === "granular_request_permissions") {
    return SANDBOX_REQUEST_PERMISSIONS_HINT;
  }

  if (
    permissionContext.sandboxMode !== "danger-full-access" &&
    (permissionContext.approvalMechanism === "never" ||
      permissionContext.approvalMechanism === "granular_blocked")
  ) {
    return SANDBOX_BLOCKED_NO_ESCALATION_HINT;
  }

  return undefined;
}

/**
 * Kiểm tra mẫu output đặc trưng của lệnh Unix/macOS (`grep`, `rg`, `diff`, `test`) khi không có
 * kết quả khớp: `Process exited with code 1` kèm phần `Output:` hoàn toàn trống.
 * Mẫu này không nên bị đóng nhãn cưỡng bức sang `TOOL_ERROR_FEEDBACK`.
 */
export function isSilentExitCodeOneOutput(output: string): boolean {
  if (!/Process exited with code 1\b/.test(output)) return false;
  const outputMarker = /\r?\nOutput:\s*([\s\S]*)$/.exec(output);
  if (!outputMarker) return false;
  return (outputMarker[1] || "").trim().length === 0;
}

/**
 * Nhận diện kết quả thực thi công cụ thất bại từ Codex để kích hoạt TOOL_ERROR_FEEDBACK.
 */
export function isToolResultError(result: {
  toolName?: string;
  output: string;
}): boolean {
  if (isApplyPatchVerificationError(result)) return true;
  if (isApprovalRejectedError(result)) return true;
  const output = result.output;
  if (
    output.startsWith("Error:") ||
    output.startsWith("Lỗi:") ||
    output.includes("Command failed:")
  ) {
    return true;
  }
  if (isSilentExitCodeOneOutput(output)) {
    return false;
  }
  return (
    /Process exited with code [1-9]\d*/.test(output) ||
    /[Ee]xit code:\s*[1-9]\d*/.test(output)
  );
}

/**
 * Định dạng gọn danh sách kết quả tool vừa chạy xong để tránh lặp boilerplate và mảnh thẻ rác.
 * Khi có `callSummary`, đính kèm tóm tắt lệnh ngay trên nhãn để model không bị lẫn khi batch nhiều tool.
 */
export function formatTrailingToolResultsSection(
  results: readonly { toolName?: string; callSummary?: string; output: string }[],
): string {
  if (results.length === 0) return "";
  const formatMeta = (res: { toolName?: string; callSummary?: string }): string => {
    if (res.toolName && res.callSummary) {
      return ` (${res.toolName} — \`${res.callSummary}\`)`;
    }
    if (res.toolName) {
      return ` (${res.toolName})`;
    }
    if (res.callSummary) {
      return ` (\`${res.callSummary}\`)`;
    }
    return "";
  };

  if (results.length === 1) {
    const res = results[0]!;
    const content = res.output;
    const safeBody = content.startsWith("```") ? content : `\`\`\`\n${content}\n\`\`\``;
    return `Kết quả lệnh vừa chạy${formatMeta(res)}:\n${safeBody}`;
  }

  const resultBlocks = results.map((res, idx) => {
    const content = res.output;
    const safeBody = content.startsWith("```") ? content : `\`\`\`\n${content}\n\`\`\``;
    return `Kết quả #${idx + 1}${formatMeta(res)}:\n${safeBody}`;
  });
  return `Kết quả ${resultBlocks.length} lệnh vừa chạy:\n\n${resultBlocks.join("\n\n")}`;
}

export interface WebPromptCompilerOptions {
  assistantName?: string;
  maxPromptChars?: number;
  allowHistoryAttachment?: boolean;
  historyAttachThresholdChars?: number;
}

/**
 * Trình biên dịch Prompt dùng chung cho toàn bộ Web Adapter (Unified Web Prompt Compiler).
 * Tham số hóa tên trợ lý và ngưỡng độ dài tối đa theo từng provider.
 */
export class WebPromptCompiler {
  constructor(readonly options?: WebPromptCompilerOptions) { }

  compile(input: PromptCompileInput): PromptCompileResult {
    const { normalized, parsed } = input;

    // 1. Phân định chính xác Collaboration Mode (Loại bỏ triệt để mâu thuẫn Plan Mode / Default Mode)
    const isImplementingPlan = input.isImplementingPlan !== undefined
      ? input.isImplementingPlan
      : isImplementingPlanRequest(parsed);

    const collaborationMode: "default" | "plan" = isImplementingPlan
      ? "default"
      : (normalized.collaborationMode || "default");

    const isPlanMode = !isImplementingPlan && collaborationMode === "plan";

    const hasToolResults = normalized.trailingToolResults.length > 0;

    // Xác định isNewConversation:
    // 1. Nếu caller truyền tường minh giá trị boolean (true/false), tôn trọng quyết định từ adapter.
    // 2. Nếu undefined, tự động suy luận an toàn: nếu chưa có tin nhắn trợ lý thực tế và chưa có tool results -> true.
    let isNewConversation = input.isNewConversation;
    if (isNewConversation === undefined) {
      const hasPriorAssistant = hasActualPriorAssistantReply(parsed?.context?.messages) ||
        normalized.priorHistory.some(h => h.role === "assistant" && typeof h.content === "string" && h.content.trim().length > 0);
      isNewConversation = !hasPriorAssistant && !hasToolResults;
    }

    const assistantName = input.assistantName || this.options?.assistantName || "Copilot";
    const maxPromptChars = input.maxPromptChars ?? this.options?.maxPromptChars ?? DEFAULT_MAX_WEB_PROMPT_CHARS;
    const structuredOutputFormat = isStructuredJsonOutputTurn(parsed, hasToolResults)
      ? parsed?.options?.outputFormat
      : undefined;

    const isWindowsShell = Boolean(
      normalized.environmentContext &&
      /\b(?:powershell|pwsh|cmd\.exe|win32)\b|[A-Z]:\\/i.test(
        normalized.environmentContext,
      ),
    );

    // 2. Chuẩn bị các thành phần nội dung ngữ cảnh đã được làm sạch
    const actionContractText = structuredOutputFormat
      ? ""
      : isNewConversation
        ? mcpToolCatalogRenderer.renderInitialCatalog({
          tools: normalized.activeCodingTools,
          deferredNamespaces: normalized.deferredNamespaces,
          assistantName,
          cwd: normalized.workspaceCwd,
          permissionContext: normalized.permissionContext,
        })
        : input.toolDelta
          ? mcpToolCatalogRenderer.renderToolDelta(input.toolDelta)
          : "";

    let environmentText = "";
    if (normalized.environmentContext) {
      environmentText = `Môi trường làm việc:\n${normalized.environmentContext}`;
    }

    let systemInstructionsContent = "";
    if (parsed?.context?.systemPrompt && parsed.context.systemPrompt.length > 0) {
      const filteredSystem = parsed.context.systemPrompt
        .map(sp => sanitizeCodexInstructions(sp))
        .filter(
          sp =>
            sp.length > 0 &&
            !sp.includes("spawn_agent") &&
            !sp.includes("You are Codex, a coding assistant")
        )
        .filter(sp => sp.length > 0)
        .join("\n\n");
      if (filteredSystem) {
        systemInstructionsContent = `Chỉ dẫn bổ sung:\n${filteredSystem}`;
      }
    }

    let developerRulesText = "";
    if (!structuredOutputFormat && normalized.developerInstructions && normalized.developerInstructions.length > 0) {
      const cleanedRules = normalized.developerInstructions
        .map(r => sanitizeCodexInstructions(r))
        .filter(r => r.length > 0);
      if (cleanedRules.length > 0) {
        const devRules = cleanedRules
          .map(r => (r.startsWith("-") || r.startsWith("*") || r.startsWith("#") || r.includes("\n")) ? r : `- ${r}`)
          .join("\n\n");
        developerRulesText = `Một số quy ước làm việc trong dự án của mình:\n${devRules}`;
      }
    }

    const combinedDeveloperChars =
      systemInstructionsContent.length +
      (developerRulesText ? (systemInstructionsContent ? 2 : 0) + developerRulesText.length : 0);

    const allowHistoryAttachment =
      !structuredOutputFormat &&
      (input.allowHistoryAttachment ?? this.options?.allowHistoryAttachment ?? false);
    const historyAttachThresholdChars =
      input.historyAttachThresholdChars ?? this.options?.historyAttachThresholdChars;

    let historyPackage: PriorHistoryPackageResult = {
      inlineHistoryText: "",
      fallbackHistoryText: "",
      documentAttachments: [],
      attachedAsDocument: false,
      prunedHistoryChars: 0,
      rawHistoryChars: 0,
      prunedToolOutputsCount: 0,
    };
    if (isNewConversation && normalized.priorHistory.length > 0) {
      historyPackage = priorHistoryPackager.package({
        priorHistory: normalized.priorHistory,
        maxPromptChars,
        allowAttachment: allowHistoryAttachment,
        ...(historyAttachThresholdChars !== undefined
          ? { attachThresholdChars: historyAttachThresholdChars }
          : {}),
      });
    }
    const priorHistoryText = historyPackage.inlineHistoryText;

    const toolResultsText = formatTrailingToolResultsSection(
      normalized.trailingToolResults,
    );

    let userInstructionText = "";
    if (normalized.latestUserInstruction) {
      if (!structuredOutputFormat && !hasToolResults && !isPlanMode && !isImplementingPlan) {
        userInstructionText = normalized.latestUserInstruction;
      } else {
        userInstructionText = `Yêu cầu hiện tại của mình:\n${normalized.latestUserInstruction}`;
      }
    }

    const hasApplyPatchError = normalized.trailingToolResults.some(
      isApplyPatchVerificationError,
    );
    const hasReadFileTool = normalized.activeCodingTools.some(
      (t) => (t.identity.qualifiedName || t.identity.name) === "read_file",
    );
    const hasApplyPatchTool = normalized.activeCodingTools.some(
      (t) => (t.identity.qualifiedName || t.identity.name) === "apply_patch",
    );
    const recentToolNames = normalized.trailingToolResults
      .map((res) => res.toolName)
      .filter((name): name is string => Boolean(name && name.trim().length > 0));
    const applyPatchErrorRecoveryHint = hasApplyPatchError
      ? buildApplyPatchErrorRecoveryHint({ isWindowsShell, hasReadFileTool })
      : undefined;
    const permissionRecoveryHint = resolvePermissionRecoveryHint(
      normalized.trailingToolResults,
      normalized.permissionContext,
    );
    const hasToolErrors =
      hasApplyPatchError ||
      Boolean(permissionRecoveryHint) ||
      normalized.trailingToolResults.some(isToolResultError);

    // Nhận diện xem có kết quả trả lời của request_user_input hay không
    const userInputToolResult = normalized.trailingToolResults.find(res => {
      if (res.toolName === "request_user_input" || res.callId.toLowerCase().includes("request_user_input")) {
        return true;
      }
      try {
        const raw = typeof res.output === "string" ? res.output.trim() : "";
        if (raw.startsWith("{") && raw.endsWith("}")) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") {
            if (parsed.answers || parsed.questions || parsed.responses) return true;
            const values = Object.values(parsed);
            if (values.length > 0 && values.every(v => typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
              if (raw.includes("Recommended") || raw.includes("label") || raw.includes("id")) return true;
            }
          }
        }
      } catch { }
      return false;
    });

    const hasUserInputAnswer = Boolean(userInputToolResult);
    const userInputAnswersText = userInputToolResult
      ? formatUserInputAnswers(userInputToolResult.output)
      : undefined;

    const structuredJsonOutputProtocol = structuredOutputFormat
      ? buildStructuredJsonOutputProtocol({
        assistantName,
        schemaName: structuredOutputFormat.name,
        strict: structuredOutputFormat.strict,
        schema: structuredOutputFormat.schema,
      })
      : undefined;

    const fullToolProtocol = structuredOutputFormat
      ? ""
      : buildUnifiedToolProtocol(assistantName, { isWindowsShell });

    const includeEnvironment = input.includeEnvironment ?? (isNewConversation || !hasToolResults);
    const includeUserInstruction = input.includeUserInstruction ?? true;
    const bridgeRefreshText =
      !structuredOutputFormat &&
      !isNewConversation &&
      !hasToolResults &&
      input.includeBridgeRefresh === true
        ? (() => {
            const summary = mcpToolCatalogRenderer.renderRefreshSummary({
              tools: normalized.activeCodingTools,
              deferredNamespaces: normalized.deferredNamespaces,
            });
            return buildBridgeRefreshCard({
              assistantName,
              cwd: normalized.workspaceCwd,
              toolNamesLine: summary.toolNamesLine,
              mcpNamespacesLine: summary.mcpNamespacesLine,
            });
          })()
        : undefined;
    const includePersonalization = input.includePersonalization ?? true;
    const taskAnchorText = structuredOutputFormat
      ? ""
      : taskAnchorBuilder.build({
        normalized,
        isNewConversation,
        isImplementingPlan,
        hasToolResults,
      });

    let personalizationText = "";
    let workspaceMemoryHintText = "";
    if (!structuredOutputFormat && includePersonalization) {
      const needGlobalFallback = input.personalizationText === undefined && isNewConversation;
      const needWorkspaceFallback = input.workspaceMemoryHintText === undefined && isNewConversation;
      const fallbackSnapshot =
        needGlobalFallback || needWorkspaceFallback
          ? personalizationStore.getSnapshot()
          : undefined;

      personalizationText =
        input.personalizationText !== undefined
          ? input.personalizationText
          : needGlobalFallback && fallbackSnapshot
            ? personalizationPromptBuilder.buildGlobalSection(fallbackSnapshot.settings)
            : "";

      workspaceMemoryHintText =
        input.workspaceMemoryHintText !== undefined
          ? input.workspaceMemoryHintText
          : needWorkspaceFallback && fallbackSnapshot
            ? personalizationPromptBuilder.buildWorkspaceMemoryHint(
              normalized.workspaceCwd,
              fallbackSnapshot.settings.enabled &&
              fallbackSnapshot.settings.workspaceMemoryEnabled,
            )
            : "";
    }

    const includeSkills = input.includeSkills ?? true;
    let availableSkillsText = "";
    let selectedSkillsText = "";
    if (!structuredOutputFormat && includeSkills) {
      const needAvailableFallback = input.availableSkillsText === undefined && isNewConversation;
      const needSelectedFallback = input.selectedSkillsText === undefined;
      const fallbackSkillsSnapshot =
        needAvailableFallback || needSelectedFallback
          ? skillsStore.getSnapshot()
          : undefined;

      const fallbackDirectorySkills =
        fallbackSkillsSnapshot
          ? skillsStore.getDirectorySkills(fallbackSkillsSnapshot.settings)
          : [];
      const fallbackMergedSkills =
        fallbackSkillsSnapshot
          ? skillPromptBuilder.mergeSkills(normalized.availableSkills, fallbackDirectorySkills)
          : [];

      if (input.availableSkillsText !== undefined) {
        availableSkillsText = input.availableSkillsText;
      } else if (needAvailableFallback && fallbackSkillsSnapshot) {
        const filtered = skillPromptBuilder.filterHostSkills(
          fallbackMergedSkills,
          fallbackSkillsSnapshot.settings,
        );
        availableSkillsText = skillPromptBuilder.buildAvailableSkillsSection(filtered);
      }

      if (input.selectedSkillsText !== undefined) {
        selectedSkillsText = input.selectedSkillsText;
      } else if (needSelectedFallback && fallbackSkillsSnapshot) {
        const resolvedSelected = skillPromptBuilder.resolveExplicitSkillMentions(
          normalized.latestUserInstruction,
          fallbackMergedSkills,
          normalized.selectedSkills,
          fallbackSkillsSnapshot.settings,
        );
        selectedSkillsText = skillPromptBuilder.buildSelectedSkillsSection(
          resolvedSelected,
          fallbackSkillsSnapshot.settings,
          { maxChars: Math.max(2_500, Math.floor(maxPromptChars * 0.35)) },
        );
      }
    }

    // 3. Đạo diễn kịch bản hội thoại tự nhiên thông qua ConversationScenarioBuilder
    const buildScenario = (historyOverride: string) =>
      conversationScenarioBuilder.buildTurnPrompt({
        isStructuredJsonOutput: Boolean(structuredOutputFormat),
        structuredJsonOutputProtocol,
        isNewConversation,
        isPlanMode,
        isImplementingPlan,
        hasToolResults,
        recentToolNames,
        hasApplyPatchTool,
        hasToolErrors,
        hasApplyPatchError,
        applyPatchErrorRecoveryHint,
        permissionRecoveryHint,
        hasUserInputAnswer,
        userInputAnswersText,
        includeEnvironment,
        includeUserInstruction,
        fullToolProtocol,
        actionContractText,
        environmentText,
        developerRulesText,
        personalizationText,
        workspaceMemoryHintText,
        availableSkillsText,
        selectedSkillsText,
        systemPromptText: systemInstructionsContent,
        priorHistoryText: historyOverride,
        toolResultsText,
        taskAnchorText,
        bridgeRefreshText,
        userInstructionText,
        hasImages: Boolean(normalized.images && normalized.images.length > 0),
      });

    const applyBudgetGuard = (historyCandidate: string) => {
      let built = buildScenario(historyCandidate);
      let prompt = built.finalPrompt;

      // 4. Budget Guard: Ưu tiên rút gọn thông minh (giữ mục tiêu đầu + diễn biến cuối) của lịch sử cũ trước
      if (prompt.length > maxPromptChars && historyCandidate.length > 0) {
        const overflow = prompt.length - maxPromptChars + 180;
        const allowedHistoryChars = Math.max(0, historyCandidate.length - overflow);
        const trimmedHistory =
          allowedHistoryChars > 320
            ? priorHistoryPackager.trimHeadTail(
                historyCandidate,
                allowedHistoryChars,
                "... [Một số lịch sử trao đổi cũ ở giữa được rút gọn để tối ưu độ dài] ...",
              )
            : "";
        built = buildScenario(trimmedHistory);
        prompt = built.finalPrompt;
      }

      if (prompt.length > maxPromptChars) {
        const headLimit = Math.min(25_000, Math.floor(maxPromptChars * 0.3));
        const tailLimit = Math.max(0, maxPromptChars - headLimit - 200);
        const head = prompt.slice(0, headLimit);
        const tail = tailLimit > 0 ? prompt.slice(-tailLimit) : "";
        prompt = `${head}\n\n... [Một số ngữ cảnh cũ được rút gọn để tối ưu độ dài cho ${assistantName}] ...\n\n${tail}`;
      }

      return { built, prompt };
    };

    const primaryGuarded = applyBudgetGuard(priorHistoryText);
    const scenarioResult = primaryGuarded.built;
    const finalPrompt = primaryGuarded.prompt;

    const documentAttachments = historyPackage.documentAttachments;
    const fallbackPromptWithoutDocuments = historyPackage.attachedAsDocument
      ? applyBudgetGuard(historyPackage.fallbackHistoryText).prompt
      : undefined;

    console.log(
      `scenario=${scenarioResult.scenario}\n` +
      `planMode=${isPlanMode}\n` +
      `collaborationMode=${collaborationMode}\n` +
      `finalPromptLength=${finalPrompt.length}\n` +
      `mode=${isNewConversation ? "full_handshake" : "incremental_scenario"}` +
      (historyPackage.prunedToolOutputsCount > 0 || historyPackage.attachedAsDocument
        ? `\nhistoryRawChars=${historyPackage.rawHistoryChars}\nhistoryPrunedChars=${historyPackage.prunedHistoryChars}\nhistoryPrunedToolOutputs=${historyPackage.prunedToolOutputsCount}\nhistoryAttached=${historyPackage.attachedAsDocument ? documentAttachments.map((d) => `${d.name}(${d.buffer.length}B)`).join(",") : "none"}`
        : "")
    );

    const combinedDevText = [systemInstructionsContent, developerRulesText].filter(Boolean).join("\n\n");
    const effectiveEnvText = includeEnvironment ? environmentText : "";
    const effectiveUserText = includeUserInstruction ? userInstructionText : "";

    const metrics = calculatePromptMetrics({
      toolDeclaration: `${scenarioResult.openingSection}\n\n${actionContractText}`.trim(),
      developerInstructions: combinedDevText,
      history: priorHistoryText,
      toolResults: toolResultsText,
      environment: effectiveEnvText,
      userRequest: effectiveUserText,
      finalPrompt,
    });

    const audit: PromptAuditData = {
      threadId: normalized.threadId,
      turnId: normalized.turnId,
      toolsCount: normalized.activeCodingTools.length,
      developerRulesCount: structuredOutputFormat ? 0 : (normalized.developerInstructions?.length || 0),
      historyTurns: normalized.priorHistory.length,
      toolResultsCount: normalized.trailingToolResults.length,
      toolPromptChars: scenarioResult.openingSection.length + actionContractText.length,
      historyChars: priorHistoryText.length,
      developerChars: combinedDeveloperChars,
      environmentChars: effectiveEnvText.length,
      finalPromptChars: finalPrompt.length,
    };

    return {
      finalPrompt,
      ...(documentAttachments.length > 0 ? { documentAttachments } : {}),
      ...(fallbackPromptWithoutDocuments !== undefined ? { fallbackPromptWithoutDocuments } : {}),
      metrics,
      audit,
      collaborationMode,
      isPlanMode,
      isImplementingPlan,
      scenario: scenarioResult.scenario,
    };
  }
}

export const promptCompiler = new WebPromptCompiler();

export {
  UNIFIED_TOOL_PROTOCOL_TEMPLATE as UNIFIED_TOOL_PROTOCOL,
  MINIMAL_TOOL_PROTOCOL_TEMPLATE as MINIMAL_TOOL_PROTOCOL,
};
