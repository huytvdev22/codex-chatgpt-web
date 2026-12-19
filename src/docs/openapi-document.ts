import { z } from "zod";
import { createDocument, type ZodOpenApiOperationObject, type ZodOpenApiResponseObject } from "zod-openapi";
import { VERSION } from "../version";
import {
  AdminCancelTurnRequestSchema,
  AdminErrorResponseSchema,
  AdminInterruptTurnRequestSchema,
  AdminLimitsRefreshRequestSchema,
  AdminLimitsSnapshotResponseSchema,
  AdminModelOverrideRequestSchema,
  AdminModelRefreshRequestSchema,
  AdminModelResetRequestSchema,
  AdminModelsSnapshotResponseSchema,
  AdminProviderToggleRequestSchema,
  AdminStatusResponseSchema,
  CancelTurnResponseSchema,
  CancelTurnsResponseSchema,
  CompactRequestSchema,
  CompactResponseSchema,
  ErrorResponseSchema,
  GatewayHeadersSchema,
  GatewayProfileOnlyHeaderSchema,
  GeminiSpeechChunkResponseSchema,
  GeminiSpeechPathParamsSchema,
  GeminiSpeechQueryBaseSchema,
  GeminiSpeechRequestSchema,
  GeminiSpeechStreamQuerySchema,
  HealthzResponseSchema,
  ImageEditJsonRequestSchema,
  ImageEditMultipartRequestSchema,
  ImageGenerationRequestSchema,
  ImageResponseSchema,
  InterruptTurnResponseSchema,
  LimitsRefreshResponseSchema,
  ModelListResponseSchema,
  ModelRefreshResponseSchema,
  PublicLimitsListResponseSchema,
  ResponsesRequestSchema,
  ResponsesResponseSchema,
  ShutdownResponseSchema,
  V2RawResponseRequestSchema,
  V2RawResponseSchema,
} from "./api-schemas";

export interface OpenApiBuildOptions {
  /** Origin đang chạy thực tế (vd: `http://127.0.0.1:17841`). */
  serverOrigin?: string;
  /** Ghi đè version hiển thị trong `info.version` (mặc định dùng `VERSION`). */
  version?: string;
}

const ADMIN_SECURITY = [{ BearerAuth: [] }];

function errorResponse(
  description: string,
  code = "invalid_request_error",
  message = description,
): ZodOpenApiResponseObject {
  return {
    description,
    content: {
      "application/json": {
        schema: ErrorResponseSchema,
        example: {
          error: {
            message,
            type: code,
            code,
          },
        },
      },
    },
  };
}

function adminErrorResponse(description: string, code = "MODEL_CONFIG_ERROR"): ZodOpenApiResponseObject {
  return {
    description,
    content: {
      "application/json": {
        schema: AdminErrorResponseSchema,
        example: {
          status: "error",
          code,
          error: description,
        },
      },
    },
  };
}

function adminUnauthorizedResponse(): ZodOpenApiResponseObject {
  return {
    description: "Thiếu hoặc sai Control Bearer token (`Authorization: Bearer <token>`)",
    content: {
      "text/plain": {
        schema: z.string(),
        example: "Unauthorized",
      },
    },
  };
}

function buildResponsesOperation(options: {
  operationId: string;
  tag: string;
  summary: string;
  description: string;
}): ZodOpenApiOperationObject {
  return {
    operationId: options.operationId,
    tags: [options.tag],
    summary: options.summary,
    description: options.description,
    requestParams: {
      header: GatewayHeadersSchema,
    },
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: ResponsesRequestSchema,
          examples: {
            "Gemini Auto (Mặc định, Non-stream)": {
              value: {
                model: "gemini/auto",
                stream: false,
                input: [{ role: "user", content: "Xin chào, trả lời ngắn gọn 1 câu." }],
              },
            },
            "Claude / ChatGPT (Non-stream)": {
              value: {
                model: "claude/sonnet",
                stream: false,
                input: [{ role: "user", content: "1 + 1 bằng mấy?" }],
              },
            },
            "M365 Copilot (SSE Stream)": {
              value: {
                model: "m365-copilot/gpt-5.6",
                stream: true,
                reasoning: { effort: "low" },
                input: [{ role: "user", content: "Viết hàm Hello World bằng TypeScript." }],
              },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description: "JSON `ResponsesResponse` (khi `stream: false`) hoặc `text/event-stream` SSE (khi `stream: true`)",
        content: {
          "application/json": {
            schema: ResponsesResponseSchema,
            example: {
              id: "resp_01abc123def456",
              object: "response",
              created_at: 1797590400,
              status: "completed",
              model: "gemini/auto",
              output: [
                {
                  id: "msg_01abc123",
                  type: "message",
                  status: "completed",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Xin chào! Mình sẵn sàng hỗ trợ bạn.", annotations: [] }],
                },
              ],
              usage: { input_tokens: 18, output_tokens: 12, total_tokens: 30 },
            },
          },
          "text/event-stream": {
            schema: z.string(),
            example: "event: response.created\ndata: {\"type\":\"response.created\"}\n\ndata: [DONE]\n\n",
          },
        },
      },
      "400": errorResponse("Payload JSON không hợp lệ hoặc model không được hỗ trợ"),
      "401": errorResponse("Phiên đăng nhập Web Provider đã hết hạn (cần đăng nhập lại trong Launcher)", "authentication_error"),
      "409": errorResponse("Thiếu continuation state cho `previous_response_id` hoặc xung đột phiên", "conflict_error"),
      "429": errorResponse("Profile đạt giới hạn usage limit / cooldown", "rate_limit_exceeded"),
      "500": errorResponse("Lỗi nội bộ hoặc lỗi protocol phản hồi từ adapter", "server_error"),
      "502": errorResponse("Lỗi kết nối Web Adapter / Browser Worker", "upstream_error"),
      "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
    },
  };
}

