"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const asar = require("@electron/asar");

const LAUNCHER_ROOT = path.resolve(__dirname, "..");
const DEFAULT_OUT_DIR = path.join(LAUNCHER_ROOT, "release", "patches");

function parseArgs(argv) {
  const options = {
    version: null,
    build: false,
    outDir: DEFAULT_OUT_DIR,
    label: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--build") {
      options.build = true;
    } else if (arg === "--version" && argv[i + 1]) {
      options.version = String(argv[++i]).trim();
    } else if (arg === "--out" && argv[i + 1]) {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === "--label" && argv[i + 1]) {
      options.label = String(argv[++i])
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
    } else if (arg === "--help" || arg === "-h") {
      console.log([
        "Cách dùng: node scripts/export-hot-patch.cjs [options]",
        "  --build             Chạy `bun run build` trước khi đóng gói",
        "  --version <x.y.z>   Ghi đè version trong package.json bên trong app.asar tạm",
        "                      (để khớp với runtime/manifest.json đang cài trên Windows)",
        "  --label <name>      Nhãn thêm vào tên file zip (vd: issue-227)",
        "  --out <dir>         Thư mục xuất (mặc định: launcher/release/patches)",
      ].join("\n"));
      process.exit(0);
    } else {
      throw new Error(`Tham số không hợp lệ: ${arg}`);
    }
  }
  return options;
}

function copyMatchingFile(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);
}

function copyDirectoryRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function stageFromBuildPattern(pattern, stageRoot) {
  if (pattern.endsWith("/**")) {
    const relDir = pattern.slice(0, -3);
    const srcDir = path.join(LAUNCHER_ROOT, relDir);
    if (!fs.existsSync(srcDir)) {
      throw new Error(`Thiếu thư mục cần đóng gói: ${srcDir}`);
    }
    copyDirectoryRecursive(srcDir, path.join(stageRoot, relDir));
    return;
  }

  if (pattern.includes("*")) {
    const dirPart = path.dirname(pattern);
    const basePart = path.basename(pattern);
    const regex = new RegExp(
      `^${basePart.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
    );
    const srcDir = path.join(LAUNCHER_ROOT, dirPart);
    if (!fs.existsSync(srcDir)) return;
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.isFile() && regex.test(entry.name)) {
        copyMatchingFile(
          path.join(srcDir, entry.name),
          path.join(stageRoot, dirPart, entry.name),
        );
      }
    }
    return;
  }

  const srcPath = path.join(LAUNCHER_ROOT, pattern);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Thiếu file cần đóng gói: ${srcPath}`);
  }
  copyMatchingFile(srcPath, path.join(stageRoot, pattern));
}

