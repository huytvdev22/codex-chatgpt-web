import { describe, expect, test } from "bun:test";
import {
  buildClaudeConversationUrl,
  buildClaudeDiscoveredModels,
  CLAUDE_HOME_URL,
  ClaudeAdapter,
  claudeConversationKey,
  createClaudeAdapter,
  isClaudeAuthUrl,
  isClaudeGenerationRequest,
  normalizeClaudeConversationId,
  normalizeClaudeSlugFromLabel,
  normalizeCopiedClaudeSnippet,
  parseClaudeConversationId,
  parseClaudeTriggerLabel,
  selectPreferredClaudeResponse,
} from "../src/adapters/claude";
import type { WebProviderDefinition } from "../src/adapters/web/definition";
import { WebTurnEngine } from "../src/adapters/web/engine";
import type { CodexParsedRequest } from "../src/types";

function makeParsedRequest(
  overrides: Partial<CodexParsedRequest> = {},
): CodexParsedRequest {
  return {
    modelId: "claude/auto",
    stream: true,
    options: { reasoning: "medium" },
    context: {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Hello Claude" }],
          timestamp: 1_700_000_000_000,
        },
      ],
      tools: [],
    },
    ...overrides,
  };
}

function getDefinition(adapter: ClaudeAdapter): WebProviderDefinition {
  const engine = (adapter as unknown as { engine: WebTurnEngine }).engine;
  return (engine as unknown as { definition: WebProviderDefinition }).definition;
}

