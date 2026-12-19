import { z } from "zod";

const SAFE_TURN_TOKEN_RE = /^[A-Za-z0-9_-]{6,128}$/;

// ============================================================================
// Shared Request Schemas (Dùng chung cho cả Runtime Validation & OpenAPI)
// ============================================================================

export const AdminCancelTurnRequestSchema = z
  .object({
    traceId: z
      .string()
      .trim()
      .regex(SAFE_TURN_TOKEN_RE, "Browser turn trace id is invalid")
      .meta({ example: "turn_trace_123456", description: "Trace ID của browser turn cần hủy." }),
    reason: z
      .string()
      .trim()
      .min(1)
      .optional()
      .meta({ example: "manual cancel", description: "Lý do hủy tùy chọn." }),
  })
  .meta({ id: "CancelTurnRequest" });

export const AdminInterruptTurnRequestSchema = z
  .object({
    threadId: z
      .string()
      .trim()
      .regex(SAFE_TURN_TOKEN_RE, "native Codex threadId or turnId is invalid")
      .meta({ example: "thread_123456" }),
    turnId: z
      .string()
      .trim()
      .regex(SAFE_TURN_TOKEN_RE, "native Codex threadId or turnId is invalid")
      .meta({ example: "turn_123456" }),
  })
  .meta({ id: "InterruptTurnRequest" });

export const AdminModelOverrideRequestSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1, "'slug' is required")
      .meta({ example: "gemini/4-neon" }),
    patch: z
      .record(z.string(), z.unknown())
      .meta({ example: { enabled: true, priority: 5 } }),
  })
  .meta({ id: "ModelOverrideRequest" });

export const AdminProviderToggleRequestSchema = z
  .object({
    providerId: z
      .string()
      .trim()
      .min(1, "'providerId' is required")
      .meta({ example: "claude" }),
    enabled: z.boolean().meta({ example: true }),
  })
  .meta({ id: "ProviderToggleRequest" });

export const AdminModelResetRequestSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1, "'slug' must be a non-empty string when provided")
      .optional()
      .meta({ example: "gemini/4-neon" }),
  })
  .meta({ id: "ModelResetRequest" });

export const AdminModelRefreshRequestSchema = z
  .object({
    providerId: z
      .string()
      .trim()
      .min(1, "'providerId' must be a non-empty string when provided")
      .optional()
      .meta({ example: "gemini" }),
    profileId: z
      .string()
      .trim()
      .min(1, "'profileId' must be a non-empty string when provided")
      .optional()
      .meta({ example: "default" }),
  })
  .meta({ id: "ModelRefreshRequest" });

export const AdminLimitsRefreshRequestSchema = z
  .object({
    providerId: z
      .string()
      .trim()
      .min(1, "'providerId' must be a non-empty string when provided")
      .optional()
      .meta({ example: "claude" }),
    profileId: z
      .string()
      .trim()
      .min(1, "'profileId' must be a non-empty string when provided")
      .optional()
      .meta({ example: "default" }),
  })
  .meta({ id: "LimitsRefreshRequest" });

// ============================================================================
// Parameters (Headers, Path, Query)
// ============================================================================

export const GatewayProfileOnlyHeaderSchema = z.object({
  "x-gateway-profile-id": z
    .string()
    .optional()
    .meta({
      description: "Tùy chọn ép hoặc cô lập profile trình duyệt cho request (vd: `default`, `p2`).",
      example: "default",
    }),
});

export const GatewayHeadersSchema = GatewayProfileOnlyHeaderSchema.extend({
  "x-codex-turn-metadata": z
    .string()
    .optional()
    .meta({
      description: "JSON tùy chọn chứa `thread_id` / `turn_id` để giữ chung conversation và sticky profile.",
      example: "{\"thread_id\":\"session-1\"}",
    }),
});

export const GeminiSpeechPathParamsSchema = z.object({
  model: z
    .enum(["gemini-2.5-pro-preview-tts", "gemini-2.5-flash-preview-tts"])
    .meta({
      description: "ID model TTS tương thích Google AI Studio.",
      example: "gemini-2.5-pro-preview-tts",
      override: { default: "gemini-2.5-pro-preview-tts" },
    }),
});

export const GeminiSpeechQueryBaseSchema = z.object({
  key: z
    .string()
    .optional()
    .meta({ description: "Tùy chọn (server bỏ qua, giữ để tương thích URL Gemini SDK)." }),
});