function latestMtimeMs(targetPath) {
  let latest = 0;
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return stat.mtimeMs;
  if (!stat.isDirectory()) return 0;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const childMtime = latestMtimeMs(path.join(targetPath, entry.name));
    if (childMtime > latest) latest = childMtime;
  }
  return latest;
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function createZipArchive(sourceFiles, zipPath) {
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  if (process.platform === "win32") {
    const escaped = sourceFiles.map((file) => `'${file.replace(/'/g, "''")}'`).join(",");
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", `Compress-Archive -Path ${escaped} -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`],
      { stdio: "inherit" },
    );
    return;
  }
  execFileSync("zip", ["-j", "-q", zipPath, ...sourceFiles], { stdio: "inherit" });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const pkgPath = path.join(LAUNCHER_ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  if (options.build) {
    console.log("Đang build renderer (bun run build)...");
    execFileSync("bun", ["run", "build"], { cwd: LAUNCHER_ROOT, stdio: "inherit" });
  }

  const distDir = path.join(LAUNCHER_ROOT, "dist");
  const distIndexPath = path.join(distDir, "index.html");
  if (!fs.existsSync(distIndexPath)) {
    throw new Error("Chưa có launcher/dist/index.html. Hãy chạy lại với cờ --build.");
  }
  if (!options.build) {
    const srcMtime = latestMtimeMs(path.join(LAUNCHER_ROOT, "src"));
    const distMtime = fs.statSync(distIndexPath).mtimeMs;
    if (srcMtime > distMtime) {
      console.warn(
        "⚠️  CẢNH BÁO: launcher/src/ có thay đổi mới hơn launcher/dist/. "
        + "Nếu vừa sửa giao diện, hãy chạy lại với cờ `--build` để tránh đóng gói dist cũ!",
      );
    }
  }

  const patterns = Array.isArray(pkg.build?.files) ? pkg.build.files : [];
  if (patterns.length === 0) {
    throw new Error("Không tìm thấy build.files trong launcher/package.json.");
  }

  const effectiveVersion = options.version || pkg.version;
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-patch-"));
  const workOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-patch-out-"));

  try {
    for (const pattern of patterns) {
      stageFromBuildPattern(pattern, stageRoot);
    }

    if (options.version && options.version !== pkg.version) {
      const stagedPkgPath = path.join(stageRoot, "package.json");
      const stagedPkg = JSON.parse(fs.readFileSync(stagedPkgPath, "utf8"));
      stagedPkg.version = options.version;
      fs.writeFileSync(stagedPkgPath, `${JSON.stringify(stagedPkg, null, 2)}\n`, "utf8");
    }

    fs.mkdirSync(options.outDir, { recursive: true });
    const asarPath = path.join(workOutDir, "app.asar");
    await asar.createPackage(stageRoot, asarPath);

    const asarSize = fs.statSync(asarPath).size;
    const asarHash = sha256File(asarPath);

    const readmePath = path.join(workOutDir, "HUONG-DAN.txt");
    fs.writeFileSync(
      readmePath,
      [
        "HUONG DAN CAP NHAT NHE (HOT PATCH app.asar) - CODEX HUB",
        "=======================================================",
        `Phien ban app.asar : ${effectiveVersion}`,
        `SHA-256 app.asar   : ${asarHash}`,
        `Dung luong app.asar: ${formatBytes(asarSize)}`,
        "",
        "Luu y quan trong:",
        "- Ban patch nay CHI ap dung khi may Windows dang cai dung phien ban",
        `  Codex Hub ${effectiveVersion} (cung Electron/Bun va khong doi src/ runtime).`,
        "",
        "Cach 1 - Nhanh (1 dong PowerShell, tu dong tim dung thu muc cai):",
        "- Giai nen zip, mo PowerShell NGAY TRONG thu muc chua file app.asar, roi dan:",
        'if (!(Test-Path .\\app.asar)) { throw "Chay lenh trong thu muc co file app.asar!" }; $exe = (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -match \'Codex\' -and (Test-Path (Join-Path (Split-Path $_.Path) "resources\\app.asar")) } | Select-Object -First 1).Path; if (!$exe) { $exe = (Get-ChildItem "$env:LOCALAPPDATA\\Programs","$env:ProgramFiles" -Directory -Filter "*Codex*" -ErrorAction SilentlyContinue | ForEach-Object { Get-ChildItem $_.FullName -Filter "*.exe" -Depth 1 -ErrorAction SilentlyContinue } | Where-Object { Test-Path (Join-Path $_.DirectoryName "resources\\app.asar") } | Select-Object -First 1).FullName }; if (!$exe) { throw "Khong tim thay thu muc cai Codex! Chuot phai shortcut Codex -> Open file location de xem duong dan." }; $p = Split-Path $exe; $n = [IO.Path]::GetFileNameWithoutExtension($exe); Write-Host "Patch vao: $p"; Stop-Process -Name $n -Force -ErrorAction SilentlyContinue; Start-Sleep 2; Copy-Item "$p\\resources\\app.asar" "$p\\resources\\app.asar.bak" -Force; Copy-Item .\\app.asar "$p\\resources\\app.asar" -Force; Start-Process $exe',
        "",
        "Cach 2 - Thu cong (~10 giay):",
        "1. Thoat han Codex Hub (chuot phai icon khay he thong -> Quit).",
        "2. Chuot phai shortcut Codex tren Desktop -> Open file location, roi mo thu muc `resources`.",
        "3. Doi ten file cu `app.asar` thanh `app.asar.bak` (de backup).",
        "4. Chep file `app.asar` trong goi zip nay vao thu muc do.",
        "5. Mo lai Codex Hub nhu binh thuong.",
        "",
        "Neu gap loi muon quay lai ban cu (1 dong PowerShell):",
        '$exe = (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -match \'Codex\' -and (Test-Path (Join-Path (Split-Path $_.Path) "resources\\app.asar.bak")) } | Select-Object -First 1).Path; if (!$exe) { $exe = (Get-ChildItem "$env:LOCALAPPDATA\\Programs","$env:ProgramFiles" -Directory -Filter "*Codex*" -ErrorAction SilentlyContinue | ForEach-Object { Get-ChildItem $_.FullName -Filter "*.exe" -Depth 1 -ErrorAction SilentlyContinue } | Where-Object { Test-Path (Join-Path $_.DirectoryName "resources\\app.asar.bak") } | Select-Object -First 1).FullName }; if (!$exe) { throw "Khong tim thay app.asar.bak!" }; $p = Split-Path $exe; $n = [IO.Path]::GetFileNameWithoutExtension($exe); Stop-Process -Name $n -Force -ErrorAction SilentlyContinue; Start-Sleep 2; Copy-Item "$p\\resources\\app.asar.bak" "$p\\resources\\app.asar" -Force; Start-Process $exe',
        "",
      ].join("\r\n"),
      "utf8",
    );

    const suffix = options.label ? `-${options.label}` : "";
    const zipName = `codex-hub-patch-${effectiveVersion}${suffix}.zip`;
    const zipPath = path.join(options.outDir, zipName);
    createZipArchive([asarPath, readmePath], zipPath);

    const zipSize = fs.statSync(zipPath).size;
    console.log("");
    console.log("Đã xuất gói hot-patch thành công:");
    console.log(`- File zip : ${zipPath} (${formatBytes(zipSize)})`);
    console.log(`- app.asar : ${formatBytes(asarSize)} | SHA-256: ${asarHash}`);
    console.log(`- Version  : ${effectiveVersion}${options.version && options.version !== pkg.version ? ` (override từ ${pkg.version})` : ""}`);
    console.log("");
    console.log("Lưu ý: Chỉ dùng patch app.asar khi không sửa src/ (runtime), Electron, Bun hay dependencies.");
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
    fs.rmSync(workOutDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("Xuất hot-patch thất bại:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
