/**
 * Tập trung các selector DOM đã xác minh cho Claude Web (`claude.ai`).
 */
export const CLAUDE_SELECTORS = {
  composer:
    'div[data-testid="chat-input"][contenteditable="true"], [data-testid="chat-input"][role="textbox"]',
  sendButton:
    'button[data-testid="chat-input-send"], button[aria-label="Send message"]',
  stopButton:
    'button[aria-label="Stop response"], button[aria-label="Stop generating"], button[data-testid="stop-button"], button[aria-label*="Stop" i][type="button"]',
  fileInput:
    'input[type="file"][data-testid="file-upload"], #chat-input-file-upload-onpage',
  attachButton:
    'button[data-testid="chat-input-attach"], button[aria-label*="Add files" i]',
  pastedChip:
    '[data-testid*="pasted" i], [data-testid*="attachment" i], [data-testid*="file-thumbnail" i]',
  userMessage: '[data-testid="user-message"]',
  assistantMessage: '[data-testid="assistant-message"]',
  assistantStreaming: '[data-testid="assistant-message"][data-is-streaming="true"]',
  turnStatus: '[data-testid="TurnStatus"]',
  responseProse: ".prose",
  codeBlock: "pre",
  messageActions: '[data-testid="message-actions"]',
  actionBarCopy:
    'button[data-testid="action-bar-copy"], button[data-action="copy"][aria-label="Copy"], [data-testid="message-actions"] button[aria-label="Copy"]',
  codeBlockCopy: 'button[data-testid="code-block-copy"]',
  modelSelectorTrigger: 'button[data-testid="model-selector-dropdown"]',
  openMenu: '[role="menu"]',
  userMenuButton: 'button[data-testid="user-menu-button"]',
  blockingDialog: '[role="dialog"], [role="alertdialog"], [aria-modal="true"]',
  blockingDialogDismissButton:
    'button[aria-label="Close" i], button[aria-label="Dismiss" i], button[data-testid*="close" i]',
  notices:
    '[data-testid="hub-composer-notices"], [data-testid="hub-turn-failure-announcer"], [role="alert"], [data-cds="Banner"]',
  usageLimitBanner:
    '[data-composer-send-blocked], [data-cds="Banner"] a[href*="from=ratelimit" i], [data-cds="Banner"] a[href*="understanding-usage-and-length-limits" i]',
  cloudflareChallenge:
    'iframe[src*="challenges.cloudflare.com"], #challenge-running, #challenge-stage, .cf-turnstile, input[name="cf-turnstile-response"]',
} as const;