describe("ClaudeAdapter contract, URL helpers, discovery & response selection", () => {
  test("parse, normalize và build Claude conversation URL dạng /chat/{uuid} + auth URLs", () => {
    const sampleId = "9b25a984-ac0f-43c3-b25d-474dee13e029";
    expect(normalizeClaudeConversationId(sampleId)).toBe(sampleId);
    expect(normalizeClaudeConversationId("new")).toBeUndefined();
    expect(normalizeClaudeConversationId("settings")).toBeUndefined();
    expect(normalizeClaudeConversationId("short")).toBeUndefined();

    expect(
      parseClaudeConversationId(`https://claude.ai/chat/${sampleId}`),
    ).toBe(sampleId);
    expect(
      parseClaudeConversationId(`https://evil.example.com/chat/${sampleId}`),
    ).toBeUndefined();
    expect(parseClaudeConversationId("https://claude.ai/new")).toBeUndefined();
    expect(buildClaudeConversationUrl(sampleId)).toBe(
      `https://claude.ai/chat/${sampleId}`,
    );

    expect(isClaudeAuthUrl("https://claude.ai/login")).toBe(true);
    expect(isClaudeAuthUrl("https://accounts.google.com/o/oauth2/auth")).toBe(true);
    expect(isClaudeAuthUrl("https://challenges.cloudflare.com/turnstile")).toBe(true);
    expect(isClaudeAuthUrl("https://claude.ai/new")).toBe(false);
  });

  test("claudeConversationKey tạo SHA-256 hex ổn định theo threadId và giữ nguyên khi đổi model/effort", () => {
    const keyA = claudeConversationKey(
      makeParsedRequest({ modelId: "claude/sonnet-5.5", options: { reasoning: "low" } }),
      "thread_claude_123",
    );
    const keyB = claudeConversationKey(
      makeParsedRequest({ modelId: "claude/opus-5.5", options: { reasoning: "high" } }),
      "thread_claude_123",
    );
    const keyOtherThread = claudeConversationKey(
      makeParsedRequest({ modelId: "claude/sonnet-5.5" }),
      "thread_claude_456",
    );

    expect(keyA).toMatch(/^[a-f0-9]{64}$/);
    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(keyOtherThread);
    expect(keyA).not.toContain("thread_claude_123");
  });

  test("isClaudeGenerationRequest, parseClaudeTriggerLabel & discovery helpers", () => {
    expect(
      isClaudeGenerationRequest(
        "https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline",
        "POST",
      ),
    ).toBe(true);
    expect(
      isClaudeGenerationRequest(
        "https://claude.ai/api/organizations/org-1/chat_conversations/conv-1/completion",
        "POST",
      ),
    ).toBe(true);
    expect(
      isClaudeGenerationRequest("https://claude.ai/api/organizations/org-1/projects", "GET"),
    ).toBe(false);

    expect(parseClaudeTriggerLabel("Model: Sonnet 5.5 Medium")).toEqual({
      rawLabel: "Model: Sonnet 5.5 Medium",
      modelText: "Sonnet 5.5",
      effort: "medium",
    });

    expect(normalizeClaudeSlugFromLabel("Sonnet 5.5")).toBe("claude/sonnet-5.5");
    expect(normalizeClaudeSlugFromLabel("Haiku 5.5")).toBe("claude/haiku-5.5");
    expect(normalizeClaudeSlugFromLabel("Sonnet 5")).toBe("claude/sonnet-5");

    const discovered = buildClaudeDiscoveredModels([
      { uiLabel: "Sonnet 5.5", description: "Most efficient", isChecked: true },
      { uiLabel: "Haiku 5.5", description: "Fastest", isChecked: false },
      { uiLabel: "Sonnet 5", isChecked: false },
    ]);
    expect(discovered.map((m) => m.slug)).toEqual([
      "claude/sonnet-5.5",
      "claude/haiku-5.5",
      "claude/sonnet-5",
    ]);
    expect(discovered[0]?.isAccountDefault).toBe(true);
  });

  test("WebProviderDefinition của ClaudeAdapter cấu hình đúng homeUrl, ephemeral json_schema & attachment retry policy", () => {
    const adapter = createClaudeAdapter() as ClaudeAdapter;
    const def = getDefinition(adapter);

    expect(def.id).toBe("claude");
    expect(def.policies?.maxPromptChars).toBe(120_000);
    expect(def.browser.launcherProviderId).toBe("claude");
    expect(def.browser.connectorIdentity).toBe("claude");
    expect(
      def.browser.resolveInitialUrl?.({
        modelId: "claude",
        existingConversationId: undefined,
      }),
    ).toBe(CLAUDE_HOME_URL);
    expect(
      def.browser.resolveInitialUrl?.({
        modelId: "claude",
        existingConversationId: "9b25a984-ac0f-43c3-b25d-474dee13e029",
      }),
    ).toBe("https://claude.ai/chat/9b25a984-ac0f-43c3-b25d-474dee13e029");

    const structuredParsed = makeParsedRequest({
      options: {
        reasoning: "medium",
        outputFormat: {
          type: "json_schema",
          name: "ok_schema",
          strict: true,
          schema: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      },
    });
    const endBinding = def.conversation.resolveEndTurnBinding?.({
      finalStatus: "completed",
      activeConversationId: "9b25a984-ac0f-43c3-b25d-474dee13e029",
      parsed: structuredParsed,
      hasPriorAssistantReply: false,
      hasToolResults: false,
    });
    expect(endBinding).toEqual({
      connectorBound: false,
      retain: false,
    });

    const withImageParsed = makeParsedRequest();
    const mockNormalized = {
      prompt: "Check image",
      images: [
        { name: "a.png", mimeType: "image/png", buffer: Buffer.from("png") },
      ],
    } as never;

    const firstAttemptImages = def.attachments?.extractAttachments?.({
      parsed: withImageParsed,
      normalized: mockNormalized,
      attempt: 0,
      isNewConversation: true,
      retryKind: "initial",
    });
    expect(firstAttemptImages).toHaveLength(1);

    const formatRetryImages = def.attachments?.extractAttachments?.({
      parsed: withImageParsed,
      normalized: mockNormalized,
      attempt: 1,
      isNewConversation: false,
      isPostSubmitRetry: true,
      retryKind: "format",
    });
    expect(formatRetryImages).toEqual([]);
  });

  test("normalizeCopiedClaudeSnippet & selectPreferredClaudeResponse ưu tiên bản có đủ <webResponse>", () => {
    expect(
      normalizeCopiedClaudeSnippet(
        "markdown\n<webResponse><final_answer>ok</final_answer></webResponse>",
      ),
    ).toBe("````markdown\n<webResponse><final_answer>ok</final_answer></webResponse>\n````");

    const domFull = "<webResponse><final_answer>done</final_answer></webResponse>";
    expect(selectPreferredClaudeResponse("partial text", domFull)).toEqual({
      rawResponse: `\`\`\`\`markdown\n${domFull}\n\`\`\`\``,
      source: "dom",
    });

    expect(selectPreferredClaudeResponse(domFull, "plain dom")).toEqual({
      rawResponse: `\`\`\`\`markdown\n${domFull}\n\`\`\`\``,
      source: "clipboard",
    });
  });
});