function buildCompactOperation(options: {
  operationId: string;
  tag: string;
  summary: string;
  description: string;
}): ZodOpenApiOperationObject {
  return {
    operationId: options.operationId,
    tags: [options.tag],
    summary: options.summary,
    description: options.description,
    requestParams: {
      header: GatewayHeadersSchema,
    },
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: CompactRequestSchema,
          example: {
            model: "gemini/auto",
            input: [{ role: "user", content: "Tóm tắt lại cuộc hội thoại trước đó." }],
          },
        },
      },
    },
    responses: {
      "200": {
        description: "Kết quả compaction chứa item `compaction` đã mã hóa",
        content: {
          "application/json": {
            schema: CompactResponseSchema,
            example: {
              id: "resp_cmp_01abc123",
              object: "response",
              created_at: 1797590400,
              status: "completed",
              model: "gemini/auto",
              output: [{ type: "compaction", id: "cmp_01abc123", encrypted_content: "ocx1:..." }],
              usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
            },
          },
        },
      },
      "400": errorResponse("Payload compaction không hợp lệ hoặc thiếu `model`"),
      "429": errorResponse("Profile đạt giới hạn usage limit / cooldown", "rate_limit_exceeded"),
      "500": errorResponse("Lỗi nội bộ khi thực hiện compaction", "server_error"),
      "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
    },
  };
}

function buildImageGenerationOperation(options: {
  operationId: string;
  tag: string;
  summary: string;
  description: string;
}): ZodOpenApiOperationObject {
  return {
    operationId: options.operationId,
    tags: [options.tag],
    summary: options.summary,
    description: options.description,
    requestParams: {
      header: GatewayHeadersSchema,
    },
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: ImageGenerationRequestSchema,
          examples: {
            "Tạo ảnh 16:9 từ API ngoài": {
              value: {
                model: "gemini/4-hydrogen",
                prompt: "A minimalist studio podcast microphone on a warm oak table, cinematic lighting, 16:9",
                size: "2048x1152",
              },
            },
            "Tạo ảnh vuông 1:1": {
              value: {
                model: "gemini/4-hydrogen",
                prompt: "Cute orange cat sitting beside a notebook",
                size: "1024x1024",
              },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description: "JSON chuẩn OpenAI Images chứa `b64_json` và metadata conversation",
        content: {
          "application/json": {
            schema: ImageResponseSchema,
            example: {
              created: 1797590400,
              data: [
                {
                  b64_json: "iVBORw0KGgoAAAANSUhEUgAA...",
                  revised_prompt: "A minimalist studio podcast microphone on a warm oak table, cinematic lighting, 16:9",
                },
              ],
              output_format: "png",
              conversation_id: "gem_img_conv_001",
              conversation_url: "https://gemini.google.com/app/gem_img_conv_001",
            },
          },
        },
      },
      "400": errorResponse("Payload không hợp lệ, dùng tùy chọn không hỗ trợ (GIF/transparent), hoặc model không phải Gemini"),
      "401": errorResponse("Phiên đăng nhập Gemini đã hết hạn", "authentication_error"),
      "422": errorResponse("Gemini Web từ chối tạo ảnh (policy refusal)", "unprocessable_entity"),
      "429": errorResponse("Hết hạn mức tạo ảnh trên profile Gemini", "rate_limit_exceeded"),
      "502": errorResponse("Lỗi từ Gemini Image Worker / Launcher CDP", "upstream_error"),
      "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
    },
  };
}

function buildImageEditOperation(options: {
  operationId: string;
  tag: string;
  summary: string;
  description: string;
}): ZodOpenApiOperationObject {
  return {
    operationId: options.operationId,
    tags: [options.tag],
    summary: options.summary,
    description: options.description,
    requestParams: {
      header: GatewayHeadersSchema,
    },
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: ImageEditJsonRequestSchema,
          example: {
            model: "gemini/4-hydrogen",
            prompt: "Change lighting to warm sunset glow while keeping the main subject unchanged",
            size: "2048x1152",
            images: [
              {
                image_url:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
              },
            ],
          },
        },
        "multipart/form-data": {
          schema: ImageEditMultipartRequestSchema,
        },
      },
    },
    responses: {
      "200": {
        description: "JSON chuẩn OpenAI Images chứa ảnh sau chỉnh sửa (`b64_json`)",
        content: {
          "application/json": {
            schema: ImageResponseSchema,
            example: {
              created: 1797590450,
              data: [
                {
                  b64_json: "iVBORw0KGgoAAAANSUhEUgAA...",
                  revised_prompt: "Change lighting to warm sunset glow while keeping the main subject unchanged",
                },
              ],
              output_format: "png",
              conversation_id: "gem_img_conv_001",
              conversation_url: "https://gemini.google.com/app/gem_img_conv_001",
            },
          },
        },
      },
      "400": errorResponse("Payload không hợp lệ, gửi `mask`/`gif`/`transparent`, thiếu ảnh nguồn, hoặc không phải Gemini"),
      "401": errorResponse("Phiên đăng nhập Gemini đã hết hạn", "authentication_error"),
      "422": errorResponse("Gemini Web từ chối chỉnh sửa ảnh", "unprocessable_entity"),
      "429": errorResponse("Hết hạn mức chỉnh sửa ảnh trên profile Gemini", "rate_limit_exceeded"),
      "502": errorResponse("Lỗi từ Gemini Image Worker / Launcher CDP", "upstream_error"),
      "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
    },
  };
}

