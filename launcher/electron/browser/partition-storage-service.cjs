"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CACHE_ENTRY_NAMES = Object.freeze([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
]);

const SAFE_PARTITION_DIR_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const PERSIST_PREFIX = "persist:";

function partitionToDirName(partition) {
  if (typeof partition !== "string") return null;
  const trimmed = partition.trim();
  if (!trimmed) return null;
  const rawName = trimmed.startsWith(PERSIST_PREFIX)
    ? trimmed.slice(PERSIST_PREFIX.length)
    : trimmed;
  if (!rawName || !SAFE_PARTITION_DIR_PATTERN.test(rawName) || rawName === "." || rawName === "..") {
    return null;
  }
  return rawName;
}

function measurePathBytes(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return 0;
  }
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(targetPath);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    total += measurePathBytes(path.join(targetPath, entry));
  }
  return total;
}

function measurePartitionCacheBytes(partitionDir) {
  let total = 0;
  for (const entryName of CACHE_ENTRY_NAMES) {
    total += measurePathBytes(path.join(partitionDir, entryName));
  }
  return total;
}

/**
 * Quản lý vòng đời dung lượng đĩa của các Electron `persist:` partition:
 * báo cáo cache/orphan, dọn cache an toàn (giữ nguyên cookie/đăng nhập),
 * xoá partition mồ côi và dọn sạch partition khi xoá profile.
 */
class PartitionStorageService {
  constructor({ userDataDir, logger = null } = {}) {
    if (typeof userDataDir !== "string" || !userDataDir.trim()) {
      throw new Error("PartitionStorageService requires a non-empty userDataDir");
    }
    this.userDataDir = path.resolve(userDataDir);
    this.partitionsRoot = path.join(this.userDataDir, "Partitions");
    this.chromeLoginProfilesRoot = path.join(this.userDataDir, "chrome-login-profiles");
    this.logger = logger;
  }

