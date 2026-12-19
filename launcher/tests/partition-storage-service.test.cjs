const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  PartitionStorageService,
  partitionToDirName,
} = require("../electron/browser/partition-storage-service.cjs");

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-partition-storage-"));
}

function writeSizedFile(filePath, bytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 1));
}

test("partitionToDirName strips persist: prefix and blocks path traversal", () => {
  assert.equal(partitionToDirName("persist:codex-web-aistudio-p2"), "codex-web-aistudio-p2");
  assert.equal(partitionToDirName("codex-web-gemini"), "codex-web-gemini");
  assert.equal(partitionToDirName("persist:../escape"), null);
  assert.equal(partitionToDirName(".."), null);
  assert.equal(partitionToDirName("foo/bar"), null);
  assert.equal(partitionToDirName(""), null);
});

test("getStorageReport separates active cache from orphan partitions and keeps cookies intact on clearCaches", async () => {
  const userDataDir = createTempDir();
  try {
    const activeDir = path.join(userDataDir, "Partitions", "codex-web-aistudio");
    writeSizedFile(path.join(activeDir, "Cache", "data_1"), 1024);
    writeSizedFile(path.join(activeDir, "Code Cache", "js", "entry"), 2048);
    writeSizedFile(path.join(activeDir, "Cookies"), 512);
    writeSizedFile(path.join(activeDir, "Local Storage", "leveldb", "000001.ldb"), 256);

    const orphanDir = path.join(userDataDir, "Partitions", "codex-web-gpt-qwen");
    writeSizedFile(path.join(orphanDir, "Cache", "old"), 4096);

    const chromeProfileFile = path.join(userDataDir, "chrome-login-profiles", "ai-studio", "default", "Cookies");
    writeSizedFile(chromeProfileFile, 768);

    const service = new PartitionStorageService({ userDataDir });
    const report = service.getStorageReport(["persist:codex-web-aistudio"]);
    assert.equal(report.activePartitionsCount, 1);
    assert.equal(report.totalCacheBytes, 3072);
    assert.equal(report.orphanPartitions.length, 1);
    assert.equal(report.orphanPartitions[0].name, "codex-web-gpt-qwen");
    assert.equal(report.orphanBytes, 4096);
    assert.equal(report.chromeLoginProfilesBytes, 768);

    // Clear caches without session resolver (offline fallback deletes only cache directories).
    const cleared = await service.clearCaches(["persist:codex-web-aistudio"], null);
    assert.equal(cleared.clearedPartitions, 1);
    assert.equal(cleared.freedBytes, 3072);
    assert.equal(fs.existsSync(path.join(activeDir, "Cookies")), true);
    assert.equal(fs.existsSync(path.join(activeDir, "Local Storage", "leveldb", "000001.ldb")), true);
    assert.equal(fs.existsSync(path.join(activeDir, "Cache")), false);
    assert.equal(fs.existsSync(path.join(activeDir, "Code Cache")), false);

    // Remove orphans must not touch active partitions.
    const orphanResult = service.removeOrphanPartitions(["persist:codex-web-aistudio"]);
    assert.equal(orphanResult.removed.length, 1);
    assert.equal(orphanResult.freedBytes, 4096);
    assert.equal(fs.existsSync(orphanDir), false);
    assert.equal(fs.existsSync(activeDir), true);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("clearCaches uses Electron session APIs when resolver is supplied", async () => {
  const userDataDir = createTempDir();
  try {
    const activeDir = path.join(userDataDir, "Partitions", "codex-web-gemini");
    writeSizedFile(path.join(activeDir, "Cache", "a"), 1000);
    const calls = [];
    const fakeSession = {
      async clearCache() {
        calls.push("clearCache");
        fs.rmSync(path.join(activeDir, "Cache"), { recursive: true, force: true });
      },
      async clearCodeCaches() { calls.push("clearCodeCaches"); },
      async clearAuthCache() { calls.push("clearAuthCache"); },
    };

    const service = new PartitionStorageService({ userDataDir });
    const result = await service.clearCaches(["persist:codex-web-gemini"], () => fakeSession);
    assert.deepEqual(calls, ["clearCache", "clearCodeCaches", "clearAuthCache"]);
    assert.equal(result.clearedPartitions, 1);
    assert.equal(result.freedBytes, 1000);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("purgeDeletedPartition clears Electron session data/caches and removes partition folder", async () => {
  const userDataDir = createTempDir();
  try {
    const partDir = path.join(userDataDir, "Partitions", "codex-web-aistudio-p3");
    writeSizedFile(path.join(partDir, "Cache", "c"), 1000);
    writeSizedFile(path.join(partDir, "Cookies"), 256);

    const calls = [];
    const fakeSession = {
      async clearStorageData() { calls.push("clearStorageData"); },
      async clearCache() { calls.push("clearCache"); },
      async clearCodeCaches() { calls.push("clearCodeCaches"); },
      async clearAuthCache() { calls.push("clearAuthCache"); },
      flushStorageData() { calls.push("flushStorageData"); },
    };

    const service = new PartitionStorageService({ userDataDir });
    const res = await service.purgeDeletedPartition("persist:codex-web-aistudio-p3", fakeSession);
    assert.deepEqual(calls, [
      "clearStorageData",
      "clearCache",
      "clearCodeCaches",
      "clearAuthCache",
      "flushStorageData",
    ]);
    assert.equal(res.partition, "codex-web-aistudio-p3");
    assert.equal(res.removedDir, true);
    assert.equal(fs.existsSync(partDir), false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
