import type { Page, Request } from "playwright-core";

export type BrowserGenerationNetworkState =
  | "unknown"
  | "in_flight"
  | "finished";

export interface GenerationNetworkSnapshot {
  readonly inFlight: boolean;
  readonly seenGenerationRequest: boolean;
  readonly completedCount: number;
  readonly lastFinishedAt?: number;
  readonly state: BrowserGenerationNetworkState;
}

interface PageTrackerState {
  readonly inFlight: Set<Request>;
  seenGenerationRequest: boolean;
  completedCount: number;
  lastFinishedAt?: number;
  cleanup: () => void;
}

/**
 * Bộ theo dõi HTTP request generate dùng chung cho các web browser worker
 * (ChatGPT, Claude, AI Studio, Gemini, Duck.ai).
 *
 * Phân biệt 3 trạng thái:
 * - `"in_flight"`: đang có ít nhất 1 HTTP stream/request generate mở.
 * - `"finished"`: đã từng thấy request generate trong lượt này và tất cả đã kết thúc/failed.
 * - `"unknown"`: chưa từng bắt gặp request khớp predicate (vd: hãng đổi URL endpoint hoặc mock test).
 */
export class GenerationNetworkTracker {
  private readonly states = new WeakMap<Page, PageTrackerState>();

  constructor(
    private readonly isGenerationRequest: (url: string, method: string) => boolean,
  ) {}

  public attach(page: Page): void {
    this.cleanup(page);
    const inFlight = new Set<Request>();
    const state: PageTrackerState = {
      inFlight,
      seenGenerationRequest: false,
      completedCount: 0,
      cleanup: () => {
        inFlight.clear();
      },
    };

    if (typeof page.on === "function" && typeof page.off === "function") {
      const onRequest = (req: Request) => {
        let url = "";
        let method = "";
        try {
          url = req.url();
          method = req.method();
        } catch {
          return;
        }
        if (!this.isGenerationRequest(url, method)) return;
        inFlight.add(req);
        state.seenGenerationRequest = true;
      };
      const onDone = (req: Request) => {
        if (!inFlight.delete(req)) return;
        state.completedCount += 1;
        state.lastFinishedAt = Date.now();
      };

      page.on("request", onRequest);
      page.on("requestfinished", onDone);
      page.on("requestfailed", onDone);
      state.cleanup = () => {
        page.off("request", onRequest);
        page.off("requestfinished", onDone);
        page.off("requestfailed", onDone);
        inFlight.clear();
      };
    }

    this.states.set(page, state);
  }

  public reset(page: Page): void {
    const state = this.states.get(page);
    if (!state) return;
    state.inFlight.clear();
    state.seenGenerationRequest = false;
    state.completedCount = 0;
    state.lastFinishedAt = undefined;
  }

  public cleanup(page: Page): void {
    const state = this.states.get(page);
    if (!state) return;
    state.cleanup();
    this.states.delete(page);
  }

  public hasInFlight(page: Page): boolean {
    const state = this.states.get(page);
    return Boolean(state && state.inFlight.size > 0);
  }

  public hasSeenRequest(page: Page): boolean {
    return Boolean(this.states.get(page)?.seenGenerationRequest);
  }

  public getNetworkState(page: Page): BrowserGenerationNetworkState {
    const state = this.states.get(page);
    if (!state || !state.seenGenerationRequest) return "unknown";
    return state.inFlight.size > 0 ? "in_flight" : "finished";
  }

  public getSnapshot(page: Page): GenerationNetworkSnapshot {
    const state = this.states.get(page);
    if (!state) {
      return {
        inFlight: false,
        seenGenerationRequest: false,
        completedCount: 0,
        state: "unknown",
      };
    }
    const inFlight = state.inFlight.size > 0;
    return {
      inFlight,
      seenGenerationRequest: state.seenGenerationRequest,
      completedCount: state.completedCount,
      ...(state.lastFinishedAt !== undefined
        ? { lastFinishedAt: state.lastFinishedAt }
        : {}),
      state: !state.seenGenerationRequest
        ? "unknown"
        : inFlight
          ? "in_flight"
          : "finished",
    };
  }
}