  resolvePartitionDir(partition) {
    const dirName = partitionToDirName(partition);
    if (!dirName) return null;
    const candidate = path.resolve(this.partitionsRoot, dirName);
    const relative = path.relative(this.partitionsRoot, candidate);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || relative.includes(path.sep)) {
      return null;
    }
    return candidate;
  }

  _activeDirNameSet(activePartitions) {
    const names = new Set();
    for (const partition of activePartitions || []) {
      const dirName = partitionToDirName(partition);
      if (dirName) names.add(dirName);
    }
    return names;
  }

  _listExistingPartitionDirs() {
    let entries;
    try {
      entries = fs.readdirSync(this.partitionsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const result = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!SAFE_PARTITION_DIR_PATTERN.test(entry.name)) continue;
      const fullPath = path.resolve(this.partitionsRoot, entry.name);
      const relative = path.relative(this.partitionsRoot, fullPath);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || relative.includes(path.sep)) {
        continue;
      }
      result.push({ name: entry.name, dir: fullPath });
    }
    return result;
  }

  getStorageReport(activePartitions = []) {
    const activeNames = this._activeDirNameSet(activePartitions);
    const existing = this._listExistingPartitionDirs();

    let totalCacheBytes = 0;
    let totalPartitionsBytes = 0;
    let activePartitionsCount = 0;
    let orphanBytes = 0;
    const orphanPartitions = [];

    for (const item of existing) {
      const sizeBytes = measurePathBytes(item.dir);
      totalPartitionsBytes += sizeBytes;
      if (activeNames.has(item.name)) {
        activePartitionsCount += 1;
        totalCacheBytes += measurePartitionCacheBytes(item.dir);
      } else {
        orphanBytes += sizeBytes;
        orphanPartitions.push({
          name: item.name,
          sizeBytes,
        });
      }
    }

    orphanPartitions.sort((a, b) => b.sizeBytes - a.sizeBytes);
    const chromeLoginProfilesBytes = measurePathBytes(this.chromeLoginProfilesRoot);

    return {
      partitionsRoot: this.partitionsRoot,
      totalPartitionsBytes,
      totalCacheBytes,
      activePartitionsCount,
      orphanPartitions,
      orphanBytes,
      chromeLoginProfilesBytes,
    };
  }

  async clearCaches(activePartitions = [], resolveSession = null) {
    const activeNames = this._activeDirNameSet(activePartitions);
    const uniquePartitions = [];
    const seen = new Set();
    for (const partition of activePartitions || []) {
      const dirName = partitionToDirName(partition);
      if (!dirName || seen.has(dirName)) continue;
      seen.add(dirName);
      uniquePartitions.push({ partition, dirName });
    }

    let beforeBytes = 0;
    let clearedPartitions = 0;

    for (const { partition, dirName } of uniquePartitions) {
      const dir = this.resolvePartitionDir(partition);
      if (dir && fs.existsSync(dir)) {
        beforeBytes += measurePartitionCacheBytes(dir);
      }
      const electronSession = typeof resolveSession === "function" ? resolveSession(partition) : null;
      if (electronSession) {
        try {
          if (typeof electronSession.clearCache === "function") {
            await electronSession.clearCache();
          }
          if (typeof electronSession.clearCodeCaches === "function") {
            await electronSession.clearCodeCaches({});
          }
          if (typeof electronSession.clearAuthCache === "function") {
            await electronSession.clearAuthCache();
          }
          clearedPartitions += 1;
        } catch (error) {
          this.logger?.warn?.("browser.partition_cache_clear_failed", {
            partition: dirName,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (dir && activeNames.has(dirName)) {
        // Fallback khi không có session resolver (ví dụ unit test hoặc offline cleanup).
        for (const entryName of CACHE_ENTRY_NAMES) {
          try {
            fs.rmSync(path.join(dir, entryName), { recursive: true, force: true });
          } catch {}
        }
        clearedPartitions += 1;
      }
    }

    let afterBytes = 0;
    for (const { partition } of uniquePartitions) {
      const dir = this.resolvePartitionDir(partition);
      if (dir && fs.existsSync(dir)) {
        afterBytes += measurePartitionCacheBytes(dir);
      }
    }

    const freedBytes = Math.max(0, beforeBytes - afterBytes);
    this.logger?.info?.("browser.partition_caches_cleared", {
      clearedPartitions,
      beforeBytes,
      afterBytes,
      freedBytes,
    });
    return {
      clearedPartitions,
      beforeBytes,
      afterBytes,
      freedBytes,
      report: this.getStorageReport(activePartitions),
    };
  }

  removeOrphanPartitions(activePartitions = []) {
    const activeNames = this._activeDirNameSet(activePartitions);
    const existing = this._listExistingPartitionDirs();
    const removed = [];
    const failed = [];
    let freedBytes = 0;

    for (const item of existing) {
      if (activeNames.has(item.name)) continue;
      const sizeBytes = measurePathBytes(item.dir);
      try {
        fs.rmSync(item.dir, { recursive: true, force: true });
        if (!fs.existsSync(item.dir)) {
          removed.push({ name: item.name, sizeBytes });
          freedBytes += sizeBytes;
        } else {
          failed.push({ name: item.name, error: "Directory still exists after removal" });
        }
      } catch (error) {
        failed.push({
          name: item.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.logger?.info?.("browser.orphan_partitions_removed", {
      removedCount: removed.length,
      failedCount: failed.length,
      freedBytes,
    });
    return {
      removed,
      failed,
      freedBytes,
      report: this.getStorageReport(activePartitions),
    };
  }

  async purgeDeletedPartition(partition, electronSession = null) {
    const dirName = partitionToDirName(partition);
    if (electronSession) {
      try {
        await electronSession.clearStorageData?.();
      } catch {}
      try {
        await electronSession.clearCache?.();
      } catch {}
      try {
        await electronSession.clearCodeCaches?.({});
      } catch {}
      try {
        await electronSession.clearAuthCache?.();
      } catch {}
      try {
        electronSession.flushStorageData?.();
      } catch {}
    }

    const dir = this.resolvePartitionDir(partition);
    let removedDir = false;
    if (dir && fs.existsSync(dir)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removedDir = !fs.existsSync(dir);
      } catch (error) {
        this.logger?.warn?.("browser.deleted_partition_dir_cleanup_failed", {
          partition: dirName,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { partition: dirName, removedDir };
  }
}

module.exports = {
  CACHE_ENTRY_NAMES,
  PartitionStorageService,
  measurePartitionCacheBytes,
  measurePathBytes,
  partitionToDirName,
};
