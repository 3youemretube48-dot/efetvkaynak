import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT_DIR, 'dist-electron');
const BIN_OUT_DIR = path.join(OUT_DIR, 'bin');
const WIN_BIN_CACHE_DIR = path.join(ROOT_DIR, 'electron', 'bin', 'win32-x64');

const mode = process.argv.includes('--main-only') ? 'main-only' : 'all';

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(BIN_OUT_DIR, { recursive: true });

const MIN_MEDIA_BINARY_BYTES = 10_000_000;

function isValidPeExecutable(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < MIN_MEDIA_BINARY_BYTES) return false;
    const fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(2);
    fs.readSync(fd, header, 0, 2, 0);
    fs.closeSync(fd);
    return header[0] === 0x4d && header[1] === 0x5a; // 'MZ'
  } catch {
    return false;
  }
}

function isValidZipArchive(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < MIN_MEDIA_BINARY_BYTES) return false;
    const fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    fs.readSync(fd, header, 0, 4, 0);
    fs.closeSync(fd);
    return header[0] === 0x50 && header[1] === 0x4b; // 'PK'
  } catch {
    return false;
  }
}

function findExecutableOnWindowsPath(binaryName) {
  if (process.platform !== 'win32') return null;
  try {
    const stdout = execFileSync('where.exe', [binaryName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of stdout.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate && isValidPeExecutable(candidate)) {
        return candidate;
      }
    }
  } catch {
    // not found on PATH
  }
  return null;
}

function findFileRecursive(rootDir, targetFileName) {
  if (!fs.existsSync(rootDir)) return null;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, targetFileName);
      if (found) return found;
    } else if (entry.isFile() && entry.name.toLowerCase() === targetFileName.toLowerCase()) {
      return full;
    }
  }
  return null;
}

