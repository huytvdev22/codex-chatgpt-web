/**
 * Bộ chọn DOM chuẩn hóa cho giao diện Duck.ai (`https://duck.ai/`),
 * ưu tiên các thuộc tính semantic/ARIA đã kiểm chứng trực tiếp trên trình duyệt.
 */
export const DUCK_AI_SELECTORS = {
  /** Ô nhập liệu trên trang chủ New Chat hoặc trong hội thoại đã có */
  composer: [
    'form textarea[aria-label="Ask anything privately"]',
    'form textarea[aria-label="Reply to Duck.ai"]',
    "form textarea",
  ].join(", "),

  /** Nút gửi tin nhắn (Send) */
  sendButton: [
    'form button[aria-label="Send"]',
    'form button[type="submit"][aria-label*="Send" i]',
    'form button[type="submit"]',
  ].join(", "),

  /** Nút dừng sinh câu trả lời */
  stopButton: [
    'form button[aria-label*="Stop" i]',
    'button[aria-label="Stop generating"]',
    'button[aria-label="Stop response"]',
    'button[aria-label*="Stop" i]',
  ].join(", "),

  /** Menu chọn model trên màn hình New Chat */
  modelMenu: '[role="menu"][aria-label="Choose a model"]',
  modelMenuItem: '[role="menu"][aria-label="Choose a model"] [role="menuitemradio"]',

  /** Nút & menu chọn Reasoning mode (Fast / Reasoning) */
  reasoningTrigger: 'form button[aria-label="Reasoning mode"]',
  reasoningMenu: '[role="menu"][aria-label="Reasoning mode"]',
  reasoningMenuItem:
    '[role="menu"][aria-label="Reasoning mode"] [role="menuitemradio"]',

  /** Nút Switch model trên tin nhắn cuối của Duck.ai trong hội thoại đã có */
  switchModelButton: 'button[aria-label="Switch model"]',

  /** Thanh hành động cuối tin nhắn AI (chứa Conversation limit %, Export, Copy, Switch model...) */
  messageActions: '[data-message-actions="true"]',

  /** Nút Copy câu trả lời và Copy code block */
  copyButton:
    'button[data-copyairesponse="true"], button[aria-label="Copy to clipboard"]',
  copyCodeButton: [
    'button[data-streamdown="code-block-copy-button"]',
    'button[title*="Copy Code" i]',
    'button[aria-label*="Copy code" i]',
  ].join(", "),

  /** Khu vực đính kèm ảnh / tệp trong form */
  attachButton: [
    'form button[aria-label="Add images or PDFs"]',
    'form button[aria-label="Add images"]',
    'form button[aria-label*="Add images" i]',
  ].join(", "),
  fileInput: 'form input[type="file"], input[type="file"][accept*="image"]',

  /** Nút tóm tắt & tiếp tục khi cuộc trò chuyện Duck.ai chạm giới hạn độ dài tối đa */
  summarizeAndContinueButton: 'button:has-text("Summarize and Continue")',

  /** Nút trên thẻ hỏi chia sẻ vị trí ("Use your approximate location for more accurate results?") */
  locationUseButton: 'button[aria-label="Use Location"]',
  locationDeclineButton: 'button[aria-label="Don\'t Use"]',

  /** Vùng thông báo trạng thái & cảnh báo lỗi */
  usageLimitBanner: '[data-testid="UsageLimitBanner"]',
  liveRegion: '[aria-live="polite"]',
  errorBanner: '[role="alert"], [role="status"]',
} as const;