function buildGeminiSpeechOperation(streamMode: boolean): ZodOpenApiOperationObject {
  const sampleText =
    "Read the following transcript based on the audio profile and director's note.\n\n" +
    "# Audio Profile\nFor Speaker 1: An authoritative main news anchor.\nFor Speaker 2: A professional field correspondent.\n\n" +
    "# Director's note\nFor Speaker 1: Style: Vocal Smile. Pace: Rapid Fire. Accent: American (Gen).\nFor Speaker 2: Style: Newscaster. Pace: Rapid Fire. Accent: American (Gen).\n\n" +
    "## Scene:\nA high-quality recording studio, two friends talking casually into dynamic mics.\n\n" +
    "## Sample Context:\nPodcast style. Fast, slightly overlapping pacing. Tone is energetic, conversational, and warm.\n\n" +
    "## Transcript:\nSpeaker 1: [enthusiastic] Welcome back to the show! Today we're diving into the intersection of AI and creative expression.\n" +
    "Speaker 2: [agreement] Exactly. I've got so many thoughts on what happened this week.";

  const sampleChunk = {
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ inlineData: { mimeType: "audio/wav", data: "UklGRiQAAABXQVZFZm10..." } }],
        },
        finishReason: "STOP",
      },
    ],
  };

  return {
    operationId: streamMode ? "streamGeminiSpeech" : "generateGeminiSpeech",
    tags: ["Gemini Speech (TTS)"],
    summary: streamMode
      ? "Tạo Podcast / Speech dạng streamGenerateContent (không cần GEMINI_API_KEY)"
      : "Tạo Podcast / Speech dạng generateContent non-stream (không cần GEMINI_API_KEY)",
    description:
      "Nhận payload chuẩn Gemini `generateContent` / `streamGenerateContent` (`contents`, `generationConfig.speech_config.multi_speaker_voice_config`, `temperature`) và điều khiển trang Google AI Studio Speech Generation (`/generate-speech`) qua Launcher đã đăng nhập.\n\n" +
      "- **Không cần API key thật:** query `?key=...` được giữ để tương thích SDK nhưng phía server bỏ qua.\n" +
      "- **Thứ tự Speaker tự động:** khớp đúng tên `speaker` (`Speaker 1`, `Speaker 2`) trong panel Speaker settings ngay cả khi dòng đầu của transcript là `Speaker 2:`.\n" +
      "- **Đầu ra:** trả về audio WAV base64 trong `candidates[0].content.parts[0].inlineData`.",
    requestParams: {
      path: GeminiSpeechPathParamsSchema,
      query: streamMode ? GeminiSpeechStreamQuerySchema : GeminiSpeechQueryBaseSchema,
      header: GatewayProfileOnlyHeaderSchema,
    },
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: GeminiSpeechRequestSchema,
          example: {
            contents: [{ role: "user", parts: [{ text: sampleText }] }],
            generationConfig: {
              responseModalities: ["audio"],
              temperature: 1,
              speech_config: {
                multi_speaker_voice_config: {
                  speaker_voice_configs: [
                    { speaker: "Speaker 1", voice_config: { prebuilt_voice_config: { voice_name: "Puck" } } },
                    { speaker: "Speaker 2", voice_config: { prebuilt_voice_config: { voice_name: "Zephyr" } } },
                  ],
                },
              },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description: streamMode
          ? "JSON array chuẩn Gemini `streamGenerateContent` (hoặc `text/event-stream` nếu `?alt=sse`) chứa `inlineData` audio WAV base64"
          : "JSON object chuẩn Gemini `generateContent` chứa `inlineData` audio WAV base64",
        content: streamMode
          ? {
              "application/json": {
                schema: z.array(GeminiSpeechChunkResponseSchema),
                example: [sampleChunk],
              },
              "text/event-stream": {
                schema: z.string(),
                example: "data: {\"candidates\":[...]}\n\n",
              },
            }
          : {
              "application/json": {
                schema: GeminiSpeechChunkResponseSchema,
                example: sampleChunk,
              },
            },
      },
      "400": errorResponse("Payload không hợp lệ hoặc model TTS không hợp lệ"),
      "401": errorResponse("Phiên đăng nhập Google AI Studio đã hết hạn", "authentication_error"),
      "429": errorResponse("Hết hạn mức TTS trên profile AI Studio", "rate_limit_exceeded"),
      "502": errorResponse("Lỗi từ Google AI Studio Web UI (vd: permission denied)", "upstream_error"),
      "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
    },
  };
}