function verifyExecutableRuns(filePath, args = ['-version']) {
  try {
    execFileSync(filePath, args, {
      stdio: 'ignore',
      timeout: 15_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function resolveWindowsTarBinary() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const systemTar = path.join(systemRoot, 'System32', 'tar.exe');
  if (fs.existsSync(systemTar)) {
    return systemTar;
  }
  return 'tar.exe';
}

function extractZipArchive(zipPath, extractDir) {
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  const tarBin = resolveWindowsTarBinary();
  console.log(`[electron-build] Extracting FFmpeg archive using ${tarBin} -xf ...`);

  const result = spawnSync(tarBin, ['-xf', zipPath, '-C', extractDir], {
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });

  const stdoutText = (result.stdout || '').trim();
  const stderrText = (result.stderr || '').trim();

  if (result.error || result.status !== 0) {
    const details = [
      `command: ${tarBin} -xf "${zipPath}" -C "${extractDir}"`,
      `exitCode: ${result.status === null ? 'null' : result.status}`,
      result.signal ? `signal: ${result.signal}` : '',
      result.error ? `error: ${result.error.message}` : '',
      stdoutText ? `stdout:\n${stdoutText}` : 'stdout: (empty)',
      stderrText ? `stderr:\n${stderrText}` : 'stderr: (empty)',
    ]
      .filter(Boolean)
      .join('\n');

    throw new Error(`[electron-build] FFmpeg ZIP extraction failed via tar.exe:\n${details}`);
  }

  if (stdoutText) {
    console.log(stdoutText);
  }

  const extractedFfmpeg = findFileRecursive(extractDir, 'ffmpeg.exe');
  const extractedFfprobe = findFileRecursive(extractDir, 'ffprobe.exe');

  if (!extractedFfmpeg || !extractedFfprobe) {
    throw new Error(
      `[electron-build] tar.exe exited cleanly (code 0), but required binaries were not found in "${extractDir}" (ffmpeg.exe=${Boolean(extractedFfmpeg)}, ffprobe.exe=${Boolean(extractedFfprobe)}).`
    );
  }

  return { extractedFfmpeg, extractedFfprobe };
}

function ensureWindowsFfmpegBinaries() {
  const shouldBundleWin =
    process.platform === 'win32' || process.env.IPFLIX_BUNDLE_WIN_FFMPEG === '1';
  if (!shouldBundleWin) {
    return;
  }

  // Never allow producing a Windows build/EXE without valid FFmpeg & FFprobe binaries.
  const requireFfmpeg =
    process.platform === 'win32' ||
    process.env.IPFLIX_REQUIRE_FFMPEG === '1' ||
    process.env.CI === 'true';
  const destFfmpeg = path.join(BIN_OUT_DIR, 'ffmpeg.exe');
  const destFfprobe = path.join(BIN_OUT_DIR, 'ffprobe.exe');

  if (
    isValidPeExecutable(destFfmpeg) &&
    isValidPeExecutable(destFfprobe) &&
    (process.platform !== 'win32' ||
      (verifyExecutableRuns(destFfmpeg) && verifyExecutableRuns(destFfprobe)))
  ) {
    console.log('[electron-build] Verified existing Windows FFmpeg.exe & FFprobe.exe in dist-electron/bin.');
    return;
  }

  // 1. Check explicit environment overrides or local cache
  const envFfmpeg = process.env.IPFLIX_FFMPEG_PATH;
  const envFfprobe = process.env.IPFLIX_FFPROBE_PATH;
  const cachedFfmpeg = path.join(WIN_BIN_CACHE_DIR, 'ffmpeg.exe');
  const cachedFfprobe = path.join(WIN_BIN_CACHE_DIR, 'ffprobe.exe');

  const srcFfmpeg =
    (envFfmpeg && isValidPeExecutable(envFfmpeg) && envFfmpeg) ||
    (isValidPeExecutable(cachedFfmpeg) && cachedFfmpeg) ||
    findExecutableOnWindowsPath('ffmpeg.exe');
  const srcFfprobe =
    (envFfprobe && isValidPeExecutable(envFfprobe) && envFfprobe) ||
    (isValidPeExecutable(cachedFfprobe) && cachedFfprobe) ||
    findExecutableOnWindowsPath('ffprobe.exe');

  if (srcFfmpeg && srcFfprobe) {
    fs.copyFileSync(srcFfmpeg, destFfmpeg);
    fs.copyFileSync(srcFfprobe, destFfprobe);
    if (
      isValidPeExecutable(destFfmpeg) &&
      isValidPeExecutable(destFfprobe) &&
      (process.platform !== 'win32' ||
        (verifyExecutableRuns(destFfmpeg) && verifyExecutableRuns(destFfprobe)))
    ) {
      console.log('[electron-build] Bundled Windows FFmpeg & FFprobe from local installation.');
      return;
    }
  }

  if (process.platform !== 'win32') {
    if (requireFfmpeg) {
      throw new Error(
        '[electron-build] IPFLIX_REQUIRE_FFMPEG=1 requires Windows FFmpeg/FFprobe binaries.'
      );
    }
    console.warn('[electron-build] Skipping Windows FFmpeg download on non-Windows host.');
    return;
  }

  // 2. Download official static Windows x64 FFmpeg + FFprobe essentials archive
  const urls = [
    'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
    'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
    'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
  ];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipflix-ffmpeg-'));
  const zipPath = path.join(tmpDir, 'ffmpeg.zip');
  const extractDir = path.join(tmpDir, 'extracted');

  try {
    let downloaded = false;
    for (const url of urls) {
      try {
        if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
        console.log(`[electron-build] Downloading static Windows FFmpeg/FFprobe from ${url}...`);

        // Prefer built-in Windows curl.exe (fast, supports TLS 1.2+, redirects, retries)
        let fetched = false;
        try {
          execFileSync(
            'curl.exe',
            [
              '-fsSL',
              '--retry',
              '3',
              '--retry-delay',
              '2',
              '--connect-timeout',
              '20',
              '--max-time',
              '240',
              '-A',
              'IPFLIX-Desktop-Builder/1.0',
              '-o',
              zipPath,
              url,
            ],
            { stdio: 'inherit', timeout: 250_000, windowsHide: true }
          );
          fetched = isValidZipArchive(zipPath);
        } catch {
          fetched = false;
        }

        if (!fetched) {
          if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
          execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              "$ProgressPreference = 'SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri $env:IPFLIX_DOWNLOAD_URL -OutFile $env:IPFLIX_DOWNLOAD_OUT -MaximumRedirection 10 -UseBasicParsing -Headers @{ 'User-Agent' = 'IPFLIX-Desktop-Builder/1.0' }",
            ],
            {
              stdio: 'inherit',
              timeout: 240_000,
              windowsHide: true,
              env: {
                ...process.env,
                IPFLIX_DOWNLOAD_URL: url,
                IPFLIX_DOWNLOAD_OUT: zipPath,
              },
            }
          );
        }

        if (isValidZipArchive(zipPath)) {
          downloaded = true;
          break;
        }
      } catch (err) {
        console.warn(`[electron-build] Download attempt failed for ${url}:`, err?.message || err);
      }
    }

    if (!downloaded) {
      throw new Error(
        '[electron-build] Could not download a valid Windows FFmpeg/FFprobe ZIP archive from any mirror.'
      );
    }

    const { extractedFfmpeg, extractedFfprobe } = extractZipArchive(zipPath, extractDir);

    if (!isValidPeExecutable(extractedFfmpeg) || !isValidPeExecutable(extractedFfprobe)) {
      throw new Error(
        '[electron-build] Extracted ffmpeg.exe or ffprobe.exe failed PE header or minimum size validation.'
      );
    }

    fs.mkdirSync(WIN_BIN_CACHE_DIR, { recursive: true });
    fs.copyFileSync(extractedFfmpeg, cachedFfmpeg);
    fs.copyFileSync(extractedFfprobe, cachedFfprobe);
    fs.copyFileSync(extractedFfmpeg, destFfmpeg);
    fs.copyFileSync(extractedFfprobe, destFfprobe);

    if (
      !isValidPeExecutable(destFfmpeg) ||
      !isValidPeExecutable(destFfprobe) ||
      !verifyExecutableRuns(destFfmpeg) ||
      !verifyExecutableRuns(destFfprobe)
    ) {
      throw new Error(
        '[electron-build] Bundled ffmpeg.exe / ffprobe.exe failed `-version` execution or integrity check.'
      );
    }

    const ffmpegBytes = fs.statSync(destFfmpeg).size;
    const ffprobeBytes = fs.statSync(destFfprobe).size;
    console.log(
      `[electron-build] Bundled and verified Windows FFmpeg.exe (${ffmpegBytes} bytes) & FFprobe.exe (${ffprobeBytes} bytes).`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function build() {
  const common = {
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    logLevel: 'info',
  };

  // 1. Electron Main Process
  await esbuild.build({
    ...common,
    entryPoints: [path.join(ROOT_DIR, 'electron', 'main.ts')],
    outfile: path.join(OUT_DIR, 'main.cjs'),
    external: ['electron', 'node:sqlite'],
  });

  // 2. Electron Preload Bridge
  await esbuild.build({
    ...common,
    entryPoints: [path.join(ROOT_DIR, 'electron', 'preload.ts')],
    outfile: path.join(OUT_DIR, 'preload.cjs'),
    external: ['electron'],
  });

  // 3. Self-contained Production Express Backend + Windows FFmpeg/FFprobe binaries
  if (mode === 'all') {
    await esbuild.build({
      ...common,
      entryPoints: [path.join(ROOT_DIR, 'server.ts')],
      outfile: path.join(OUT_DIR, 'server.cjs'),
      external: ['vite'],
      define: {
        'import.meta.url': '""',
      },
    });
    ensureWindowsFfmpegBinaries();
  }
}

build().catch((err) => {
  console.error('Electron build failed:', err);
  process.exit(1);
});
