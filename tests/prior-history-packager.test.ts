import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { PriorHistoryPackager } from "../src/adapters/web/prompt/prior-history-packager";
import { WebPromptCompiler } from "../src/adapters/web/prompt/compiler";
import { GeminiAttachments } from "../src/adapters/gemini/attachments";
import { ChatGptAttachments } from "../src/adapters/chatgpt/attachments";
import { ClaudeAttachments } from "../src/adapters/claude/attachments";
import { GeminiBrowserWorker } from "../src/adapters/gemini/gemini-browser-worker";
import type {
  NormalizedCodexRequest,
  NormalizedDocumentAttachment,
  NormalizedTurn,
} from "../src/adapters/web/normalization/canonical-types";
import type { HumanInteractionDriver } from "../src/adapters/web/browser/human-interaction-driver";

function createFastDriver(): HumanInteractionDriver {
  return {
    click: async () => {},
    pause: async () => {},
  } as unknown as HumanInteractionDriver;
}

function makeBaseNormalized(priorHistory: NormalizedTurn[]): NormalizedCodexRequest {
  return {
    model: "gemini-web",
    stream: true,
    threadId: "thread-branch-1",
    turnId: "turn-branch-1",
    priorHistory,
    latestUserInstruction: "dùng Daily Podcast Operator sau đó phân tích file script",
    trailingToolResults: [],
    tools: [],
    activeCodingTools: [],
    executionPolicy: { parallelToolCalls: true },
    collaborationMode: "default",
    rawSnapshot: {} as NormalizedCodexRequest["rawSnapshot"],
  };
}