export const GeminiSpeechStreamQuerySchema = GeminiSpeechQueryBaseSchema.extend({
  alt: z
    .enum(["sse"])
    .optional()
    .meta({ description: "Truyền `sse` nếu muốn nhận `text/event-stream` thay cho JSON array." }),
});

// ============================================================================
// Common Error & Status Schemas
// ============================================================================

export const ErrorResponseSchema = z
  .object({
    error: z.object({
      message: z.string(),
      type: z.string(),
      code: z.string().nullable().optional(),
    }),
  })
  .meta({ id: "ErrorResponse" });

export const AdminErrorResponseSchema = z
  .object({
    status: z.literal("error"),
    code: z.string().optional(),
    providerId: z.string().optional(),
    error: z.string(),
  })
  .meta({ id: "AdminErrorResponse" });

export const HealthzResponseSchema = z
  .object({
    status: z.string().meta({ example: "ok" }),
    service: z.string().meta({ example: "codex-chatgpt-web" }),
    version: z.string(),
    mode: z.string().meta({ example: "browser-only" }),
    pid: z.number().int().meta({ example: 12345 }),
    port: z.number().int().meta({ example: 17841 }),
    uptime: z.number().meta({ example: 42.5 }),
    accepting_turns: z.boolean().meta({ example: true }),
    successful_model_catalog_requests: z.number().int().optional(),
    last_successful_model_catalog_request_at: z.string().nullable().optional(),
    model_catalog_requests: z.number().int().optional(),
    last_model_catalog_result: z.record(z.string(), z.unknown()).nullable().optional(),
    active_http_turns: z.number().int().meta({ example: 0 }),
    active_browser_turns: z.number().int().meta({ example: 0 }),
  })
  .meta({ id: "HealthzResponse" });

// ============================================================================
// Models & Limits Schemas
// ============================================================================

export const ModelCatalogItemSchema = z
  .object({
    slug: z.string().meta({ example: "gemini/auto" }),
    display_name: z.string().meta({ example: "Gemini Auto" }),
    description: z.string().optional(),
    default_reasoning_level: z.string().optional().meta({ example: "medium" }),
    supported_reasoning_levels: z.array(z.record(z.string(), z.unknown())).optional(),
    context_window: z.number().int().optional(),
    priority: z.number().int().optional().meta({ example: 0 }),
  })
  .meta({ id: "ModelCatalogItem" });

export const ModelListResponseSchema = z
  .object({
    models: z.array(ModelCatalogItemSchema),
  })
  .meta({ id: "ModelListResponse" });

export const LimitEntrySchema = z
  .object({
    providerId: z.string().meta({ example: "claude" }),
    profileId: z.string().meta({ example: "default" }),
    status: z.string().meta({ example: "ok" }),
    remainingPercent: z.number().nullable().optional(),
    resetAt: z.string().nullable().optional(),
    updatedAt: z.string().optional(),
  })
  .meta({ id: "LimitEntry" });

export const LimitsSnapshotSchema = z
  .object({
    version: z.number().int().meta({ example: 1 }),
    updatedAt: z.string(),
    warningThresholdPercent: z.number().meta({ example: 20 }),
    entries: z.array(LimitEntrySchema),
  })
  .meta({ id: "LimitsSnapshot" });

export const PublicLimitsListResponseSchema = z
  .object({
    object: z.literal("list"),
    version: z.number().int().meta({ example: 1 }),
    updatedAt: z.string(),
    warningThresholdPercent: z.number().meta({ example: 20 }),
    data: z.array(LimitEntrySchema),
  })
  .meta({ id: "PublicLimitsListResponse" });

export const AdminLimitsSnapshotResponseSchema = z
  .object({
    status: z.literal("ok"),
    snapshot: LimitsSnapshotSchema,
  })
  .meta({ id: "AdminLimitsSnapshotResponse" });

export const LimitsRefreshResponseSchema = z
  .object({
    status: z.literal("ok"),
    snapshot: LimitsSnapshotSchema.optional(),
    refreshedCount: z.number().int().optional(),
  })
  .catchall(z.unknown())
  .meta({ id: "LimitsRefreshResponse" });

// ============================================================================
// Responses v1 & v2 Schemas
// ============================================================================

const InputMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system", "developer"]),
  content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
});

