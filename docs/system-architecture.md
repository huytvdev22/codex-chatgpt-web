# Kiến trúc hệ thống Codex Hub

> **Status:** Current
>
> **Last verified:** 2026-12-14
>
> **Verified against commit:** `6314fc1`
>
> **Project version:** `6.19.13`
>
> **Source of truth:** Source code, tests, `package.json` và `launcher/package.json`

## 1. Phạm vi tài liệu

Tài liệu này mô tả kiến trúc đang được thể hiện trực tiếp trong mã nguồn:

- Local Responses API server.
- Provider routing và adapter contract.
- 5 Web Adapter hiện có (`m365-copilot`, `chatgpt`, `gemini`, `ai-studio`, `duck-ai`).
- Responses continuation và compaction.
- Multi-Profile isolation, sticky routing, cooldown & failover (`src/limits/`).
- Các phân hệ mở rộng: Assistant API, Images, Gemini Speech, Usage, MCP Servers, Skills, Personalization.
- Electron Launcher, `FreshSurfacePool` và browser surface ownership.
- Operational logging, Response Parse Diagnostics và `TurnTraceRecorder`.
- Build, test và architectural gates.

Tài liệu không mô tả lại chi tiết selector DOM, prompt template hoặc từng model cụ thể. Các nội
dung đó thay đổi thường xuyên và phải được đọc từ source cùng regression tests tương ứng.

## 2. Tổng quan hệ thống

```text
Codex Desktop / Codex CLI / Assistant Clients
          |
          | HTTP trên loopback
          v
Local Responses API Server
          |
          +-- GET  /v1/models
          +-- POST /v1/responses
          +-- POST /v1/responses/compact
          +-- POST /v2/responses
          +-- /clients/assistant/v1/{models,responses,responses/compact,images/*}
          +-- POST /v1/images/generations
          +-- POST /v1/images/edits
          +-- POST /v1beta/models/:model:(generateContent|streamGenerateContent)
          +-- GET  /v1/limits, /healthz, /docs & /admin/*
          |
          +-- ModelRegistry -> AdapterRegistry -> WebTurnEngine
                 |
                 +-- m365-copilot  (Microsoft 365 Copilot)
                 +-- chatgpt       (ChatGPT Web)
                 +-- gemini        (Gemini Web: chat + image)
                 +-- ai-studio     (Google AI Studio: chat + speech)
                 +-- duck-ai       (Duck.ai)

Electron Launcher
          |
          +-- Runtime supervision (launcher/electron/runtime/)
          +-- Embedded browser host, multi-profile & FreshSurfacePool (launcher/electron/browser/)
          +-- Browser turn control server (launcher/electron/browser/control-server.cjs)
          +-- Codex integration setup
          +-- Quản trị Models, Limits, Usage, Performance, Diagnostics, Personalization, Skills, MCP
          +-- Updates, state and local operational logging (launcher/electron/infra/)
```

## 3. Luồng end-to-end từ Codex tới Web Provider

Phần này mô tả đường đi thực tế của model discovery, user request, assistant response và tool call.
Đây là luồng giúp một yêu cầu được nhập trong Codex đi qua Local Responses API Server, tới Web
Provider, rồi quay lại Codex dưới Responses API contract.

### 3.1. Bước cài route vào Codex

Codex không tự phát hiện Local Responses API Server. Setup gọi
`installCodexIntegration()` để cập nhật `~/.codex/config.toml`.

Cấu hình mặc định tương đương:

```toml
openai_base_url = "http://127.0.0.1:17841/v1"
model_provider = "openai"
model_catalog_json = "/đường/dẫn/tới/model-catalog-do-runtime-quản-lý.json"
```

Luồng cài đặt:

```text
Launcher: Install models / Reinstall
          |
          v
src/setup.ts
  setup()
          |
          +-- tạo hoặc cập nhật AppConfig
          |     host = 127.0.0.1
          |     port = 17841
          |
          +-- kiểm tra browser host và account capability
          |
          +-- lưu runtime config
          |
          +-- khởi động hoặc kết nối runtime
          |
          +-- kiểm tra /healthz
          |
          v
src/codex-integration.ts
  installCodexIntegration()
          |
          +-- preflight route ownership
          +-- snapshot cấu hình trước khi sửa
          +-- ghi openai_base_url
          +-- ghi managed model_catalog_json
          +-- ghi integration journal
          |
          v
~/.codex/config.toml
          |
          v
Khởi động lại Codex
```

`model_provider = "openai"` không có nghĩa request Web model được gửi thẳng tới OpenAI. Dự án giữ
built-in OpenAI provider để Codex tiếp tục sử dụng Responses API wire protocol mà Codex đã hỗ trợ.
`openai_base_url` mới là trường thay đổi đích HTTP sang local bridge.

Integration journal lưu trạng thái trước và sau khi cài route. Khi disconnect hoặc uninstall, dự án
chỉ khôi phục các assignment mà dự án còn chứng minh được quyền sở hữu. Nếu người dùng hoặc một
wrapper khác sửa route sau setup, dự án từ chối ghi đè thay đổi mới đó.

### 3.2. Luồng lấy danh sách model

Sau khi khởi động, Codex đọc `openai_base_url` và gọi:

```http
GET http://127.0.0.1:17841/v1/models
Authorization: Bearer <Codex credential>
```

Luồng xử lý:

```text
Codex model picker
          |
          | GET /v1/models
          v
src/server.ts
  startServer().fetch()
          |
          v
modelsRequest()
          |
          +-- nhận authorization và query string từ Codex
          |
          +-- gọi forwardNativeCodexRequest(..., "models")
          |       |
          |       v
          |   Native Codex model catalog
          |
          v
src/models/model-catalog.ts
  augmentNativeModelCatalog()
          |
          +-- giữ các native model hợp lệ
          +-- thêm Web model theo AppConfig/account capability
          +-- áp dụng context, compaction và modality metadata
          |
          +-- syncManagedModelCatalogFile()
          |
          v
HTTP 200 model catalog
          |
          v
Codex model picker
```

Nếu authorization có dạng API key `Bearer sk-...`, `modelsRequest()` dùng fallback native catalog
và không gọi upstream model endpoint. Sau đó catalog vẫn được bổ sung Web models.

Model ID trong catalog là dữ liệu quyết định route của lượt gọi tiếp theo. Ví dụ:

