import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { CLAUDE_SELECTORS } from "./selectors";

const CACHE_EPOCH = randomUUID();

export interface ClaudeCapabilityCacheScope {
  readonly conversationKey: string;
  readonly existingConversationId?: string;
  readonly launcherReused: boolean;
}

type CacheOperation = "read" | "arm" | "commit" | "clear";

interface CacheCommand {
  operation: CacheOperation;
  epoch: string;
  scope: string;
  key: string;
  effort: string;
  conversationId: string;
  triggerSelector: string;
  menuSelector: string;
}

/**
 * Cache trạng thái capability đã xác minh gắn với document trình duyệt thực tế của Claude Web.
 */
export class ClaudeCapabilityDocumentCache {
  public async consume(
    page: Page,
    scope: ClaudeCapabilityCacheScope,
    key: string,
    effort: string,
  ): Promise<boolean> {
    if (!scope.launcherReused || !scope.existingConversationId) return false;
    return this.run(page, "read", scope.conversationKey, key, effort, scope.existingConversationId);
  }

  public async arm(
    page: Page,
    scope: ClaudeCapabilityCacheScope,
    key: string,
    effort: string,
  ): Promise<boolean> {
    if (!scope.conversationKey || !effort) return false;
    return this.run(page, "arm", scope.conversationKey, key, effort);
  }

  public async commit(
    page: Page,
    conversationKey: string,
    conversationId: string,
  ): Promise<boolean> {
    if (!conversationKey || !conversationId) return false;
    return this.run(page, "commit", conversationKey, "", "", conversationId);
  }

  public async clear(page: Page): Promise<void> {
    await this.run(page, "clear");
  }

  private async run(
    page: Page,
    operation: CacheOperation,
    scope = "",
    key = "",
    effort = "",
    conversationId = "",
  ): Promise<boolean> {
    if (typeof page.evaluate !== "function") return false;
    const command: CacheCommand = {
      operation,
      epoch: CACHE_EPOCH,
      scope,
      key,
      effort,
      conversationId,
      triggerSelector: CLAUDE_SELECTORS.modelSelectorTrigger,
      menuSelector: CLAUDE_SELECTORS.openMenu,
    };
    return page
      .evaluate(executeClaudeCapabilityCacheCommand, command)
      .then((result) => result === true)
      .catch(() => false);
  }
}

export function executeClaudeCapabilityCacheCommand(command: CacheCommand): boolean {
  interface Guard {
    epoch: string;
    scope: string;
    key: string;
    effort: string;
    conversationId: string;
    committed: boolean;
    documentUrl: string;
  }

  const win = window as unknown as {
    __codexClaudeCapabilityGuard?: Guard | null;
  };
  if (command.operation === "clear") {
    win.__codexClaudeCapabilityGuard = null;
    return true;
  }

  const trigger = document.querySelector<HTMLElement>(command.triggerSelector);
  const triggerReady = Boolean(
    trigger &&
      !trigger.hasAttribute("disabled") &&
      trigger.getAttribute("aria-disabled") !== "true",
  );
  const openMenu = document.querySelector<HTMLElement>(command.menuSelector);

  if (command.operation === "arm") {
    if (!triggerReady || openMenu) {
      win.__codexClaudeCapabilityGuard = null;
      return false;
    }
    win.__codexClaudeCapabilityGuard = {
      epoch: command.epoch,
      scope: command.scope,
      key: command.key,
      effort: command.effort,
      conversationId: "",
      committed: false,
      documentUrl: location.href,
    };
    return true;
  }

  const guard = win.__codexClaudeCapabilityGuard;
  if (!guard || guard.epoch !== command.epoch || guard.scope !== command.scope) {
    win.__codexClaudeCapabilityGuard = null;
    return false;
  }

  if (command.operation === "commit") {
    if (!triggerReady) {
      win.__codexClaudeCapabilityGuard = null;
      return false;
    }
    guard.conversationId = command.conversationId;
    guard.committed = true;
    guard.documentUrl = location.href;
    return true;
  }

  if (
    !guard.committed ||
    !triggerReady ||
    openMenu ||
    guard.key !== command.key ||
    guard.effort !== command.effort ||
    guard.conversationId !== command.conversationId ||
    guard.documentUrl !== location.href
  ) {
    win.__codexClaudeCapabilityGuard = null;
    return false;
  }

  return true;
}