export const ResponsesRequestSchema = z
  .object({
    model: z.string().meta({ example: "gemini/auto" }),
    stream: z.boolean().default(false),
    previous_response_id: z.string().nullable().optional(),
    instructions: z.string().nullable().optional(),
    reasoning: z
      .object({
        effort: z.enum(["low", "medium", "high"]).meta({ example: "medium" }),
      })
      .optional(),
    input: z.union([z.string(), z.array(InputMessageSchema)]),
    tools: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .meta({ id: "ResponsesRequest" });

export const ResponsesResponseSchema = z
  .object({
    id: z.string().meta({ example: "resp_01abc123def456" }),
    object: z.literal("response"),
    created_at: z.number().int(),
    status: z.enum(["completed", "failed", "incomplete"]),
    model: z.string().meta({ example: "gemini/auto" }),
    output: z.array(z.record(z.string(), z.unknown())),
    usage: z.object({
      input_tokens: z.number().int(),
      output_tokens: z.number().int(),
      total_tokens: z.number().int(),
    }),
  })
  .meta({ id: "ResponsesResponse" });

export const CompactRequestSchema = z
  .object({
    model: z.string().meta({ example: "gemini/auto" }),
    previous_response_id: z.string().nullable().optional(),
    instructions: z.string().nullable().optional(),
    input: z.union([z.string(), z.array(InputMessageSchema)]).optional(),
  })
  .meta({ id: "CompactRequest" });

export const CompactResponseSchema = z
  .object({
    id: z.string(),
    object: z.literal("response"),
    created_at: z.number().int(),
    status: z.enum(["completed", "failed", "incomplete"]),
    model: z.string(),
    output: z.array(z.record(z.string(), z.unknown())),
    usage: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "CompactResponse" });

export const V2RawResponseRequestSchema = z
  .object({
    model: z.string().meta({ example: "gemini/auto" }),
    prompt: z.string().meta({ example: "Xin chào, trả lời ngắn gọn 1 câu." }),
    reasoning: z.enum(["low", "medium", "high"]).optional().meta({ example: "low" }),
    stream: z
      .literal(false)
      .optional()
      .meta({ description: "Chỉ hỗ trợ non-stream (bỏ trống hoặc `false`)." }),
    conversation_key: z
      .string()
      .nullable()
      .optional()
      .meta({ description: "Khóa phiên hội thoại. Turn 1 có thể bỏ trống để server tự sinh UUID." }),
    conversation_id: z
      .string()
      .nullable()
      .optional()
      .meta({ description: "ID hội thoại đích của provider trên Web UI (tùy chọn)." }),
    images: z
      .array(z.union([z.string(), z.record(z.string(), z.unknown())]))
      .optional()
      .meta({ description: "Tối đa 3 ảnh (`data:image/...;base64,...` hoặc `{ dataUrl / base64, mimeType, name }`)." }),
  })
  .meta({ id: "V2RawResponseRequest" });

export const V2RawResponseSchema = z
  .object({
    id: z.string().meta({ example: "resp_v2_a1b2c3d4e5f6" }),
    object: z.literal("v2.response"),
    model: z.string().meta({ example: "gemini/auto" }),
    provider: z.string().meta({ example: "gemini" }),
    conversation_key: z.string(),
    conversation_id: z.string().nullable(),
    output_text: z.string(),
  })
  .meta({ id: "V2RawResponse" });

// ============================================================================
// Images & Speech Schemas
// ============================================================================

export const ImageGenerationRequestSchema = z
  .object({
    model: z
      .string()
      .optional()
      .meta({
        example: "gemini/4-hydrogen",
        description: "Nên truyền `gemini/4-hydrogen` hoặc `gemini/4-neon` khi gọi từ bên ngoài.",
      }),
    prompt: z
      .string()
      .meta({ example: "A cozy coffee cup on a wooden desk in warm morning sunlight, 16:9" }),
    size: z
      .string()
      .optional()
      .meta({
        example: "2048x1152",
        description: "Kích thước WIDTHxHEIGHT (tự ánh xạ về 1:1, 16:9, 9:16, 4:3, 3:4) hoặc `auto`.",
      }),
    output_format: z.enum(["png", "jpeg", "webp"]).default("png"),
  })
  .meta({ id: "ImageGenerationRequest" });

export const ImageEditJsonRequestSchema = z
  .object({
    model: z.string().optional().meta({ example: "gemini/4-hydrogen" }),
    prompt: z.string().meta({ example: "Change the background to a warm starry night scene" }),
    size: z.string().optional().meta({ example: "2048x1152" }),
    output_format: z.enum(["png", "jpeg", "webp"]).default("png"),
    conversation_url: z
      .string()
      .nullable()
      .optional()
      .meta({ description: "URL đoạn chat Gemini Web để tiếp tục sửa ảnh (tùy chọn)." }),
    images: z.array(
      z.object({
        image_url: z.string(),
      }),
    ),
  })
  .meta({ id: "ImageEditJsonRequest" });

export const ImageEditMultipartRequestSchema = z
  .object({
    model: z.string().optional().meta({ example: "gemini/4-hydrogen" }),
    prompt: z.string().meta({ example: "Make the sky dramatic sunset orange" }),
    size: z.string().optional().meta({ example: "1536x1024" }),
    image: z.string().meta({
      description: "File ảnh nguồn upload dạng multipart binary.",
      override: { type: "string", format: "binary" },
    }),
  })
  .meta({ id: "ImageEditMultipartRequest" });

export const ImageDataItemSchema = z
  .object({
    b64_json: z.string(),
    revised_prompt: z.string().optional(),
  })
  .meta({ id: "ImageDataItem" });

export const ImageResponseSchema = z
  .object({
    created: z.number().int(),
    data: z.array(ImageDataItemSchema),
    output_format: z.enum(["png", "jpeg", "webp"]),
    conversation_id: z.string().optional(),
    conversation_url: z.string().optional(),
  })
  .meta({ id: "ImageResponse" });

export const GeminiSpeechRequestSchema = z
  .object({
    contents: z.array(
      z.object({
        role: z.string().optional().meta({ example: "user" }),
        parts: z.array(
          z.object({
            text: z.string(),
          }),
        ),
      }),
    ),
    generationConfig: z
      .object({
        responseModalities: z.array(z.string()).optional().meta({ example: ["audio"] }),
        temperature: z.number().optional().meta({ example: 1 }),
        speech_config: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  })
  .meta({ id: "GeminiSpeechRequest" });

export const GeminiSpeechChunkResponseSchema = z
  .object({
    candidates: z.array(
      z.object({
        content: z.object({
          role: z.string().meta({ example: "model" }),
          parts: z.array(
            z.object({
              inlineData: z.object({
                mimeType: z.string().meta({ example: "audio/wav" }),
                data: z.string(),
              }),
            }),
          ),
        }),
        finishReason: z.string().optional().meta({ example: "STOP" }),
      }),
    ),
  })
  .meta({ id: "GeminiSpeechChunkResponse" });

// ============================================================================
// Admin Control & Models Response Schemas
// ============================================================================

export const AdminStatusResponseSchema = z
  .object({
    status: z.literal("ok"),
    accepting_turns: z.boolean(),
    active_http_turns: z.number().int(),
    active_browser_turns: z.number().int(),
  })
  .meta({ id: "AdminStatusResponse" });

export const CancelTurnResponseSchema = z
  .object({
    status: z.literal("ok"),
    trace_id: z.string(),
    cancelled_browser_turns: z.number().int(),
    cancelled_broker_turns: z.number().int(),
    cancelled_compaction_runs: z.number().int(),
    active_http_turns: z.number().int(),
    active_browser_turns: z.number().int(),
  })
  .meta({ id: "CancelTurnResponse" });

export const InterruptTurnResponseSchema = z
  .object({
    status: z.literal("ok"),
    cancelled_http_turns: z.number().int(),
    cancelled_browser_turns: z.number().int(),
    cancelled_compaction_runs: z.number().int(),
  })
  .meta({ id: "InterruptTurnResponse" });

export const CancelTurnsResponseSchema = z
  .object({
    status: z.literal("ok"),
    cancelled_http_turns: z.number().int(),
    cancelled_browser_turns: z.number().int(),
    cancelled_compaction_runs: z.number().int(),
    active_http_turns: z.number().int(),
    active_browser_turns: z.number().int(),
  })
  .meta({ id: "CancelTurnsResponse" });

export const ShutdownResponseSchema = z
  .object({
    status: z.enum(["ok", "refused"]),
    accepting_turns: z.boolean(),
    active_http_turns: z.number().int(),
    active_browser_turns: z.number().int(),
  })
  .meta({ id: "ShutdownResponse" });

export const AdminModelsSnapshotResponseSchema = z
  .object({
    status: z.literal("ok"),
    snapshot: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "AdminModelsSnapshotResponse" });

export const ModelRefreshResponseSchema = z
  .object({
    status: z.literal("ok"),
    snapshot: z.record(z.string(), z.unknown()).optional(),
  })
  .catchall(z.unknown())
  .meta({ id: "ModelRefreshResponse" });