/**
 * Tạo đặc tả OpenAPI 3.0.3 chuẩn thông qua `zod-openapi` từ các shared Zod v4 schemas.
 */
export function buildOpenApiDocument(options: OpenApiBuildOptions = {}) {
  const resolvedVersion = options.version ?? VERSION;
  const candidateServers: Array<{ url: string; description: string }> = [];

  if (options.serverOrigin) {
    candidateServers.push({
      url: options.serverOrigin,
      description: "Current Running Server",
    });
  }

  const defaults = [
    { url: "http://127.0.0.1:17841", description: "Packaged App / CLI (bun run start)" },
    { url: "http://127.0.0.1:17842", description: "Source / Dev Launcher (bun run launcher:start)" },
  ];
  for (const item of defaults) {
    if (!candidateServers.some(existing => existing.url === item.url)) {
      candidateServers.push(item);
    }
  }

  return createDocument({
    openapi: "3.0.3",
    info: {
      title: "Codex Web GPT — Local Multi-Provider API Gateway",
      version: resolvedVersion,
      description:
        "Local HTTP API Gateway chạy trên `127.0.0.1:17841` (Packaged/CLI) hoặc `127.0.0.1:17842` (Source/Dev Launcher). " +
        "Hỗ trợ điều phối nhiều Web Provider (`gemini/*` mặc định `gemini/auto`, `claude/*`, `chatgpt/*`, `ai-studio/*`, `duck-ai/*`, `m365-copilot/*`) sau khi đăng nhập trong Launcher.\n\n" +
        "- **Cô lập profile theo request:** truyền header `x-gateway-profile-id` (vd: `default`, `p2`).\n" +
        "- **Sticky conversation / thread:** truyền header `x-codex-turn-metadata` chứa JSON `{\"thread_id\":\"...\"}`.",
    },
    servers: candidateServers,
    tags: [
      { name: "Health & Docs", description: "Kiểm tra sức khỏe server và tải tài liệu OpenAPI JSON" },
      { name: "Responses API", description: "Endpoint chuẩn OpenAI Responses API cho Codex và client bên ngoài" },
      { name: "Responses v2 (Raw)", description: "Endpoint raw passthrough non-stream, không bọc prompt hệ thống và duy trì target conversation" },
      { name: "Gemini Images", description: "Endpoint tạo và chỉnh sửa ảnh chuẩn OpenAI chạy qua Gemini Web UI (yêu cầu model `gemini/*`)" },
      { name: "Gemini Speech (TTS)", description: "Endpoint tương thích Gemini Text-to-Speech / Podcast chạy qua Google AI Studio UI" },
      { name: "Assistant Client (Isolated)", description: "Cụm API cô lập cho Telegram Assistant & client độc lập (không đụng `~/.codex/config.toml`)" },
      { name: "Admin Models", description: "Quản lý danh mục model, bật/tắt theo provider, override và Auto-Discovery (cần Control Bearer token)" },
      { name: "Admin Control", description: "Điều khiển vòng đời server, hủy turn và kiểm tra hạn mức tài khoản (cần Control Bearer token)" },
    ],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Control Token (chỉ bắt buộc cho các endpoint `/admin/*`).",
        },
      },
    },
    paths: {
      "/healthz": {
        get: {
          operationId: "getHealthz",
          tags: ["Health & Docs"],
          summary: "Kiểm tra sức khỏe server",
          responses: {
            "200": {
              description: "Server đang hoạt động",
              content: {
                "application/json": {
                  schema: HealthzResponseSchema,
                  example: {
                    status: "ok",
                    service: "codex-chatgpt-web",
                    version: resolvedVersion,
                    mode: "browser-only",
                    pid: 12345,
                    port: 17841,
                    uptime: 42.5,
                    accepting_turns: true,
                    active_http_turns: 0,
                    active_browser_turns: 0,
                  },
                },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          operationId: "getOpenApiSpec",
          tags: ["Health & Docs"],
          summary: "Tải đặc tả OpenAPI 3.0.3 dạng JSON",
          description: "Endpoint máy đọc (`application/json`). Alias tương thích: `GET /swagger.json`.",
          responses: {
            "200": {
              description: "Tài liệu OpenAPI 3.0.3 đầy đủ dạng JSON",
              content: {
                "application/json": {
                  schema: z.record(z.string(), z.unknown()),
                },
              },
            },
          },
        },
      },
      "/v1/models": {
        get: {
          operationId: "listModels",
          tags: ["Responses API"],
          summary: "Lấy danh sách model (Web Providers + Native Catalog)",
          description: "Đồng bộ `catalog.json` và trả về danh sách model đang bật kèm `ETag`.",
          responses: {
            "200": {
              description: "Danh sách model chuẩn catalog",
              content: {
                "application/json": {
                  schema: ModelListResponseSchema,
                  example: {
                    models: [
                      {
                        slug: "gemini/auto",
                        display_name: "Gemini Auto",
                        priority: 0,
                        default_reasoning_level: "medium",
                      },
                    ],
                  },
                },
              },
            },
            "500": errorResponse("Không đọc được cấu hình hoặc dựng catalog thất bại", "server_error"),
            "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
          },
        },
      },
      "/v1/limits": {
        get: {
          operationId: "listPublicLimits",
          tags: ["Responses API"],
          summary: "Tra cứu cache hạn mức tài khoản theo provider & profile (read-only, không mở tab trình duyệt)",
          responses: {
            "200": {
              description: "Danh sách snapshot hạn mức mới nhất trong cache",
              content: {
                "application/json": {
                  schema: PublicLimitsListResponseSchema,
                  example: {
                    object: "list",
                    version: 1,
                    updatedAt: "2026-12-18T10:00:00.000Z",
                    warningThresholdPercent: 20,
                    data: [],
                  },
                },
              },
            },
          },
        },
      },
      "/v1/responses": {
        post: buildResponsesOperation({
          operationId: "createResponse",
          tag: "Responses API",
          summary: "Gửi prompt tới Web Provider qua chuẩn OpenAI Responses API",
          description:
            "Hỗ trợ đa provider (`gemini/auto`, `claude/*`, `chatgpt/*`, `ai-studio/*`, `duck-ai/*`, `m365-copilot/*`). " +
            "Đặt `stream: false` để nhận 1 JSON hoàn chỉnh khi test. Lưu ý: `GET /v1/responses` trả `426` để Codex CLI fallback về HTTP SSE.",
        }),
      },
      "/v1/responses/compact": {
        post: buildCompactOperation({
          operationId: "compactResponses",
          tag: "Responses API",
          summary: "Nén ngữ cảnh hội thoại (Context Compaction)",
          description: "Tổng hợp lịch sử hội thoại thành item `compaction` rút gọn cho Codex CLI.",
        }),
      },
      "/v2/responses": {
        post: {
          operationId: "createRawResponseV2",
          tags: ["Responses v2 (Raw)"],
          summary: "Raw Passthrough Non-Stream tới Web Adapter & duy trì Target Conversation",
          description:
            "Gửi nguyên văn chuỗi `prompt` tới Web UI (bỏ qua prompt builder và strict response parser) và chỉ trả về JSON non-stream (`stream: true` sẽ trả lỗi 400).\n\n" +
            "**Cách duy trì cuộc hội thoại (Conversation):**\n" +
            "- **Turn 1 (Server tự quản lý - khuyên dùng):** Không truyền `conversation_key` và `conversation_id`. Server tự sinh UUID `conversation_key`, mở New Chat, lưu map `conversation_key -> conversation_id` xuống đĩa và trả về cả 2 trong JSON.\n" +
            "- **Turn 1 (Client tự đặt key):** Có thể truyền sẵn `conversation_key` tùy ý (bỏ trống `conversation_id`). Server mở New Chat và gắn vào key đó.\n" +
            "- **Turn 2+:** Truyền lại `conversation_key` (hoặc `conversation_id`) nhận từ Turn 1 để tiếp tục đúng đoạn chat đó (tự mở lại đúng URL cuộc chat ngay cả khi tab bị đóng hoặc Launcher restart).\n" +
            "- **Concurrency:** Nếu đang có 1 lượt chạy trên cùng `conversation_key` / `conversation_id`, request song song tiếp theo sẽ trả về `409 Conflict`.",
          requestParams: {
            header: GatewayProfileOnlyHeaderSchema,
          },
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: V2RawResponseRequestSchema,
                examples: {
                  "Turn 1 — New Chat (Bỏ trống conversation_key & conversation_id)": {
                    value: {
                      model: "gemini/auto",
                      prompt: "Tôi tên là Huy. Hãy nhớ tên tôi và chào lại 1 câu.",
                      reasoning: "low",
                    },
                  },
                  "Turn 2+ — Tiếp tục bằng conversation_key": {
                    value: {
                      model: "gemini/auto",
                      prompt: "Tên tôi là gì?",
                      conversation_key: "<paste conversation_key từ Turn 1>",
                    },
                  },
                  "Turn 2+ — Tiếp tục bằng conversation_id": {
                    value: {
                      model: "m365-copilot/gpt-5.6",
                      prompt: "Tóm tắt lại cuộc trò chuyện trên.",
                      conversation_id: "<paste conversation_id từ Turn 1>",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "JSON kết quả raw non-stream",
              content: {
                "application/json": {
                  schema: V2RawResponseSchema,
                  example: {
                    id: "resp_v2_a1b2c3d4e5f6",
                    object: "v2.response",
                    model: "gemini/auto",
                    provider: "gemini",
                    conversation_key: "550e8400-e29b-41d4-a716-446655440000",
                    conversation_id: "123e4567-e89b-12d3-a456-426614174000",
                    output_text: "Chào Huy! Rất vui được hỗ trợ bạn.",
                  },
                },
              },
            },
            "400": errorResponse("Payload không hợp lệ hoặc truyền `stream: true`"),
            "401": errorResponse("Phiên đăng nhập Web Provider đã hết hạn", "authentication_error"),
            "409": errorResponse("Xung đột: đang có lượt chạy song song trên cùng conversation hoặc `conversation_key` không khớp `conversation_id`", "conflict_error"),
            "429": errorResponse("Profile đạt giới hạn usage limit / cooldown", "rate_limit_exceeded"),
            "502": errorResponse("Lỗi từ Web Adapter / Browser Worker", "upstream_error"),
            "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
          },
        },
      },
      "/v1/images/generations": {
        post: buildImageGenerationOperation({
          operationId: "generateImage",
          tag: "Gemini Images",
          summary: "Tạo ảnh qua Gemini Web (tương thích OpenAI Images API)",
          description:
            "Chuyển yêu cầu tạo ảnh sang Gemini Web UI (`Create image`), tự động chọn tỉ lệ khung hình (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`) và trích xuất ảnh gốc dạng `b64_json`.\n\n" +
            "- **Gọi từ API bên ngoài:** truyền rõ `model: \"gemini/4-hydrogen\"` (hoặc model `gemini/*` đang bật).\n" +
            "- **Nối tiếp tạo → sửa ảnh cùng conversation:** gửi kèm header `x-codex-turn-metadata: {\"thread_id\":\"...\"}` hoặc dùng `conversation_url` trả về.\n" +
            "- **Fail-fast `400`:** từ chối `gif`, `output_format: \"gif\"`, `background: \"transparent\"`, `transparent_background: true`, và các provider khác Gemini.",
        }),
      },
      "/v1/images/edits": {
        post: buildImageEditOperation({
          operationId: "editImage",
          tag: "Gemini Images",
          summary: "Chỉnh sửa ảnh qua Gemini Web (hỗ trợ JSON data URL & multipart/form-data)",
          description:
            "Upload 1 hoặc nhiều ảnh nguồn lên Gemini Web và thực hiện chỉnh sửa bằng câu lệnh.\n\n" +
            "- **JSON mode:** truyền `images: [{ \"image_url\": \"data:image/png;base64,...\" }]`.\n" +
            "- **Multipart mode:** upload file ảnh qua field `image` / `image[]` / `images`.\n" +
            "- **Fail-fast `400`:** không hỗ trợ `mask` bitmap, `gif`, hoặc nền `transparent`.",
        }),
      },
      "/v1beta/models/{model}:streamGenerateContent": {
        post: buildGeminiSpeechOperation(true),
      },
      "/v1beta/models/{model}:generateContent": {
        post: buildGeminiSpeechOperation(false),
      },
      "/clients/assistant/v1/models": {
        get: {
          operationId: "listAssistantModels",
          tags: ["Assistant Client (Isolated)"],
          summary: "Lấy danh sách model cô lập cho Assistant / Telegram (read-only)",
          description: "Đọc trực tiếp từ `ModelCatalog` mà không chạm vào `~/.codex/config.toml` của Codex Desktop/VS Code.",
          responses: {
            "200": {
              description: "Danh sách model chuẩn catalog",
              content: {
                "application/json": {
                  schema: ModelListResponseSchema,
                  example: {
                    models: [{ slug: "gemini/auto", display_name: "Gemini Auto", priority: 0 }],
                  },
                },
              },
            },
            "500": errorResponse("Lỗi dựng danh mục model", "server_error"),
            "503": errorResponse("Server đang ở trạng thái draining", "server_error"),
          },
        },
      },
      "/clients/assistant/v1/responses": {
        post: buildResponsesOperation({
          operationId: "createAssistantResponse",
          tag: "Assistant Client (Isolated)",
          summary: "Responses API cô lập cho Assistant / Telegram",
          description:
            "Sử dụng `AssistantResponsesService` và bộ prompt Strict `<webResponse>` riêng biệt cho Assistant/Telegram. " +
            "Lưu ý: `GET /clients/assistant/v1/responses` trả `426` để Codex fallback về HTTP SSE.",
        }),
      },
      "/clients/assistant/v1/responses/compact": {
        post: buildCompactOperation({
          operationId: "compactAssistantResponses",
          tag: "Assistant Client (Isolated)",
          summary: "Nén ngữ cảnh hội thoại cho Assistant / Telegram",
          description: "Phiên bản cô lập của `/v1/responses/compact` dành cho client Assistant.",
        }),
      },
      "/clients/assistant/v1/images/generations": {
        post: buildImageGenerationOperation({
          operationId: "generateAssistantImage",
          tag: "Assistant Client (Isolated)",
          summary: "Tạo ảnh qua Gemini Web cho Assistant / Telegram (cô lập cấu hình)",
          description: "Tương tự `/v1/images/generations` nhưng không fallback đọc `~/.codex/config.toml`.",
        }),
      },
      "/clients/assistant/v1/images/edits": {
        post: buildImageEditOperation({
          operationId: "editAssistantImage",
          tag: "Assistant Client (Isolated)",
          summary: "Chỉnh sửa ảnh qua Gemini Web cho Assistant / Telegram (cô lập cấu hình)",
          description: "Tương tự `/v1/images/edits` nhưng không fallback đọc `~/.codex/config.toml`.",
        }),
      },
      "/admin/models": {
        get: {
          operationId: "adminGetModels",
          tags: ["Admin Models"],
          summary: "Đọc snapshot danh mục model & trạng thái ON/OFF",
          security: ADMIN_SECURITY,
          responses: {
            "200": {
              description: "Snapshot cấu hình và trạng thái model",
              content: {
                "application/json": {
                  schema: AdminModelsSnapshotResponseSchema,
                  example: { status: "ok", snapshot: { models: [] } },
                },
              },
            },
            "401": adminUnauthorizedResponse(),
          },
        },
      },
      "/admin/models/override": {
        put: {
          operationId: "adminUpdateModelOverride",
          tags: ["Admin Models"],
          summary: "Cập nhật bật/tắt hoặc override metadata của một model",
          security: ADMIN_SECURITY,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: AdminModelOverrideRequestSchema,
                example: { slug: "gemini/4-neon", patch: { enabled: true, priority: 5 } },
              },
            },
          },
          responses: {
            "200": {
              description: "Đã cập nhật override model",
              content: { "application/json": { schema: AdminModelsSnapshotResponseSchema } },
            },
            "400": adminErrorResponse("Thiếu `slug` hoặc `patch` không hợp lệ"),
            "401": adminUnauthorizedResponse(),
            "404": adminErrorResponse("Không tìm thấy model theo `slug`", "MODEL_NOT_FOUND"),
            "409": adminErrorResponse("Provider đang bận xử lý turn", "PROVIDER_BUSY"),
            "500": adminErrorResponse("Lỗi cập nhật cấu hình model"),
          },
        },
      },
      "/admin/models/provider-toggle": {
        put: {
          operationId: "adminToggleProviderModels",
          tags: ["Admin Models"],
          summary: "Bật/tắt toàn bộ model khả dụng của một provider",
          security: ADMIN_SECURITY,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: AdminProviderToggleRequestSchema,
                example: { providerId: "claude", enabled: true },
              },
            },
          },
          responses: {
            "200": {
              description: "Đã cập nhật trạng thái provider",
              content: { "application/json": { schema: AdminModelsSnapshotResponseSchema } },
            },
            "400": adminErrorResponse("Thiếu `providerId` hoặc `enabled` không phải boolean"),
            "401": adminUnauthorizedResponse(),
            "409": adminErrorResponse("Provider đang bận xử lý turn", "PROVIDER_BUSY"),
            "500": adminErrorResponse("Lỗi cập nhật cấu hình provider"),
          },
        },
      },
      "/admin/models/reset": {
        post: {
          operationId: "adminResetModels",
          tags: ["Admin Models"],
          summary: "Khôi phục 1 model hoặc toàn bộ danh mục về mặc định",
          security: ADMIN_SECURITY,
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: AdminModelResetRequestSchema,
                example: { slug: "gemini/4-neon" },
              },
            },
          },
          responses: {
            "200": {
              description: "Đã khôi phục cấu hình model",
              content: { "application/json": { schema: AdminModelsSnapshotResponseSchema } },
            },
            "400": adminErrorResponse("`slug` không hợp lệ"),
            "401": adminUnauthorizedResponse(),
            "404": adminErrorResponse("Không tìm thấy model cần reset", "MODEL_NOT_FOUND"),
            "500": adminErrorResponse("Lỗi khôi phục danh mục model"),
          },
        },
      },
      "/admin/models/refresh": {
        post: {
          operationId: "adminRefreshModels",
          tags: ["Admin Models"],
          summary: "Kích hoạt Auto-Discovery quét model sống theo profile hoặc toàn bộ profile đã đăng nhập",
          description:
            "Truyền `providerId` + `profileId` để quét riêng 1 profile; chỉ truyền `providerId` để quét lần lượt mọi profile đã đăng nhập của provider đó; bỏ trống để quét tất cả provider.",
          security: ADMIN_SECURITY,
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: AdminModelRefreshRequestSchema,
                example: { providerId: "gemini", profileId: "default" },
              },
            },
          },
          responses: {
            "200": {
              description: "Kết quả quét model sống từ trình duyệt",
              content: {
                "application/json": {
                  schema: ModelRefreshResponseSchema,
                  example: { status: "ok" },
                },
              },
            },
            "400": adminErrorResponse("`providerId` không hợp lệ"),
            "401": adminUnauthorizedResponse(),
            "409": adminErrorResponse("Provider đang bận xử lý turn", "PROVIDER_BUSY"),
            "500": adminErrorResponse("Lỗi khi quét model sống"),
          },
        },
      },
      "/admin/drain": {
        post: {
          operationId: "adminDrain",
          tags: ["Admin Control"],
          summary: "Ngừng nhận turn mới (drain)",
          security: ADMIN_SECURITY,
          responses: {
            "200": {
              description: "Đã bật chế độ drain",
              content: {
                "application/json": {
                  schema: AdminStatusResponseSchema,
                  example: {
                    status: "ok",
                    accepting_turns: false,
                    active_http_turns: 0,
                    active_browser_turns: 0,
                  },
                },
              },
            },
            "401": adminUnauthorizedResponse(),
          },
        },
      },
      "/admin/resume": {
        post: {
          operationId: "adminResume",
          tags: ["Admin Control"],
          summary: "Tiếp tục nhận turn mới (resume)",
          security: ADMIN_SECURITY,
          responses: {
            "200": {
              description: "Đã mở lại nhận turn mới",
              content: {
                "application/json": {
                  schema: AdminStatusResponseSchema,
                  example: {
                    status: "ok",
                    accepting_turns: true,
                    active_http_turns: 0,
                    active_browser_turns: 0,
                  },
                },
              },
            },
            "401": adminUnauthorizedResponse(),
          },
        },
      },
      "/admin/cancel-turn": {
        post: {
          operationId: "adminCancelTurn",
          tags: ["Admin Control"],
          summary: "Hủy 1 browser turn theo traceId",
          security: ADMIN_SECURITY,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: AdminCancelTurnRequestSchema,
                example: { traceId: "turn_trace_123456", reason: "manual cancel" },
              },
            },
          },
          responses: {
            "200": {
              description: "Đã gửi tín hiệu hủy browser turn",
              content: {
                "application/json": {
                  schema: CancelTurnResponseSchema,
                  example: {
                    status: "ok",
                    trace_id: "turn_trace_123456",
                    cancelled_browser_turns: 1,
                    cancelled_broker_turns: 0,
                    cancelled_compaction_runs: 0,
                    active_http_turns: 0,
                    active_browser_turns: 0,
                  },
                },
              },
            },
            "400": adminErrorResponse("`traceId` không hợp lệ", "INVALID_TRACE_ID"),
            "401": adminUnauthorizedResponse(),
          },
        },
      },
      "/admin/interrupt-turn": {
        post: {
          operationId: "adminInterruptTurn",
          tags: ["Admin Control"],
          summary: "Ngắt 1 HTTP turn theo threadId & turnId",
          security: ADMIN_SECURITY,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: AdminInterruptTurnRequestSchema,
                example: { threadId: "thread_123456", turnId: "turn_123456" },
              },
            },
          },
          responses: {
            "200": {
              description: "Đã gửi tín hiệu ngắt HTTP turn",
              content: {
                "application/json": {
                  schema: InterruptTurnResponseSchema,
                  example: {
                    status: "ok",
                    cancelled_http_turns: 1,
                    cancelled_browser_turns: 0,
                    cancelled_compaction_runs: 0,
                  },
                },
              },
            },
            "400": adminErrorResponse("`threadId` hoặc `turnId` không hợp lệ", "INVALID_ID"),
            "401": adminUnauthorizedResponse(),
          },
        },
      },
      "/admin/cancel-turns": {
        post: {
          operationId: "adminCancelTurns",
          tags: ["Admin Control"],
          summary: "Hủy toàn bộ active turns",
          security: ADMIN_SECURITY,
          responses: {
            "200": {
              description: "Đã hủy toàn bộ HTTP & browser turns đang chạy",
              content: {
                "application/json": {
                  schema: CancelTurnsResponseSchema,
                  example: {
                    status: "ok",
                    cancelled_http_turns: 0,
                    cancelled_browser_turns: 0,
                    cancelled_compaction_runs: 0,
                    active_http_turns: 0,
                    active_browser_turns: 0,
                  },
                },
              },
            },
            "401": adminUnauthorizedResponse(),
          },
        },
      },
      "/admin/shutdown": {
        post: {
          operationId: "adminShutdown",
          tags: ["Admin Control"],
          summary: "Tắt server an toàn (yêu cầu đã drain và không còn active turn)",
          security: ADMIN_SECURITY,
          responses: {
            "200": {
              description: "Đang tắt server an toàn",
              content: {
                "application/json": {
                  schema: ShutdownResponseSchema,
                  example: {
                    status: "ok",
                    accepting_turns: false,
                    active_http_turns: 0,
                    active_browser_turns: 0,
                  },
                },
              },
            },
            "401": adminUnauthorizedResponse(),
            "409": {
              description: "Từ chối tắt vì server chưa drain hoặc vẫn còn turn đang chạy",
              content: {
                "application/json": {
                  schema: ShutdownResponseSchema,
                  example: {
                    status: "refused",
                    accepting_turns: true,
                    active_http_turns: 1,
                    active_browser_turns: 0,
                  },
                },
              },
            },
          },
        },
      },
      "/admin/limits": {
        get: {
          operationId: "adminGetLimits",
          tags: ["Admin Control"],
          summary: "Đọc snapshot hạn mức tài khoản theo từng provider & profile",
          security: ADMIN_SECURITY,
          responses: {
            "200": {
              description: "Snapshot hạn mức đầy đủ",
              content: {
                "application/json": {
                  schema: AdminLimitsSnapshotResponseSchema,
                  example: {
                    status: "ok",
                    snapshot: {
                      version: 1,
                      updatedAt: "2026-12-18T10:00:00.000Z",
                      warningThresholdPercent: 20,
                      entries: [],
                    },
                  },
                },
              },
            },
            "401": adminUnauthorizedResponse(),
          },
        },
      },
      "/admin/limits/refresh": {
        post: {
          operationId: "adminRefreshLimits",
          tags: ["Admin Control"],
          summary: "Kích hoạt kiểm tra live limit cho 1 profile/provider hoặc tất cả",
          security: ADMIN_SECURITY,
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: AdminLimitsRefreshRequestSchema,
                example: { providerId: "claude", profileId: "default" },
              },
            },
          },
          responses: {
            "200": {
              description: "Đã cập nhật snapshot hạn mức",
              content: {
                "application/json": {
                  schema: LimitsRefreshResponseSchema,
                  example: { status: "ok", refreshedCount: 1 },
                },
              },
            },
            "400": adminErrorResponse("Payload không hợp lệ"),
            "401": adminUnauthorizedResponse(),
            "404": adminErrorResponse("Provider/profile không tồn tại", "NOT_FOUND"),
            "409": adminErrorResponse("Provider đang bận xử lý turn", "PROVIDER_BUSY"),
          },
        },
      },
    },
  });
}
