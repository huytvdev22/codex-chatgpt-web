export interface SpeechSurfaceSlotLease {
  readonly slotIndex: number;
  release(): void;
}

/**
 * Tạo `conversationKeySource` cho luồng AI Studio TTS (`/generate-speech`):
 * - Luồng đơn (slot 0, không truyền `x-codex-conversation-key`) giữ nguyên key cũ
 *   `speech:<profileId>:<modelId>` (hoặc `speech:<modelId>`).
 * - Các luồng song song (slot >= 1) dùng hậu tố `:slot-<N>` để mỗi worker mở tab riêng
 *   và vẫn tái sử dụng lại đúng tab đó ở các lượt kế tiếp.
 * - Khi caller truyền tường minh `x-codex-conversation-key`, dùng hậu tố `:key:<value>`.
 */
export function buildSpeechConversationKeySource(params: {
  profileId?: string;
  modelId: string;
  explicitConversationKey?: string;
  slotIndex?: number;
}): string {
  const cleanModel = params.modelId.trim();
  const cleanProfile = params.profileId?.trim();
  const base = cleanProfile ? `speech:${cleanProfile}:${cleanModel}` : `speech:${cleanModel}`;
  const cleanExplicit = params.explicitConversationKey?.trim();
  if (cleanExplicit) {
    return `${base}:key:${cleanExplicit}`;
  }
  if (typeof params.slotIndex === "number" && params.slotIndex > 0) {
    return `${base}:slot-${params.slotIndex}`;
  }
  return base;
}

/**
 * Pool cấp phát slot song song nhẹ theo `(profileId, modelId)` cho tác vụ AI Studio TTS.
 * Luôn cấp `slotIndex` nhỏ nhất đang rảnh (`0, 1, 2, ...`) và hoàn trả khi lượt kết thúc
 * để Launcher `TurnTabManager` vừa mở được nhiều tab song song vừa tái sử dụng tab đã giữ.
 */
export class SpeechSurfaceSlotPool {
  private static readonly defaultInstance = new SpeechSurfaceSlotPool();

  private readonly activeSlotsByPool = new Map<string, Set<number>>();

  public static getInstance(): SpeechSurfaceSlotPool {
    return SpeechSurfaceSlotPool.defaultInstance;
  }

  public acquire(poolKey: string): SpeechSurfaceSlotLease {
    let activeSlots = this.activeSlotsByPool.get(poolKey);
    if (!activeSlots) {
      activeSlots = new Set<number>();
      this.activeSlotsByPool.set(poolKey, activeSlots);
    }

    let slotIndex = 0;
    while (activeSlots.has(slotIndex)) {
      slotIndex += 1;
    }
    activeSlots.add(slotIndex);

    let released = false;
    return {
      slotIndex,
      release: () => {
        if (released) return;
        released = true;
        const current = this.activeSlotsByPool.get(poolKey);
        if (!current) return;
        current.delete(slotIndex);
        if (current.size === 0) {
          this.activeSlotsByPool.delete(poolKey);
        }
      },
    };
  }

  public getActiveCount(poolKey?: string): number {
    if (poolKey !== undefined) {
      return this.activeSlotsByPool.get(poolKey)?.size ?? 0;
    }
    let total = 0;
    for (const slots of this.activeSlotsByPool.values()) {
      total += slots.size;
    }
    return total;
  }
}
