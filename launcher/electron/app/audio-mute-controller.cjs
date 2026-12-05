"use strict";

/**
 * Điều khiển trạng thái tắt tiếng toàn bộ Chromium `WebContents` trong ứng dụng
 * (bao gồm cửa sổ chính, tab trình duyệt chính, tab chạy nền và popup).
 */
class AudioMuteController {
  constructor({ app, webContents, isMuted = () => true, logger = null } = {}) {
    this.app = app || null;
    this.webContents = webContents || null;
    this.isMuted = typeof isMuted === "function" ? isMuted : () => Boolean(isMuted);
    this.logger = logger || null;
    this.muted = Boolean(this.isMuted());
    this.attached = false;
    this._onWebContentsCreated = (_event, contents) => {
      this.applyTo(contents);
    };
  }

  attach() {
    this.muted = Boolean(this.isMuted());
    if (!this.attached && typeof this.app?.on === "function") {
      this.app.on("web-contents-created", this._onWebContentsCreated);
      this.attached = true;
    }
    this.applyToAll();
    return this;
  }

  detach() {
    if (!this.attached) return this;
    if (typeof this.app?.off === "function") {
      this.app.off("web-contents-created", this._onWebContentsCreated);
    } else if (typeof this.app?.removeListener === "function") {
      this.app.removeListener("web-contents-created", this._onWebContentsCreated);
    }
    this.attached = false;
    return this;
  }

  setMuted(muted) {
    this.muted = muted === true;
    const count = this.applyToAll();
    this.logger?.info?.("launcher.audio_mute_updated", {
      muted: this.muted,
      webContentsCount: count,
    });
    return this.muted;
  }

  applyTo(contents) {
    if (!contents || contents.isDestroyed?.() || typeof contents.setAudioMuted !== "function") {
      return false;
    }
    try {
      contents.setAudioMuted(this.muted);
      return true;
    } catch {
      return false;
    }
  }

  applyToAll() {
    if (typeof this.webContents?.getAllWebContents !== "function") return 0;
    let applied = 0;
    for (const contents of this.webContents.getAllWebContents()) {
      if (this.applyTo(contents)) applied += 1;
    }
    return applied;
  }
}

module.exports = {
  AudioMuteController,
};