```text
m365-copilot/*        -> Microsoft 365 Copilot Adapter (`m365-copilot`)
chatgpt/*             -> ChatGPT Web Adapter (`chatgpt`)
gemini/*              -> Gemini Web Adapter (`gemini`)
ai-studio/*           -> Google AI Studio Adapter (`ai-studio`)
duck-ai/*             -> Duck.ai Adapter (`duck-ai`)
```

### 3.3. Luồng gửi một user request

Khi người dùng gửi yêu cầu trong Codex, Codex gọi:

```http
POST http://127.0.0.1:17841/v1/responses
Content-Type: application/json
Authorization: Bearer <Codex credential>
```

Payload chứa các thành phần như:

- `model`
- `input`
- `stream`
- `tools`
- `tool_choice`
- `parallel_tool_calls`
- `reasoning`
- `previous_response_id`
- `client_metadata`

Đường đi tổng quát:

```text
Người dùng nhập yêu cầu trong Codex
          |
          v
Codex tạo Responses request
          |
          | POST /v1/responses
          v
src/server.ts
  startServer().fetch()
          |
          +-- kiểm tra server có đang draining hay không
          +-- tạo HTTP turn ownership
          +-- liên kết AbortSignal với client connection
          |
          v
ResponsesController -> ResponsesService
          |
          +-- readJsonRequestBody()
          +-- đọc model ID
          +-- trích xuất native thread/turn identity
          |
          +---------------------------------------------------+
          |                                                   |
          | Registered Web model                              | Unknown / disabled model
          v                                                   v
ModelRegistry.findProvider(model)                 HTTP 400 invalid_request_error
          v
AdapterRegistry.createAdapter(providerId)
          v
expandPreviousResponseInput() -> parseRequest()
          v
ProviderAdapter.runTurn()
```

Các `providerId` được đăng ký trong `ModelRegistry` (`src/models/model-registry.ts`) và `AdapterRegistry` (`src/adapters/adapter-registry.ts`):

```text
1. m365-copilot
2. ai-studio
3. gemini
4. chatgpt
5. duck-ai
```

Routing được xác định động bằng `ModelRegistry.getInstance().findProvider(model)`. Server không
dựa vào display name, không đoán provider từ nội dung prompt và từ chối model không hợp lệ với HTTP `400`.

### 3.4. Parse request và continuation

Với Web model, provider handler gọi:

```text
expandPreviousResponseInput(raw)
          |
          v
parseRequest(expanded)
          |
          v
CodexParsedRequest
```

`CodexParsedRequest` chứa:

```text
modelId
previousResponseId
context.systemPrompt
context.messages
context.tools
stream
options
raw body
```

Nếu request có `previous_response_id`, `src/responses/state.ts` tìm response items đã lưu:

```text
previous_response_id
          |
          +-- tìm thấy state
          |      |
          |      +-- prepend input/output history cần replay
          |      +-- chuyển provider continuation state nếu có
          |
          +-- không tìm thấy
                 |
                 +-- trả lỗi continuation rõ ràng
```

State store có giới hạn và chỉ phục vụ continuation cục bộ. State không phải conversation database
vĩnh viễn và không lưu structured trace metadata.

### 3.5. Từ server tới Provider Adapter

Server tạo adapter và gọi contract chung:

```ts
adapter.runTurn(parsed, incoming, emit)
```

Trong đó:

- `parsed` là canonical Codex request.
- `incoming.headers` giữ metadata HTTP cần thiết.
- `incoming.abortSignal` truyền cancellation từ Codex.
- `emit` nhận `AdapterEvent` từ adapter.

Luồng adapter tổng quát (tất cả 5 Web Provider đều kế thừa `WebProviderAdapter` và ủy quyền cho `WebTurnEngine`):

```text
ProviderAdapter.runTurn()
  -> WebProviderAdapter.runTurn()
    -> WebTurnEngine.runTurn()
          |
          +-- kiểm tra abortSignal trước khi bắt đầu lượt
          +-- resolve threadId và conversationKey
          +-- kiểm tra early-exit trên final answer (nếu bật policy)
          +-- acquireWebTurnSurface() (Launcher CDP lease, Electron control channel hoặc LocalBrowserRuntime)
          +-- resolve conversation state (existingConversationId, isNewConversation)
          +-- compile prompt (compileWebPrompt hoặc custom compilePrompt)
          +-- resolve reasoning effort (CapabilityPicker driver)
          +-- runWebProtocolRetry()
          |     +-- extract image attachments (chỉ ở attempt 0)
          |     +-- thực thi browser attempt (BrowserDriver.executeTurn)
          |     +-- cập nhật conversationId vào store
          |     +-- sanitize raw response + parseStrictWebResponse()
          |     +-- validateWebProtocolResponse()
          +-- kiểm tra tool loop guard (conversationGuard / MAX_TOOL_ITERATIONS)
          +-- emitWebProtocolResponse() -> phát AdapterEvent
          +-- releaseWebTurnSurface() trong khối finally (phase=end + đóng kết nối CDP)
```

### 3.6. Browser turn ownership

Khi adapter cần browser surface do Launcher sở hữu:

```text
Adapter / Browser Worker
          |
          v
src/launcher-browser-host.ts
  notifyLauncherTurn("start")
          |
          | POST <control-endpoint>/v1/turn/start
          | Authorization: Bearer <launcher control token>
          v
launcher/electron/browser/control-server.cjs
          |
          v
BrowserHost + TurnTabManager + BaseBrowserProvider (`launcher/electron/browser/providers/*`)
          |
          +-- cấp từ FreshSurfacePool hoặc reuse WebContentsView theo `(providerId, profileId)`
          +-- trả surfaceId
          +-- trả conversationId nếu có
          |
          v
Browser Worker kết nối surface qua Launcher CDP (`Page` Playwright)
```

Trong khi turn chạy, browser worker gửi heartbeat. Khi kết thúc, adapter gọi turn `end`. Nếu người
dùng đóng tab hoặc hủy turn, control server trả cancellation và AbortSignal được truyền ngược về
adapter/server.

### 3.7. Trường hợp Microsoft 365 Copilot

Tất cả các mô-đun dùng chung đã được chuẩn hóa tại `src/adapters/web/`, trong khi `src/adapters/m365-copilot/` chỉ giữ **9 TS module đặc thù của M365** (`index.ts`, DOM observer, clipboard salvage, capability picker, attachments, URL/key và model provider). Luồng M365 đi qua `WebTurnEngine`:

```text
handleM365ResponseRequest()
          |
          v
M365CopilotAdapter (kế thừa WebProviderAdapter)
          |
          v
WebTurnEngine.runTurn()
          |
          +-- m365ConversationKey() (src/adapters/m365-copilot/conversation-key.ts)
          +-- WebTurnLoopGuard + isAssistantFinalAnswer() (src/adapters/web/execution/turn-guard.ts)
          +-- CodexRawPayload + CodexPayloadNormalizer (src/adapters/web/normalization/)
          +-- compileWebPrompt() / WebPromptCompiler (src/adapters/web/compile-prompt.ts & prompt/)
          +-- extractAttachments (attempt === 0, policies.maxPromptChars & attachments.maxInputImages)
          |
          v
M365BrowserWorker.executeM365Turn() (src/adapters/m365-copilot/m365-browser-worker.ts, kế thừa BaseWebBrowserWorker)
          |
          +-- acquire/end M365 browser surface theo từng attempt (manageLauncherLeaseInEngine: false)
          +-- xác thực URL hội thoại (conversation-url.ts)
          +-- chọn capability mode & model (capability-picker.ts)
          +-- đính kèm ảnh vào composer (attachments.ts)
          +-- điền composer, gửi prompt và chờ DOM hoàn tất qua BaseWebBrowserWorker.waitForCompletion() (m365-dom-observer.ts + m365-clipboard-salvage.ts)
          |
          v
parseStrictWebResponse() + validateWebProtocolResponse() (src/adapters/web/protocol/)
          |
          +-- final answer
          +-- function tool call / custom_tool_call (apply_patch)
          +-- protocol error -> runWebProtocolRetry() tự động thử lại trên cùng hội thoại
          |
          v
enableToolLoopGuard (src/adapters/web/execution/turn-guard.ts)
          |
          v
emitWebProtocolResponse() + WebToolBridge (src/adapters/web/tools/tool-bridge.ts)
          |
          +-- validate tool name & arguments
          +-- giữ raw input cho freeform tool (apply_patch)
          +-- không thay semantic action bằng shell fallback
          |
          v
AdapterEvent
```

M365 Adapter có thể chạy nhiều vòng format-retry ở tầng `WebTurnEngine` và bảo vệ vòng lặp qua `turn-guard`, nhưng việc thực thi tool thật vẫn thuộc outer Codex runtime.

### 3.8. AdapterEvent quay lại Codex

Adapter không tự ghi trực tiếp vào HTTP socket. Adapter phát các event chuẩn:

```text
heartbeat
text_delta
thinking_delta
reasoning_raw_delta
tool_call_start
tool_call_delta
tool_call_end
done
incomplete
error
```

`src/bridge.ts` chuyển các event này sang Responses API.

Luồng text response:

```text
Provider response text
          |
          v
Adapter emits text_delta
          |
          v
bridgeToResponsesSSE()
          |
          +-- response.created
          +-- response.output_item.added
          +-- response.content_part.added
          +-- response.output_text.delta
          +-- response.output_text.done
          +-- response.content_part.done
          +-- response.output_item.done
          +-- response.completed
          +-- data: [DONE]
          |
          v
Codex SSE client
          |
          v
Text hiển thị trong Codex
```

Nếu request có `stream: false`, server dùng `buildResponseJSON()` để gom cùng `AdapterEvent` thành
một Responses JSON object thay vì SSE stream.

### 3.9. Tool call quay lại Codex

Provider không thực thi trực tiếp tool nằm trong Codex. Provider chỉ tạo đề nghị gọi tool. Adapter
và bridge chuyển đề nghị đó thành Responses output item.

```text
Provider sinh tool call
          |
          v
Output translator
          |
          +-- tool name
          +-- call id
          +-- arguments hoặc freeform input
          |
          v
Adapter emits:
  tool_call_start
  tool_call_delta
  tool_call_end
          |
          v
bridgeToResponsesSSE()
          |
          +-- function_call
          |     response.output_item.added
          |     response.function_call_arguments.delta
          |     response.function_call_arguments.done
          |     response.output_item.done
          |
          +-- custom_tool_call
          |     response.output_item.added
          |     response.custom_tool_call_input.delta
          |     response.custom_tool_call_input.done
          |     response.output_item.done
          |
          +-- tool_search_call
                response.output_item.added
                response.output_item.done
          |
          v
Codex nhận tool call
```

Tool mapping:

- Function tool dùng JSON arguments.
- Freeform/custom tool như `apply_patch` dùng raw `input`.
- Tool-search call dùng object arguments.
- MCP namespace được flatten thành wire name khi gửi tới model, sau đó bridge map lại
  `{ namespace, name }` cho Codex.

### 3.10. Codex thực thi tool

Sau khi nhận tool call:

```text
Codex tool runtime
          |
          +-- tìm tool trong active tool registry
          +-- áp dụng sandbox và approval policy
          +-- thực thi tool
          +-- thu stdout/result/image/error
          |
          v
Tool result
```

Ví dụ:

```text
exec_command     -> Codex chạy command theo sandbox/approval
apply_patch      -> Codex áp dụng raw patch
write_stdin      -> Codex gửi input tới process session
request_user_input -> Codex mở interaction UI
view_image       -> Codex lấy image result
```

Bridge không tự chạy các tool này. Adapter không được bypass sandbox hoặc approval của Codex.

### 3.11. Tool result quay lại provider

Sau khi tool hoàn tất, Codex tạo request `/v1/responses` tiếp theo. Request mới thường mang:

- `previous_response_id`, hoặc replay context tương đương.
- Tool call item trước đó.
- `function_call_output`, `custom_tool_call_output` hoặc canonical tool-result item.
- Nội dung output và trạng thái lỗi nếu có.

Luồng:

```text
Codex thực thi tool
          |
          v
Tool output
          |
          | POST /v1/responses
          | previous_response_id = resp_...
          v
Local Responses API Server
          |
          v
expandPreviousResponseInput()
          |
          +-- phục hồi assistant tool call
          +-- nối tool output mới
          |
          v
parseRequest()
          |
          v
CodexToolResultMessage
  role = "toolResult"
  toolCallId
  toolName
  content
  isError
          |
          v
Provider prompt compiler
          |
          +-- đưa tool result vào prompt tiếp theo
          |
          v
Web Provider tiếp tục suy luận
```

Provider sau đó có thể:

- Gọi thêm tool.
- Trả commentary.
- Trả final answer.
- Báo protocol error hoặc incomplete response.

Chu trình tool tiếp tục cho đến khi provider phát final answer hoặc guard dừng vòng lặp.

### 3.12. Toàn bộ vòng tool call

```text
Codex
  |
  | POST /v1/responses (user request + tools)
  v
Local Responses API Server
  |
  v
Provider Adapter
  |
  v
Web Provider
  |
  | đề nghị tool call
  v
Provider Adapter
  |
  | AdapterEvent: tool_call_*
  v
Responses Bridge
  |
  | SSE function_call/custom_tool_call
  v
Codex
  |
  | sandbox + approval + execute
  v
Tool result
  |
  | POST /v1/responses
  | previous_response_id + tool output
  v
Local Responses API Server
  |
  v
Provider Adapter
  |
  | prompt mới chứa tool result
  v
Web Provider
  |
  +-- gọi tool tiếp
  |
  +-- hoặc trả final answer
          |
          v
Responses Bridge
          |
          | SSE text deltas + response.completed
          v
Codex hiển thị câu trả lời
```

### 3.13. Sơ đồ tuần tự PlantUML

Code block dưới đây có thể được render bằng PlantUML trong IDE để quan sát toàn bộ luồng model
discovery, Web request, tool call, tool result và final answer:

```plantuml
@startuml
title Luồng Codex -> Local Responses API -> Web Provider -> Tool -> Codex

autonumber

actor "Người dùng" as user
participant "Codex Desktop / CLI" as codex
database "~/.codex/config.toml" as config
participant "Local Responses API\nsrc/server.ts" as server
participant "Model Catalog\nmodel-catalog.ts" as catalog
database "Continuation State\nresponses/state.ts" as state
participant "Responses Parser\nresponses/parser.ts" as parser
participant "Provider Adapter\nrunTurn()" as adapter
participant "Launcher Control\n/v1/turn/*" as control
participant "Electron Browser\nWebContentsView" as browser
participant "Web Provider" as provider
participant "Responses Bridge\nsrc/bridge.ts" as bridge
participant "Codex Tool Runtime\nSandbox + Approval" as tools

== Route và model discovery ==

codex -> config: Đọc openai_base_url\nvà model_catalog_json
config --> codex: http://127.0.0.1:17841/v1

codex -> server: GET /v1/models
server -> catalog: modelsRequest()
catalog -> catalog: Lấy native catalog
catalog -> catalog: augmentNativeModelCatalog()
catalog --> server: Native + Web model catalog
server --> codex: HTTP 200 + model catalog
codex --> user: Hiển thị model picker

== Gửi yêu cầu ==

user -> codex: Prompt + model đã chọn
codex -> server: POST /v1/responses\nmodel + input + tools + stream
server -> server: Tạo HTTP turn ownership\nBind AbortSignal
server -> state: expandPreviousResponseInput()

alt Có previous_response_id hợp lệ
  state --> server: Replay history + provider state
else Không có previous_response_id
  state --> server: Input hiện tại
else previous_response_id không tồn tại
  state --> server: Continuation error
  server --> codex: HTTP error
end

server -> parser: parseRequest()
parser --> server: CodexParsedRequest

alt Model thuộc Web provider
  server -> adapter: ProviderAdapter.runTurn(parsed, incoming, emit)

  adapter -> control: POST /v1/turn/start
  control -> browser: Cấp hoặc reuse WebContentsView
  browser --> control: surfaceId + conversationId
  control --> adapter: Browser turn lease

  adapter -> adapter: Normalize request
  adapter -> adapter: Chọn capability và reasoning
  adapter -> adapter: Compile prompt + tool declarations
  adapter -> browser: Attach images nếu có
  adapter -> browser: Điền composer và gửi
  browser -> provider: Prompt + context + tool contract

  loop Provider đang sinh phản hồi
    provider --> browser: DOM hoặc stream update
    browser --> adapter: Raw HTML, text hoặc protocol envelope
    adapter -> adapter: Parse và translate
    adapter -> control: POST /v1/turn/heartbeat
  end

  alt Provider trả text hoặc final answer
    adapter -> bridge: text_delta* + done
    bridge --> codex: response.created
    bridge --> codex: response.output_item.added
    bridge --> codex: response.output_text.delta*
    bridge --> codex: response.output_item.done
    bridge --> codex: response.completed + [DONE]
    codex --> user: Hiển thị câu trả lời

  else Provider yêu cầu function tool
    adapter -> bridge: tool_call_start + delta* + end
    bridge --> codex: function_call + arguments
    codex -> tools: Resolve tool và call_id
    tools -> tools: Kiểm tra registry
    tools -> tools: Sandbox + approval policy
    tools -> tools: Thực thi tool
    tools --> codex: function_call_output

  else Provider yêu cầu custom/freeform tool
    adapter -> bridge: tool_call_start + delta* + end
    bridge --> codex: custom_tool_call + raw input
    codex -> tools: Thực thi apply_patch hoặc freeform tool
    tools --> codex: custom_tool_call_output

  else Provider yêu cầu tool search
    adapter -> bridge: tool_call_start + delta* + end
    bridge --> codex: tool_search_call
    codex -> tools: Tìm tool trong active registry
    tools --> codex: Tool discovery result
  end

  adapter -> control: POST /v1/turn/end
  control -> browser: Release hoặc retain surface

else Model không thuộc Web provider
  server -> server: forwardNativeCodexRequest("responses")
  server -> provider: Native Responses request
  provider --> server: Native response
  server --> codex: Forward response trực tiếp
end

== Vòng tiếp theo sau tool call ==

opt Codex đã thực thi tool
  codex -> server: POST /v1/responses\nprevious_response_id + tool output
  server -> state: expandPreviousResponseInput()
  state --> server: Assistant tool call + tool result
  server -> parser: parseRequest()
  parser --> server: CodexToolResultMessage
  server -> adapter: runTurn() với tool result
  adapter -> provider: Prompt tiếp theo chứa tool result

  alt Provider gọi thêm tool
    provider --> adapter: Tool-call envelope tiếp theo
    adapter -> bridge: tool_call events
    bridge --> codex: Responses tool-call item
  else Provider trả final answer
    provider --> adapter: Final answer
    adapter -> bridge: text_delta* + done
    bridge --> codex: response.completed + [DONE]
    codex --> user: Hiển thị kết quả cuối
  end
end

== Lưu continuation ==

bridge -> state: rememberResponseState()
state --> bridge: Lưu response items\nvà bounded provider state

== Cancellation ==

opt Người dùng hủy hoặc Codex ngắt kết nối
  codex -x server: Abort HTTP request
  server -> adapter: AbortSignal
  adapter -> browser: Dừng polling hoặc stream
  adapter -> control: Hủy hoặc kết thúc browser turn
  adapter -> bridge: incomplete hoặc error
  bridge --> codex: response.incomplete hoặc response.failed
end

@enduml
```

Ảnh render từ sơ đồ PlantUML:

<p align="center">
  <a href="assets/system-request-tool-flow.png">
    <img
      src="assets/system-request-tool-flow.png"
      width="960"
      alt="Sơ đồ tuần tự end-to-end từ Codex qua Local Responses API Server, Web Provider và Codex Tool Runtime"
    >
  </a>
</p>

### 3.14. Response state được lưu khi nào

Khi response hoàn thành, provider handler có thể gọi `rememberResponseState()` từ callback
`onCompletedResponse`.

State được lưu gồm các response items cần thiết để:

- Mở rộng `previous_response_id`.
- Replay assistant output.
- Replay tool call.
- Ghép tool result ở request tiếp theo.
- Chuyển provider-private continuation state có giới hạn.

Response state không thay thế conversation state của browser provider. Browser conversation
ownership vẫn do adapter, conversation store và Launcher surface manager quản lý.

### 3.15. Compaction

Khi Codex cần compact context:

```text
Codex
  |
  | POST /v1/responses/compact
  v
compactRequest()
          |
          +-- Web model
          |      |
          |      +-- tạo internal POST /v1/responses
          |      +-- thêm { type: "compaction_trigger" }
          |      +-- chạy qua adapter
          |      +-- bridge tạo compaction output contract
          |
          +-- Native model
                 |
                 +-- forwardNativeCodexRequest(
                       ..., "responses/compact")
```

Remote compaction v2 yêu cầu bridge phát đúng một compaction output item. Native compact dùng
upstream native contract.

### 3.16. Cancellation và failure propagation

```text
Người dùng hủy turn / client disconnect / đóng browser tab
          |
          v
HTTP request AbortSignal hoặc Launcher cancellation
          |
          v
server HTTP turn ownership
          |
          v
incoming.abortSignal
          |
          v
Provider Adapter / Browser Worker
          |
          +-- dừng polling/stream
          +-- release browser turn
          +-- emit error hoặc incomplete
          |
          v
Responses Bridge
          |
          +-- response.failed
          +-- response.incomplete
          +-- hoặc đóng stream
          |
          v
Codex nhận trạng thái kết thúc
```

Admin control route có thể drain server, cancel toàn bộ active turns hoặc interrupt đúng
`threadId` và `turnId`. Khi server đang draining, model và response request mới bị từ chối bằng
HTTP `503`.

### 3.17. Các module phải đọc để theo dõi call chain

| Giai đoạn | Module chính |
| --- | --- |
| Cài local route vào Codex | `src/setup.ts`, `src/codex-integration.ts`, `src/codex-integration-route.ts` |
| Nhận HTTP request | `src/server.ts` |
| Model catalog | `src/models/model-catalog.ts`, `src/models/model-registry.ts` |
| Parse Responses request | `src/responses/parser.ts` |
| Continuation | `src/responses/state.ts` |
| Adapter contract & base | `src/adapters/base.ts`, `src/adapters/web/web-provider-adapter.ts` |
| Shared Web Turn Engine & Lifecycle | `src/adapters/web/engine.ts`, `src/adapters/web/definition.ts`, `src/adapters/web/runtime-lifecycle.ts` |
| Provider routing | `src/server.ts`, `src/models/model-registry.ts` |
| Shared Web normalization | `src/adapters/web/normalization/` |
| Shared Web prompt compilation | `src/adapters/web/prompt/`, `src/adapters/web/compile-prompt.ts` |
| Shared Web strict response protocol | `src/adapters/web/protocol/` |
| Shared Web tool mapping | `src/adapters/web/tools/` |
| Shared Web conversation & turn guard | `src/adapters/web/conversation/`, `src/adapters/web/execution/` |
| 5 Web provider adapters | `src/adapters/{m365-copilot,chatgpt,gemini,ai-studio,duck-ai}/` |
| Adapter events sang Responses API | `src/bridge.ts` |
| Browser ownership | `src/launcher-browser-host.ts`, `launcher/electron/browser/control-server.cjs` |
| Browser surfaces & providers | `launcher/electron/browser/browser-host.cjs`, `launcher/electron/browser/providers/*` |
| Multi-Profile & Failover | `src/limits/profile-failover-coordinator.ts`, `src/limits/thread-profile-binding-store.ts` |
| Assistant, Images & Speech | `src/assistant/`, `src/controllers/images-controller.ts`, `src/controllers/gemini-speech-controller.ts` |
| Compaction | `src/responses/compaction.ts`, `src/services/responses-service.ts` |

## 4. Thành phần cấp cao

### 4.1. CLI và service lifecycle

Các entry point chính:

- ../src/cli.ts: xử lý các lệnh CLI như `serve`, `setup` và `doctor`.
- ../src/service.ts: quản lý service lifecycle, drain/resume và active-turn
  cancellation.
- ../src/setup.ts: điều phối cài đặt tích hợp vào Codex.
- ../src/doctor.ts: kiểm tra trạng thái cấu hình và runtime.

Các script chính được khai báo trong ../package.json:

```text
start               Start local server
setup               Install or update Codex integration
doctor              Run diagnostics
test                Run core tests
check:architecture  Check circular dependencies and M365 facade contract
typecheck           Run TypeScript validation
build               Build runtime bundle
verify              Run release-oriented verification
launcher:*          Build, test and run Electron Launcher
```

### 4.2. Local Responses API server

../src/server.ts là ingress chính. Server chạy bằng `Bun.serve` khi Bun có mặt
và có Node HTTP compatibility path cho các môi trường test hoặc runtime khác.

Các route được xác nhận từ source:

| Method | Route | Trách nhiệm |
| --- | --- | --- |
| `GET` | `/v1/models` | Trả về danh sách Web model khả dụng theo `ModelRegistry` & `ModelConfigStore` |
| `POST` | `/v1/responses` | Route request tới Web Adapter tương ứng qua `ResponsesService` |
| `POST` | `/v1/responses/compact` | Nén ngữ cảnh hội thoại Web |
| `POST` | `/v2/responses` | Raw Responses endpoint (`RawResponsesService`) |
| `GET/POST` | `/clients/assistant/v1/*` | Luồng Assistant client (`models`, `responses`, `responses/compact`, `images/*`) |
| `POST` | `/v1/images/generations`, `/v1/images/edits` | Tạo / chỉnh sửa ảnh qua `ImagesService` (Gemini Image Worker) |
| `POST` | `/v1beta/models/:model:(generateContent\|streamGenerateContent)` | Luồng Gemini Speech / TTS (`GeminiSpeechService`) |
| `GET` | `/v1/limits`, `/healthz`, `/docs` | Giới hạn công khai, healthcheck và tài liệu Swagger |
| `GET/PUT/POST` | `/admin/*` | Quản trị daemon (`drain`, `resume`, `cancel-turn`, `interrupt-turn`, `cancel-turns`, `shutdown`, `models/*`, `limits/*`) |

`GET /v1/responses` không cung cấp WebSocket transport và trả về HTTP `426`.

Server quản lý vòng đời HTTP turn (`HttpTurnCounter`), client cancellation, drain state và turn interruption.

### 4.3. Model registry và provider routing

../src/models/model-registry.ts là registry trung tâm cho Web
provider và model route.

Các provider ID hiện được định nghĩa:

```text
m365-copilot
ai-studio
gemini
chatgpt
duck-ai
```

Mỗi provider định nghĩa:

- Exact model slugs.
- Slug prefixes.
- Backend model identity.
- Context window.
- Auto-compaction threshold.
- Composer character limit.
- Input modalities.
- Reasoning levels.

`ResponsesService` tra cứu provider qua `ModelRegistry.getInstance().findProvider(model)` và khởi tạo
adapter qua `AdapterRegistry.getInstance().createAdapter(providerId)`. Model không khớp bất kỳ provider
nào đang bật sẽ bị từ chối với HTTP `400 invalid_request_error`.

## 5. Adapter contract

### 5.1. `ProviderAdapter`

Contract chung nằm tại ../src/adapters/base.ts:

```ts
interface ProviderAdapter {
  name: string;
  runTurn(
    parsed: CodexParsedRequest,
    incoming: IncomingMeta,
    emit: (event: AdapterEvent) => void,
  ): Promise<void>;
}
```

Ý nghĩa:

- Server chịu trách nhiệm parse request, route provider và tạo HTTP response.
- Adapter chịu trách nhiệm thực hiện một provider turn và phát `AdapterEvent`.
- ../src/bridge.ts chuyển `AdapterEvent` thành Responses API events hoặc kết quả JSON không streaming.
- Metadata vào adapter chỉ chứa HTTP headers và optional abort signal.

### 5.2. Kiến trúc phân tầng `WebProviderAdapter` & `WebTurnEngine`

Mọi Web Provider (hiện tại là `m365-copilot` và các provider Web mở rộng sau này) tuân theo kiến trúc phân tầng thống nhất:

```text
ProviderAdapter (src/adapters/base.ts)
    ↓
WebProviderAdapter (src/adapters/web/web-provider-adapter.ts)
    ↓
WebTurnEngine (src/adapters/web/engine.ts)
    ↓
WebProviderDefinition (src/adapters/web/definition.ts)
    ↓
Provider-specific Drivers & Policies (conversation, capability, attachments, browser, response, policies)
```

Mỗi provider adapter chỉ khai báo cấu hình `WebProviderDefinition` và các trình điều khiển (drivers) đặc thù trang Web của mình, không tự sao chép vòng lặp điều phối `runTurn()`.

## 6. Web Adapter

### 6.1. Shared Web Adapter layer

Thư mục: ../src/adapters/web/

Shared layer sở hữu toàn bộ cơ chế điều phối, chuẩn hóa, biên dịch prompt và giao thức dùng chung cho mọi Web Provider:

- `web-provider-adapter.ts`: lớp cơ sở `WebProviderAdapter` triển khai `ProviderAdapter` và ủy quyền `runTurn()` cho `WebTurnEngine`.
- `engine.ts`: `WebTurnEngine` — orchestrator duy nhất điều phối toàn bộ vòng đời một lượt tương tác (abort check, thread/conversation key, early-exit, acquire/release browser surface, normalize payload 1 lần, biên dịch prompt, format retry loop, `WebTurnLoopGuard`, event emission).
- `definition.ts`: các hợp đồng trình điều khiển (`WebConversationDriver`, `WebCapabilityPickerDriver`, `WebAttachmentDriver`, `WebBrowserDriver`, `WebResponseDriver`, `WebProviderPolicies`, `WebProviderDefinition`).
- `browser/`: lớp cơ sở `BaseWebBrowserWorker` cung cấp khung chờ DOM/stream (`waitForCompletion()`), heartbeat, dừng khẩn cấp và kiểm tra tiêu đề đăng nhập dùng chung cho browser worker của các provider.
- `runtime-lifecycle.ts`, `launcher-runtime.ts`, `local-browser-runtime.ts`: quản lý kết nối Launcher lease (`startLauncherBrowserTurn`, `endLauncherBrowserTurn`, `closeLauncherBrowserTurn`) qua `Playwright CDP` và fallback sang `LocalBrowserRuntime`.
- `conversation/`: dẫn xuất khóa hội thoại ổn định (`deriveStableConversationKey`, `buildWebConversationKey`).
- `execution/`: `WebTurnLoopGuard` (có cấu hình qua provider/TurnEngine), trạng thái và bộ bảo vệ vòng lặp công cụ (`MAX_TOOL_ITERATIONS`, `getMaxIdenticalToolCalls`, `isAssistantFinalAnswer`).
- `normalization/`: raw Codex wire payload và canonical request normalization (`CodexRawPayload`, `CodexPayloadNormalizer`).
- `prompt/` & `compile-prompt.ts`: biên dịch prompt trung tính provider (`WebPromptCompiler`, `compileWebPrompt`, giới hạn `maxPromptChars` & `maxInputImages` theo definition) và tạo prompt thử lại khi lỗi định dạng (`buildFormatRetryPrompt`).
- `protocol/`: bộ phân tích cú pháp nghiêm ngặt `<webResponse>` (`parseStrictWebResponse`), xác thực lô công cụ nguyên tử (`validateWebProtocolResponse`), vòng lặp retry (`runWebProtocolRetry`), phát sự kiện (`emitWebProtocolResponse`), `WebOutputTranslator`, `WebToolCallDetector`, cùng bộ đệm stream (`FastPathStreamBuffer`, `SemanticMarkdownBuffer`, `webHtmlToMarkdown`).
- `tools/`: chuẩn hóa tham số (`normalizeWebToolArguments`), giải mã nội dung (`decodeWebContent`), kiểm tra công cụ (`validateWebToolCall`), kiểm tra an toàn lệnh (`SafeCommandGuard`), chính sách phê duyệt và cầu nối công cụ native-first (`WebToolBridge`).
- `markdown.ts`: chuyển đổi HTML sang Markdown (`htmlToMarkdown`) và bộ đệm `WebMarkdownBuffer`.

Các Web provider import shared layer theo một chiều. Shared layer tuyệt đối không import ngược provider cụ thể nào (như `m365-copilot`).

### 6.2. Microsoft 365 Copilot

Thư mục: ../src/adapters/m365-copilot/

Adapter M365 đã được tinh gọn về đúng **9 TS module đặc thù của provider** (được khóa cứng bởi cổng kiểm tra kiến trúc):

- `index.ts`: `M365CopilotAdapter` kế thừa `WebProviderAdapter`, khai báo `policies.maxPromptChars` & `attachments.maxInputImages`, và re-export các facade tương thích ngược từ `src/adapters/web/`.
- `m365-browser-worker.ts`: `M365BrowserWorker` kế thừa `BaseWebBrowserWorker`, điều phối lượt tương tác M365 (`executeM365Turn`), quản lý lease theo từng attempt và phối hợp DOM observer / clipboard salvage.
- `m365-dom-observer.ts`: `M365DomObserver` đóng gói selector Scriptor DOM, trích xuất streaming/final HTML và phát hiện dấu hiệu đang sinh nội dung đặc thù M365.
- `m365-clipboard-salvage.ts`: `M365ClipboardSalvage` đọc nội dung gốc từ nút Copy trên giao diện M365 bằng hook clipboard nội bộ an toàn.
- `capability-picker.ts`: chọn mode/model và mức suy luận trên UI M365.
- `attachments.ts`: đính kèm hình ảnh vào khung soạn thảo M365.
- `conversation-url.ts`: nhận diện và kiểm tra URL hội thoại M365 hợp lệ.
- `conversation-key.ts`: hàm tạo khóa hội thoại M365 (`m365ConversationKey`).
- `model-provider.ts`: `M365ModelProvider` cung cấp định tuyến và mô tả model M365.

> **Lưu ý kiến trúc về vòng đời Lease của M365:** Khác với mô hình mặc định quản lý lease theo phạm vi toàn lượt trong `runtime-lifecycle.ts`, M365 hiện cấu hình `manageLauncherLeaseInEngine: false` để `executeM365Turn` trong `m365-browser-worker.ts` trực tiếp quản lý lease theo từng attempt kèm cơ chế khôi phục tab.

Architectural gate:

```bash
bun run check:architecture
```

Cổng kiểm tra xác nhận:

- `0` circular dependency trong `src/adapters/m365-copilot` (đúng 9 modules) và `src/adapters/web`.
- Shared Web layer không import ngược bất kỳ provider nào và không chứa selector DOM Scriptor hay log đặc thù M365.
- Toàn bộ provider facade (`src/adapters/<provider>/index.ts`) kế thừa `WebProviderAdapter` và không tự gọi trực tiếp các hàm điều phối cấp thấp.
- Root facade bảo toàn đầy đủ các API công khai.

## 7. Responses lifecycle

### 7.1. Request parsing

../src/responses/parser.ts chuyển wire payload thành
`CodexParsedRequest`.

Adapter không nên tự diễn giải lại toàn bộ raw HTTP body. Provider-specific normalization chỉ xử lý
những phần thuộc contract của provider đó.

### 7.2. Continuation

../src/responses/state.ts cung cấp local continuation cho
`previous_response_id`.

Luồng khái quát:

```text
Incoming request
      |
      +-- no previous_response_id --> parse current input
      |
      +-- previous_response_id
              |
              +-- local state exists --> prepend remembered response items
              |
              +-- state missing --> return explicit continuation error
```

State store chỉ phục vụ replay context cần thiết. State store không lưu structured trace metadata.

### 7.3. Streaming bridge

../src/bridge.ts chuyển adapter events thành Responses API stream.

Các nhóm event chính:

- Text delta.
- Commentary/reasoning-compatible output.
- Tool call start, argument delta và completion.
- Final `response.completed`.
- Error hoặc cancellation.

Bridge không điều khiển DOM và không chọn provider. Bridge chỉ chuyển đổi protocol.

### 7.4. Compaction

../src/responses/compaction.ts chứa định dạng và helper cho compact.

`POST /v1/responses/compact` có hai nhánh:

- Web provider: thêm compaction trigger và chạy qua provider route.
- Native model: forward tới native `responses/compact`.

Chi tiết browser recovery và retained-source behavior được bảo vệ bởi các test compaction trong
../tests/.

## 8. Browser ownership và Launcher

### 8.1. Electron main process

../launcher/electron/main.cjs là composition root của Launcher.

Main process kết nối:

- Persistent launcher state.
- Browser host.
- Provider-specific surface managers.
- Runtime supervisor.
- Control server.
- Installer/update lifecycle.
- IPC với renderer.

### 8.2. Browser host

../launcher/electron/browser/browser-host.cjs quản lý browser
surface, multi-profile isolation, `TurnTabManager`, `TurnTabScheduler`, `FreshSurfacePool` và `BackgroundWorkerHost`.

Các browser provider kế thừa `BaseBrowserProvider` (`../launcher/electron/browser/providers/base-browser-provider.cjs`):

- ../launcher/electron/browser/providers/m365/
- ../launcher/electron/browser/providers/chatgpt/
- ../launcher/electron/browser/providers/gemini/
- ../launcher/electron/browser/providers/ai-studio/
- ../launcher/electron/browser/providers/duck-ai/

Browser host chịu trách nhiệm ownership và lifecycle. Provider adapter chịu trách nhiệm thao tác
provider page. Không nên chuyển provider parsing vào Electron main process.

### 8.3. Browser control server

../launcher/electron/browser/control-server.cjs cung cấp local
control contract giữa runtime helper và Launcher browser host.

Contract này quản lý:

- Begin turn.
- Heartbeat.
- End turn.
- Helper ownership.
- Retained conversation requirements.
- Explicit cancellation.

Control server không phải public internet API.

### 8.4. Runtime supervisor

../launcher/electron/runtime/runtime-supervisor.cjs quản lý
daemon/runtime lifecycle, health checking, recovery và shutdown boundaries.

Daemon hỗ trợ drain/resume để tránh restart hoặc stop khi active turn chưa được giải phóng an toàn.

### 8.5. Renderer

Renderer nằm tại ../launcher/src/:

- ../launcher/src/App.tsx: top-level product flow và settings surfaces.
- ../launcher/src/components/: các màn hình quản trị (`ModelsSurface`, `UsageSurface`, `PerformanceSurface`, `ResponseParseSurface`, `PersonalizationSurface`, `SkillsSurface`, `McpServersSurface`, `AppUpdaterSection`).
- ../launcher/src/types.ts: typed preload contract và renderer state.
- ../launcher/src/i18n.ts: localized UI copy.

Renderer không truy cập trực tiếp filesystem, child process hoặc browser internals. Các hành động
đặc quyền đi qua preload IPC contract.

## 9. Multi-Profile, Failover & Các phân hệ mở rộng

- **Multi-Profile & Failover (`../src/limits/`):**
  - Cô lập 3 lớp theo `(providerId, profileId)`: thư mục Chrome login (`chrome-login-profiles/<provider>/<profileId>`), Electron session partition (`persist:codex-web-<provider>[-<profileId>]`) và conversation store riêng.
  - `ThreadProfileBindingStore` gắn sticky `(threadId, providerId) -> profileId`; `ProfileFailoverCoordinator` phối hợp với `ProfileCooldownStore` và `ProfileQuotaCycleStore` để tự xoay profile khi chạm giới hạn.
- **MCP Servers (`../src/mcp/`, `../launcher/electron/infra/mcp-servers-store.cjs`):** Quản trị cấu hình MCP TOML và chính sách Web Bridge trên Launcher.
- **Personalization (`../src/personalization/`) & Skills (`../src/skills/`):** Quét/đồng bộ skills cục bộ và biên dịch ngữ cảnh cá nhân hóa vào prompt.
- **Usage & Performance (`../src/usage/`, `../launcher/electron/infra/performance-*.cjs`):** Ghi nhận usage, định dạng footer và thu thập resource metrics.

## 10. Chính sách định tuyến Web-only

Codebase hiện tại đã loại bỏ hoàn toàn `native-passthrough.ts`, `native-network.ts` và route `/v1/alpha/search`. Mọi request hợp lệ đều đi qua các Web Adapter đã đăng ký trong `ModelRegistry` & `AdapterRegistry`; model không hợp lệ hoặc thuộc provider đang tắt sẽ bị từ chối với HTTP `400 invalid_request_error`.

## 11. Codex integration

Các module ../src/ quản lý route và model catalog được cài vào Codex.

Trách nhiệm được tách thành:

- Shared types và utilities.
- Route document.
- Journal/transaction state.
- Route ownership.
- Catalog synchronization.

Setup phải fail closed khi route hiện tại thuộc một owner khác hoặc khi transaction không thể chứng
minh hoàn tất.

## 12. Logging và diagnostics

- **Operational logger (`../launcher/electron/infra/logging.cjs`):** Ghi log khởi động Launcher, lỗi tiến trình/stream/IPC, supervision, log rotation và credential redaction. Local JSONL log là dữ liệu nhạy cảm.
- **Response Parse Diagnostics (`../src/adapters/web/diagnostics/`, `../launcher/electron/infra/response-parse-store.cjs`):** Phân loại và lưu log lỗi parse/preflight/refusal để tra cứu trên `ResponseParseSurface`.
- **Turn Trace Recorder (`../src/adapters/web/execution/turn-trace-recorder.ts`):** Mặc định tắt (`off`); khi bật chủ đích qua `CODEX_WEB_TURN_TRACE=1`, ghi snapshot request/prompt/raw response ra đĩa để debug.

## 13. Security boundaries

Các boundary chính:

1. Loopback HTTP server là local ingress nhưng vẫn phải xác thực các admin/control action.
2. Browser profile chứa authenticated session và là dữ liệu nhạy cảm.
3. Renderer không được gọi trực tiếp privileged Node/Electron APIs.
4. Provider DOM không được coi là trusted structured input.
5. Tool call phải được parse, normalize và validate trước khi forward.
6. Native request authorization không được lấy từ browser session.
7. Cancellation, ownership mismatch và ambiguous lifecycle phải fail closed.
8. Log không được trở thành kênh lưu prompt, response hoặc credential.

Chi tiết security invariant nằm tại [`security-model.md`](security-model.md).

## 14. Dependency rules

### Bắt buộc

- `server` phụ thuộc adapter contract, model registry, response modules và native passthrough.
- Adapter phụ thuộc provider-specific browser, normalization, prompt và translation modules.
- `bridge` phụ thuộc adapter events, không phụ thuộc DOM selectors.
- Launcher renderer phụ thuộc preload contract, không phụ thuộc Electron internals.
- Electron main process sở hữu privileged operations và browser surfaces.

### Không được làm

- Không import provider DOM logic vào `src/server.ts`.
- Không để adapter sửa Codex installation trực tiếp.
- Không để renderer truy cập filesystem hoặc process APIs ngoài preload.
- Không export OS-specific implementation qua facade nếu facade contract không yêu cầu.
- Không thêm trace/telemetry metadata vào business interfaces nếu không có requirement và tests.
- Không silently fallback sang provider, model hoặc reasoning level khác.

## 15. Validation

### Core

```bash
bun run test
bun run typecheck
bun run check:architecture
bun run build
bun run smoke
```

### Launcher

```bash
bun run launcher:typecheck
bun run launcher:build
bun run launcher:test
bun run app:package
bun run app:smoke
```

### Release

```bash
bun run verify
```

CI và build smoke không thay thế account-bound validation. Quy trình phát hành thủ công nằm tại
[`release-validation.md`](release-validation.md).

## 16. Quy tắc cập nhật tài liệu

Phải cập nhật tài liệu này khi thay đổi một trong các thành phần:

- HTTP route hoặc routing precedence.
- `ProviderAdapter` contract.
- Provider ID hoặc model registry schema.
- `AdapterEvent` hoặc Responses bridge contract.
- Continuation/compaction behavior.
- Browser ownership hoặc control-server contract.
- Interaction mode.
- Codex integration transaction.
- Security boundary.

Nếu source và tài liệu khác nhau, source cùng tests là nguồn sự thật.

Không thêm thông tin roadmap, phỏng đoán provider behavior hoặc số liệu chưa được source/tests chứng
minh vào tài liệu này. Nội dung chưa xác minh phải được ghi thành câu hỏi mở hoặc issue riêng.