describe("PriorHistoryPackager", () => {
  const packager = new PriorHistoryPackager();

  test("Tầng 1: trung hòa thẻ XML giao thức cũ và nén tool output JSON cũ quá dài", () => {
    const bigJson = JSON.stringify({
      items: Array.from({ length: 180 }, (_, idx) => ({
        id: `node_${idx}`,
        top: idx * 12.5,
        left: 46.5,
        width: 1158.1,
        height: 32.5,
      })),
    });
    const history: NormalizedTurn[] = [
      { role: "user", content: "Hãy tìm file script giúp mình" },
      {
        role: "assistant",
        content: "<webResponse><step_note>Đang tìm</step_note><tool_call>{\"name\":\"exec_command\"}</tool_call></webResponse>",
      },
      { role: "tool", callId: "call_1", toolName: "exec_command", content: bigJson },
      { role: "user", content: "ko đúng format" },
      { role: "assistant", content: "Mình đã chỉnh lại định dạng rồi." },
      { role: "user", content: "Tiếp tục phân tích" },
    ];

    const result = packager.package({
      priorHistory: history,
      maxPromptChars: 120_000,
      allowAttachment: true,
    });

    expect(result.attachedAsDocument).toBe(false);
    expect(result.documentAttachments).toHaveLength(0);
    expect(result.prunedToolOutputsCount).toBe(1);
    expect(result.prunedHistoryChars).toBeLessThan(result.rawHistoryChars);
    expect(result.inlineHistoryText).not.toContain("<webResponse>");
    expect(result.inlineHistoryText).not.toContain("<tool_call>");
    expect(result.inlineHistoryText).toContain("[webResponse]");
    expect(result.inlineHistoryText).toContain("[tool_call]");
    expect(result.inlineHistoryText).toContain("Đã lược");
    expect(result.inlineHistoryText).toContain("ko đúng format");
  });

  test("Tầng 2: vượt ngưỡng + allowAttachment=true -> đóng gói conversation-history.txt in-memory và giữ anchor đầu + tail cuối", () => {
    const history: NormalizedTurn[] = [
      { role: "user", content: "MỤC TIÊU GỐC: Xây dựng quy trình phân tích podcast hàng ngày." },
    ];
    for (let i = 1; i <= 24; i += 1) {
      history.push({
        role: "assistant",
        content: `Phân tích bước ${i}: ` + "Chi tiết thiết kế rất dài ".repeat(90),
      });
      history.push({
        role: "user",
        content: `Phản hồi bước ${i}: OK giữ hướng này.`,
      });
    }

    const result = packager.package({
      priorHistory: history,
      maxPromptChars: 120_000,
      allowAttachment: true,
      attachThresholdChars: 10_000,
    });

    expect(result.attachedAsDocument).toBe(true);
    expect(result.documentAttachments).toHaveLength(1);
    const doc = result.documentAttachments[0]!;
    expect(doc.name).toBe("conversation-history.txt");
    expect(doc.mimeType).toBe("text/plain");
    const transcript = doc.buffer.toString("utf8");
    expect(transcript).toContain("MỤC TIÊU GỐC");
    expect(transcript).toContain("Phân tích bước 12");
    expect(transcript).toContain("Phản hồi bước 24");

    expect(result.inlineHistoryText).toContain("conversation-history.txt");
    expect(result.inlineHistoryText).toContain("MỤC TIÊU GỐC");
    expect(result.inlineHistoryText).toContain("Phản hồi bước 24");
    expect(result.inlineHistoryText.length).toBeLessThan(12_000);
  });

  test("Tầng 3: trimHeadTail giữ cả phần đầu lẫn phần cuối thay vì cắt mất mục tiêu gốc", () => {
    const full =
      "MỞ ĐẦU: Mục tiêu chính\n\n" +
      "ĐOẠN GIỮA KHÔNG QUAN TRỌNG ".repeat(200) +
      "\n\nKẾT THÚC: Quyết định cuối cùng";
    const trimmed = packager.trimHeadTail(full, 600);
    expect(trimmed.length).toBeLessThanOrEqual(600);
    expect(trimmed).toContain("MỞ ĐẦU: Mục tiêu chính");
    expect(trimmed).toContain("KẾT THÚC: Quyết định cuối cùng");
    expect(trimmed).toContain("rút gọn");
  });

  test("WebPromptCompiler trả về documentAttachments & fallbackPromptWithoutDocuments khi isNewConversation=true", () => {
    const history: NormalizedTurn[] = [
      { role: "user", content: "ANCHOR_FIRST_GOAL: Kiểm tra nhánh chat mới." },
    ];
    for (let i = 1; i <= 25; i += 1) {
      history.push({
        role: "assistant",
        content: `Nội dung trao đổi lượt ${i}: ` + "dữ liệu hội thoại ".repeat(110),
      });
    }

    const compiler = new WebPromptCompiler({
      assistantName: "Gemini",
      maxPromptChars: 30_000,
    });
    const result = compiler.compile({
      normalized: makeBaseNormalized(history),
      isNewConversation: true,
      allowHistoryAttachment: true,
      historyAttachThresholdChars: 8_000,
      includePersonalization: false,
      includeSkills: false,
    });

    expect(result.documentAttachments).toHaveLength(1);
    expect(result.documentAttachments![0]!.name).toBe("conversation-history.txt");
    expect(result.finalPrompt).toContain("conversation-history.txt");
    expect(result.finalPrompt.length).toBeLessThanOrEqual(30_000);
    expect(result.fallbackPromptWithoutDocuments).toBeDefined();
    expect(result.fallbackPromptWithoutDocuments!.length).toBeLessThanOrEqual(30_000);
    expect(result.fallbackPromptWithoutDocuments!).toContain("ANCHOR_FIRST_GOAL");
    expect(result.fallbackPromptWithoutDocuments!).not.toContain("đã được đính kèm trong file `conversation-history.txt`");
  });

  test("WebPromptCompiler KHÔNG đóng gói file đính kèm khi isNewConversation=false", () => {
    const history: NormalizedTurn[] = [
      { role: "user", content: "Start" },
      { role: "assistant", content: "x".repeat(45_000) },
    ];
    const compiler = new WebPromptCompiler({
      assistantName: "Gemini",
      maxPromptChars: 60_000,
    });
    const result = compiler.compile({
      normalized: makeBaseNormalized(history),
      isNewConversation: false,
      allowHistoryAttachment: true,
      historyAttachThresholdChars: 5_000,
      includePersonalization: false,
      includeSkills: false,
    });

    expect(result.documentAttachments).toBeUndefined();
    expect(result.fallbackPromptWithoutDocuments).toBeUndefined();
  });
});

