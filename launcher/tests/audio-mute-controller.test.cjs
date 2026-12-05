const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AudioMuteController } = require("../electron/app/audio-mute-controller.cjs");
const { createStateStore } = require("../electron/infra/state-store.cjs");

function createFakeWebContents({ destroyed = false } = {}) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => destroyed,
    setAudioMuted: (muted) => {
      calls.push(muted);
    },
  };
}

test("AudioMuteController mutes existing and newly created WebContents and reacts to live toggles", () => {
  const app = new EventEmitter();
  const mainContents = createFakeWebContents();
  const destroyedContents = createFakeWebContents({ destroyed: true });
  const pool = [mainContents, destroyedContents];

  const controller = new AudioMuteController({
    app,
    webContents: { getAllWebContents: () => pool },
    isMuted: () => true,
  });

  controller.attach();
  assert.deepEqual(mainContents.calls, [true]);
  assert.deepEqual(destroyedContents.calls, []);

  const turnTabContents = createFakeWebContents();
  pool.push(turnTabContents);
  app.emit("web-contents-created", {}, turnTabContents);
  assert.deepEqual(turnTabContents.calls, [true]);

  controller.setMuted(false);
  assert.deepEqual(mainContents.calls, [true, false]);
  assert.deepEqual(turnTabContents.calls, [true, false]);

  const unmutedPopup = createFakeWebContents();
  pool.push(unmutedPopup);
  app.emit("web-contents-created", {}, unmutedPopup);
  assert.deepEqual(unmutedPopup.calls, [false]);

  controller.setMuted(true);
  assert.deepEqual(unmutedPopup.calls, [false, true]);

  controller.detach();
  const afterDetach = createFakeWebContents();
  app.emit("web-contents-created", {}, afterDetach);
  assert.deepEqual(afterDetach.calls, []);
});

test("stateStore persists muteAllAudio preference and defaults to true when missing or invalid", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-mute-state-"));
  const file = path.join(root, "state.json");
  try {
    const store = createStateStore(file);
    assert.equal(store.read().muteAllAudio, true);

    store.update({ muteAllAudio: false });
    assert.equal(createStateStore(file).read().muteAllAudio, false);

    fs.writeFileSync(file, JSON.stringify({ version: 1, muteAllAudio: "invalid" }));
    assert.equal(createStateStore(file).read().muteAllAudio, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
