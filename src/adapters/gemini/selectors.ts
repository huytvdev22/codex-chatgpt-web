/**
 * Loại bỏ các chuỗi icon Material Symbols lẫn trong `innerText` của nút/menu Base UI
 * (vd `check_small`, `keyboard_arrow_down`, `aspect_ratio`).
 */
export function stripGeminiUiIconTokens(rawText: string): string {
  return rawText
    .replace(
      /\b(?:check_small|check|done|auto_awesome|keyboard_arrow_down|keyboard_arrow_up|keyboard_arrow_right|expand_more|aspect_ratio|image_create|gif_box|attach_file)\b/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Bộ chọn DOM chuẩn hóa cho giao diện Gemini Web (`gemini.google.com`),
 * hỗ trợ song song giao diện Angular Material cũ và giao diện React/Base UI mới.
 */
export const GEMINI_SELECTORS = {
  /** Khung nhập tin nhắn chính của Gemini (React/Lexical prompt-input hoặc Angular rich-textarea/Quill) */
  composer: [
    'rich-textarea .ql-editor[contenteditable="true"][role="textbox"]',
    'div.ql-editor[contenteditable="true"][role="textbox"]',
    '[data-test-id="prompt-input"][contenteditable="true"][role="textbox"]',
    '[data-test-id="prompt-input"][contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
  ].join(", "),

  /** Nút gửi tin nhắn (Send) */
  sendButton: [
    '[data-test-id="send-button-container"] gem-icon-button.send-button.submit button',
    "gem-icon-button.send-button.submit button",
    '[data-test-id="send-button-container"] gem-icon-button.send-button:not(.stop) button',
    'button[data-test-id="send-button"]:not([aria-label*="Stop" i]):not([aria-label*="Ngừng" i])',
    'button[aria-label="Send message"]',
    'button[aria-label="Gửi tin nhắn"]',
    "button.send-button",
    'button[aria-label*="Send" i]',
  ].join(", "),

  /** Nút dừng sinh câu trả lời */
  stopButton: [
    '[data-test-id="send-button-container"] gem-icon-button.send-button.stop button',
    "gem-icon-button.send-button.stop button",
    'button[data-test-id="stop-button"]',
    'button[aria-label="Stop response"]',
    'button[aria-label="Ngừng tạo câu trả lời"]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label*="Stop streaming" i]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="Ngừng" i]',
  ].join(", "),

  /** Nút mở Mode / Model Picker nằm trong khu vực composer */
  modePickerTrigger: 'button[data-test-id="bard-mode-menu-button"]',
  modePickerPrimaryText:
    '[data-test-id="logo-pill-label-container"] .picker-primary-text',
  modePickerSecondaryText:
    '[data-test-id="logo-pill-label-container"] .picker-secondary-text',

  /** Menu popover Mode Picker đang mở (Angular gem-menu cũ hoặc Base UI role="menu" mới) */
  modeMenu: [
    'gem-menu[data-test-id="gem-mode-menu"]',
    '[data-test-id="bard-mode-desktop-gem-menu"] gem-menu[role="menu"]',
    'gem-menu[role="menu"][data-visible="true"]',
    '[role="menu"][data-open][aria-labelledby]:not([data-nested])',
  ].join(", "),

  /** Các tùy chọn model/mode trong danh sách radio */
  modeRadioItem: [
    'gem-menu-item[role="menuitemradio"][data-mode-id]',
    'gem-menu-item[role="menuitemradio"]',
    '[role="menuitemradio"][data-test-id^="bard-mode-option-"]',
    '[role="menuitemradio"]',
  ].join(", "),

  /** Mục mở submenu Thinking level (Low / Medium / High) */
  thinkingLevelTrigger:
    'gem-menu-item[value="thinking_level"], [role="menuitem"][aria-haspopup="menu"]',

  /** Nút bật / tắt Temporary Chat */
  tempChatOnButton: [
    'button[aria-label="Turn on temporary chat"]',
    'button[aria-label="Bật cuộc trò chuyện tạm thời"]',
    '[data-test-id="temp-chat-button-container"] button[aria-label*="Turn on" i]',
    '[data-test-id="temp-chat-button-container"] button[aria-label*="Bật " i]',
    'button[data-test-id="temp-chat-button"][aria-label*="Turn on" i]',
    'button[data-test-id="temp-chat-button"][aria-label*="Bật " i]',
  ].join(", "),
  tempChatOffButton: [
    'button[aria-label="Turn off temporary chat"]',
    'button[aria-label="Tắt cuộc trò chuyện tạm thời"]',
    '[data-test-id="temp-chat-button-container"] button[aria-label*="Turn off" i]',
    '[data-test-id="temp-chat-button-container"] button[aria-label*="Tắt " i]',
    'button[data-test-id="temp-chat-button"][aria-label*="Turn off" i]',
    'button[data-test-id="temp-chat-button"][aria-label*="Tắt " i]',
  ].join(", "),

  /** Nút mở menu Upload & tools và thẻ input file ảnh ẩn */
  uploadAndToolsButton: [
    'button[aria-label="Upload & tools"]',
    'button[aria-label="Upload and tools"]',
    'button[aria-label="Nội dung tải lên và công cụ"]',
    'button[aria-label="Open input menu to select tools and upload types"]',
    'button[aria-label*="upload types" i]',
    'button[aria-label*="tools and upload" i]',
    'button[aria-label*="công cụ và" i]',
    'button[aria-label*="Upload" i][aria-haspopup="menu"]',
    'gem-icon-button.gem-menu-button button[aria-haspopup="menu"]',
  ].join(", "),
  imageFileInput:
    'input[type="file"][accept*="image/"], input[type="file"][accept*="image"]',
  documentFileInput:
    'input[type="file"]:not([accept*="image"]):not([disabled])',
  attachmentPreview: [
    "uploader-file-preview",
    "gem-media-attachment",
    'ul[aria-label="Attached files"] li',
    'ul[aria-label="Tệp đính kèm"] li',
    'ul[aria-label] li img[src^="blob:"]',
  ].join(", "),
  attachmentLoading: [
    "span.gem-attachment-content.loading",
    ".gem-attachment-loading-container",
    'ul[aria-label="Attached files"] [role="progressbar"]',
    'ul[aria-label="Tệp đính kèm"] [role="progressbar"]',
    'ul[aria-label] li [role="progressbar"]',
  ].join(", "),

  /** Vùng turn & nội dung Markdown của Assistant */
  assistantResponse:
    'model-response, section[data-test-id="model-response"], [data-test-id="model-response"]',
  assistantMessage: [
    "model-response message-content .markdown-main-panel",
    "model-response message-content",
    "message-content .markdown-main-panel",
    '[data-test-id="model-response"] [data-model-response-turn-id]',
    "[data-model-response-turn-id]",
  ].join(", "),
  thinkingContainers: [
    "thinking-overlay",
    "model-thoughts",
    ".thoughts-container",
    '[data-testid="chat-thought-card"]',
    '[data-testid="chat-turn-thinking"]',
  ].join(", "),
  thinkingActivity: [
    "thinking-overlay",
    "model-thoughts",
    ".thoughts-container",
    ".thoughts-header",
    '[data-test-id="thoughts-header"]',
    '[data-test-id*="thought" i]',
    '[data-testid="chat-thought-card"]',
    '[data-testid="chat-turn-thinking"]',
    '[data-testid*="thought" i]',
    '[data-testid="thinking-dots-animation"]',
    "pending-response",
    "processing-state",
  ].join(", "),

  /** Khối code block & các nút Copy */
  codeBlock: 'code-block, div[data-testid="code-block"], pre',
  codeBlockDecoration: ".code-block-decoration",
  copyCodeButton: [
    'gem-icon-button[data-test-id="gem-copy-button"] button',
    'button[data-testid="gem-copy-button"]',
    'button[data-test-id="gem-copy-button"]',
    'button[aria-label="Copy code"]',
    'button[aria-label="Sao chép mã"]',
  ].join(", "),
  copyAssistantResponseButton: [
    "copy-button button",
    'button[data-testid="response-copy-button"]',
    'button[data-test-id="response-copy-button"]',
    'button[aria-label="Copy response"]',
    'button[aria-label="Copy"]',
    'button[aria-label="Sao chép câu trả lời"]',
    'button[aria-label="Sao chép"]',
  ].join(", "),
  redoButton: [
    "regenerate-button button",
    'gem-icon-button[data-test-id="regenerate-button"] button',
    'button[data-testid="response-regenerate-button"]',
    'button[data-test-id="response-regenerate-button"]',
    'button[aria-label="Redo"]',
    'button[aria-label="Khôi phục"]',
  ].join(", "),

  /** Các banner lỗi / cảnh báo hệ thống ngoài vùng nội dung chat */
  errorBanner: [
    ".error-banner",
    '[role="alert"]',
    "mat-snack-bar-container",
    "simple-snack-bar",
  ].join(", "),
  usageLimitBanner:
    ".inline-upgrade-banner-row.ai-credits-input-plate-indicator, .inline-upgrade-banner-row",
  usageLimitBannerSrText: ".inline-upgrade-banner-sr-text",
  usageLimitBannerText: ".inline-upgrade-banner-text",

  /** Điều khiển chế độ tạo ảnh (Upload & tools -> Create image, Aspect ratio, Format) */
  createImageMenuItem:
    'gem-menu-item[role="menuitemcheckbox"], [role="menuitemcheckbox"]',
  deselectImagesChip: [
    'button[aria-label="Deselect Images"]',
    'button[aria-label="Deselect Create images"]',
    'button[aria-label="Bỏ chọn Hình ảnh"]',
    'button[aria-label="Bỏ chọn Tạo hình ảnh"]',
    'button[aria-label^="Deselect " i][aria-label*="image" i]',
    'button[aria-label^="Bỏ chọn " i][aria-label*="hình ảnh" i]',
  ].join(", "),
  companionChipButtons: [
    "input-companion-chip button",
    "input-companion button",
    'span > button:not([data-testid]):not([data-test-id="bard-mode-menu-button"])',
  ].join(", "),
  aspectRatioChipButton: [
    'button[aria-label^="Aspect ratio,"]',
    'button[aria-label^="Tỷ lệ khung hình," i]',
    'button[aria-label^="Tỉ lệ khung hình," i]',
  ].join(", "),
  formatChipButton: [
    'button[aria-label^="Format,"]',
    'button[aria-label^="Định dạng," i]',
  ].join(", "),
  companionMenuRadioItem:
    'input-companion-item[role="menuitemradio"], [role="menuitemradio"]',

  /** Kết quả ảnh sinh ra trong model-response (scoped tách biệt khỏi Download code) */
  generatedImageElement: [
    "model-response generated-image img",
    "model-response single-image img",
    "model-response img.image",
    'section[data-test-id="model-response"] [data-testid="image-media-container"] img',
    '[data-test-id="model-response"] [data-testid="image-media-container"] img',
    '[data-testid="image-media-container"] img',
  ].join(", "),
  generatedImageDownloadButton: [
    "download-generated-image-button button",
    'generated-image button:has(mat-icon[data-mat-icon-name="download"])',
    'generated-image button:has(mat-icon[fonticon="download"])',
    'single-image button:has(mat-icon[data-mat-icon-name="download"])',
    'single-image button:has(mat-icon[fonticon="download"])',
    'button[aria-label*="Download full" i]',
    'button[aria-label*="Tải hình ảnh" i]',
    'button[aria-label*="Tải xuống kích thước đầy đủ" i]',
  ].join(", "),

  /** Hộp thoại giới thiệu tính năng / discovery card trên Gemini Web (vd: "Get quick info from your email, calendar and photos") */
  discoveryCardDialog: "discovery-card-dialog",
  discoveryCardDismissButton: [
    'discovery-card-dialog mat-dialog-actions gem-button[type="onSurface"] button',
    'discovery-card-dialog mat-dialog-actions gem-button.gem-button-type-on-surface button',
    'discovery-card-dialog button[aria-label*="Close" i]',
    'discovery-card-dialog button[aria-label*="Dismiss" i]',
  ].join(", "),
} as const;