describe("Document Attachments on Web Adapters", () => {
  const sampleDoc: NormalizedDocumentAttachment = {
    name: "conversation-history.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Hello history", "utf8"),
    kind: "conversation_history",
    originalChars: 13,
  };

  test("GeminiAttachments.attachDocuments dùng non-image input và chờ settlement", async () => {
    let uploadedSelector = "";
    let uploadedFiles: Array<{ name: string; mimeType: string }> = [];

    const page = {
      locator: (selector: string) => ({
        first: () => ({
          waitFor: async () => {},
          isVisible: async () => true,
          count: async () => (selector.includes(':not([accept*="image"])') ? 1 : 0),
          setInputFiles: async (files: Array<{ name: string; mimeType: string }>) => {
            uploadedSelector = selector;
            uploadedFiles = files;
          },
        }),
        count: async () => 0,
      }),
      keyboard: { press: async () => {} },
      evaluate: async () => ({
        settled: true,
        hasPreview: true,
        stillLoading: false,
        sendDisabled: false,
      }),
      waitForTimeout: async () => {},
    } as unknown as Page;

    const attachments = new GeminiAttachments();
    const ok = await attachments.attachDocuments(
      page,
      [sampleDoc],
      undefined,
      createFastDriver(),
      { settlementTimeoutMs: 2_000 },
    );

    expect(ok).toBe(true);
    expect(uploadedSelector).toContain(':not([accept*="image"])');
    expect(uploadedFiles).toHaveLength(1);
    expect(uploadedFiles[0]!.name).toBe("conversation-history.txt");
    expect(uploadedFiles[0]!.mimeType).toBe("text/plain");
  });

  test("ChatGptAttachments.attachDocuments dùng documentFileInput và hoàn tất khi settled", async () => {
    let uploadedFiles: Array<{ name: string; mimeType: string }> = [];
    const page = {
      locator: (selector: string) => ({
        first: () => ({
          count: async () => (selector.includes("Attach files") ? 1 : 0),
          setInputFiles: async (files: Array<{ name: string; mimeType: string }>) => {
            uploadedFiles = files;
          },
        }),
      }),
      evaluate: async () => ({ settled: true }),
      waitForTimeout: async () => {},
    } as unknown as Page;

    const ok = await new ChatGptAttachments().attachDocuments(page, [sampleDoc], undefined, {
      settlementTimeoutMs: 1_000,
    });
    expect(ok).toBe(true);
    expect(uploadedFiles[0]!.name).toBe("conversation-history.txt");
  });

  test("ClaudeAttachments.attachDocuments nạp file .txt qua fileInput", async () => {
    let uploadedFiles: Array<{ name: string; mimeType: string }> = [];
    const page = {
      locator: () => ({
        first: () => ({
          count: async () => 1,
          setInputFiles: async (files: Array<{ name: string; mimeType: string }>) => {
            uploadedFiles = files;
          },
        }),
      }),
      evaluate: async () => ({ uploading: false }),
      waitForTimeout: async () => {},
    } as unknown as Page;

    const ok = await new ClaudeAttachments().attachDocuments(page, [sampleDoc], undefined, {
      settlementTimeoutMs: 1_000,
    });
    expect(ok).toBe(true);
    expect(uploadedFiles[0]!.name).toBe("conversation-history.txt");
  });

  test("GeminiBrowserWorker tự fallback sang fallbackPromptWithoutDocuments khi upload .txt lỗi", async () => {
    const worker = new GeminiBrowserWorker() as unknown as {
      attachments: { attachDocuments: () => Promise<boolean> };
      insertPrompt: (
        page: Page,
        promptText: string,
        options: {
          prompt: string;
          documents?: NormalizedDocumentAttachment[];
          fallbackPromptWithoutDocuments?: string;
        },
      ) => Promise<void>;
    };
    worker.attachments = {
      attachDocuments: async () => {
        throw new Error("upload blocked");
      },
    };

    let insertedText = "";
    const fakeLocator = {
      isVisible: async () => true,
      isEnabled: async () => true,
      waitFor: async () => {},
      focus: async () => {},
      click: async () => {},
      boundingBox: async () => ({ x: 10, y: 10, width: 300, height: 80 }),
      fill: async (text: string) => {
        insertedText = text;
      },
      evaluate: async (_fn: unknown, arg?: unknown) => {
        if (typeof arg === "string") {
          insertedText = arg;
          return true;
        }
        return insertedText;
      },
      textContent: async () => insertedText,
      innerText: async () => insertedText,
    };
    const fakePage = {
      locator: (selector: string) => ({
        count: async () => (selector.includes("discovery-card-dialog") ? 0 : 1),
        nth: () => fakeLocator,
        first: () => fakeLocator,
      }),
      evaluate: async (_fn: unknown, arg?: unknown) => {
        if (arg && typeof arg === "object" && "text" in arg) {
          insertedText = String((arg as { text: string }).text);
          return true;
        }
        if (arg && typeof arg === "object" && "selector" in arg) {
          return true;
        }
        return insertedText;
      },
      keyboard: {
        press: async () => {},
        insertText: async (text: string) => {
          insertedText = text;
        },
      },
      waitForTimeout: async () => {},
    } as unknown as Page;

    await worker.insertPrompt(fakePage, "PROMPT_WITH_FILE_REF", {
      prompt: "PROMPT_WITH_FILE_REF",
      documents: [sampleDoc],
      fallbackPromptWithoutDocuments: "FALLBACK_INLINE_PROMPT",
    });

    expect(insertedText).toBe("FALLBACK_INLINE_PROMPT");
  });
});
