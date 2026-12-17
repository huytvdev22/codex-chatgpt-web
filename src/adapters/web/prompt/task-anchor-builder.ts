import type { NormalizedCodexRequest, NormalizedTurn } from "../normalization/canonical-types";

export interface TaskAnchorBuildInput {
  normalized: NormalizedCodexRequest;
  isNewConversation: boolean;
  isImplementingPlan: boolean;
  hasToolResults: boolean;
  minToolStepsForAnchor?: number;
}

const DEFAULT_MIN_TOOL_STEPS = 4;
const MAX_GOAL_CHARS = 240;
const MAX_PLAN_SUMMARY_CHARS = 320;
const MAX_RECENT_STEPS = 5;

const GENERIC_PLAN_APPROVAL_REGEX =
  /^(?:please implement this plan|yes,\s*implement this plan|implement this plan|ok|triển khai(?:\s+plan|\s+kế hoạch)?|duyệt(?:\s+plan|\s+kế hoạch)?)\.?$/i;

function compactInline(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

function extractProposedPlanOutline(priorHistory: readonly NormalizedTurn[]): string | undefined {
  for (let i = priorHistory.length - 1; i >= 0; i--) {
    const turn = priorHistory[i];
    if (turn.role !== "assistant" || !turn.content) continue;
    const match = turn.content.match(/<proposed_plan>([\s\S]*?)<\/proposed_plan>/i);
    if (!match) continue;

    const body = match[1].trim();
    if (!body) continue;

    const outlineItems: string[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^#{1,4}\s+/.test(line)) {
        outlineItems.push(line.replace(/^#{1,4}\s+/, "").trim());
      } else if (/^(?:[-*]|\d+[.)])\s+/.test(line)) {
        outlineItems.push(line.replace(/^(?:[-*]|\d+[.)])\s+/, "").trim());
      }
      if (outlineItems.length >= 6) break;
    }

    if (outlineItems.length > 0) {
      return compactInline(outlineItems.join(" | "), MAX_PLAN_SUMMARY_CHARS);
    }
    return compactInline(body, MAX_PLAN_SUMMARY_CHARS);
  }
  return undefined;
}

function findLastUserTurnIndex(priorHistory: readonly NormalizedTurn[]): number {
  for (let i = priorHistory.length - 1; i >= 0; i--) {
    const turn = priorHistory[i];
    if (turn.role === "user" && turn.isUserText !== false && turn.content.trim().length > 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Tìm vị trí kết thúc tác vụ gần nhất trong `priorHistory`.
 * Khi tin nhắn user mới nhất đã được tách sang `latestUserInstruction` (không nằm trong `priorHistory`),
 * lượt `assistant` cuối cùng không có `toolName`/`callId` (final answer của tác vụ cũ) chính là ranh giới
 * ngăn không cho các bước tool của tác vụ cũ bị đếm gộp vào tác vụ hiện tại.
 */
function findCurrentTaskStartIndex(priorHistory: readonly NormalizedTurn[]): number {
  const lastUserIdx = findLastUserTurnIndex(priorHistory);
  let lastFinalAssistantIdx = -1;
  for (let i = priorHistory.length - 1; i > lastUserIdx; i--) {
    const turn = priorHistory[i];
    if (
      turn.role === "assistant" &&
      !turn.toolName &&
      !turn.callId &&
      turn.content.trim().length > 0
    ) {
      lastFinalAssistantIdx = i;
      break;
    }
  }
  return Math.max(lastUserIdx, lastFinalAssistantIdx);
}

function summarizeToolCallTurn(turn: NormalizedTurn): string {
  const toolName = turn.toolName?.trim() || "tool";
  if (toolName === "apply_patch") {
    const fileMatch = turn.content.match(/^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/m);
    if (fileMatch) {
      const filePath = fileMatch[1].trim();
      const shortName = filePath.split(/[\\/]/).pop() || filePath;
      return "apply_patch(" + shortName + ")";
    }
    return "apply_patch";
  }

  if (toolName === "exec_command") {
    const cmdMatch = turn.content.match(/"(?:cmd|command)"\s*:\s*"([^"]{1,60})/);
    if (cmdMatch) {
      const cmd = cmdMatch[1].replace(/\\"/g, '"').replace(/\s+/g, " ").trim();
      return "exec(" + compactInline(cmd, 32) + ")";
    }
    return "exec_command";
  }

  return toolName;
}

/**
 * Tạo khối neo mục tiêu siêu gọn (Compact Task Anchor) cho các lượt continuation dài
 * nhằm chống trôi ngữ cảnh khi chạy chuỗi nhiều tool_call liên tiếp trên web chatbot.
 */
export class TaskAnchorBuilder {
  build(input: TaskAnchorBuildInput): string {
    const {
      normalized,
      isNewConversation,
      isImplementingPlan,
      hasToolResults,
      minToolStepsForAnchor = DEFAULT_MIN_TOOL_STEPS,
    } = input;

    if (isNewConversation || !hasToolResults) {
      return "";
    }

    const priorHistory = normalized.priorHistory || [];
    const lastUserIdx = findLastUserTurnIndex(priorHistory);
    const taskBoundaryIdx = findCurrentTaskStartIndex(priorHistory);
    const currentTaskSlice = priorHistory.slice(taskBoundaryIdx + 1);

    const toolCallTurns = currentTaskSlice.filter(
      turn => turn.role === "assistant" && Boolean(turn.toolName || turn.callId),
    );
    const totalToolSteps = toolCallTurns.length + (normalized.trailingToolResults.length > 0 ? 1 : 0);

    const planOutline = isImplementingPlan ? extractProposedPlanOutline(priorHistory) : undefined;
    const shouldInject =
      totalToolSteps >= minToolStepsForAnchor ||
      (isImplementingPlan && Boolean(planOutline) && totalToolSteps >= 2);

    if (!shouldInject) {
      return "";
    }

    const lines: string[] = [];
    const rawGoal = (normalized.latestUserInstruction || "").trim();
    const isGenericApproval = !rawGoal || GENERIC_PLAN_APPROVAL_REGEX.test(rawGoal);

    if (planOutline) {
      lines.push("- Kế hoạch đang triển khai: " + planOutline);
    }
    if (rawGoal && (!isImplementingPlan || !isGenericApproval)) {
      lines.push("- Mục tiêu gốc: " + compactInline(rawGoal, MAX_GOAL_CHARS));
    } else if (!planOutline && lastUserIdx >= 0) {
      const fallbackGoal = priorHistory[lastUserIdx]?.content?.trim();
      if (fallbackGoal) {
        lines.push("- Mục tiêu gốc: " + compactInline(fallbackGoal, MAX_GOAL_CHARS));
      }
    }

    if (toolCallTurns.length > 0) {
      const recentSteps = toolCallTurns
        .slice(-MAX_RECENT_STEPS)
        .map(summarizeToolCallTurn)
        .join(" → ");
      lines.push("- Chuỗi bước gần nhất (" + toolCallTurns.length + " bước): " + recentSteps);
    }

    if (lines.length === 0) {
      return "";
    }

    return "Mạch tác vụ đang làm (nhắc nhanh để không lệch mục tiêu):\n" + lines.join("\n");
  }
}

export const taskAnchorBuilder = new TaskAnchorBuilder();
