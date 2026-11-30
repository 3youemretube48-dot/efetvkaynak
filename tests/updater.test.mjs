import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('package.json, package-lock.json, appVersion.ts, installer.nsi, and release-windows.yml versions stay synchronized', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'sync-version.mjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.match(out, /Verified v\d+\.\d+\.\d+/);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package-lock.json'), 'utf8'));
  const nsi = fs.readFileSync(path.join(ROOT_DIR, 'electron', 'installer.nsi'), 'utf8');
  const releaseWorkflow = fs.readFileSync(
    path.join(ROOT_DIR, '.github', 'workflows', 'release-windows.yml'),
    'utf8'
  );

  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages?.['']?.version, pkg.version);
  assert.match(nsi, new RegExp(`!define APP_VERSION "${pkg.version.replaceAll('.', '\\.')}"`));
  assert.match(releaseWorkflow, new RegExp(`default:\\s*'v${pkg.version.replaceAll('.', '\\.')}'`));
});

test('package-lock.json includes electron-updater, aligned esbuild, and Windows x64 platform binaries', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package-lock.json'), 'utf8'));
  const lockPkgs = lock.packages || {};
  const rootEntry = lockPkgs[''] || {};

  assert.equal(pkg.dependencies['electron-updater'], rootEntry.dependencies['electron-updater']);
  assert.equal(pkg.devDependencies.esbuild, rootEntry.devDependencies.esbuild);
  assert.ok(lockPkgs['node_modules/electron-updater'], 'Missing electron-updater in package-lock.json');

  const requiredWinPackages = [
    'node_modules/@typescript/typescript-win32-x64',
    'node_modules/@esbuild/win32-x64',
    'node_modules/@tailwindcss/oxide-win32-x64-msvc',
    'node_modules/lightningcss-win32-x64-msvc',
    'node_modules/@rolldown/binding-win32-x64-msvc',
  ];

  for (const pkgPath of requiredWinPackages) {
    assert.ok(lockPkgs[pkgPath], `Missing Windows x64 optional dependency in package-lock.json: ${pkgPath}`);
    assert.ok(lockPkgs[pkgPath].resolved, `Missing resolved tarball URL for ${pkgPath}`);
  }
});

test('electron-builder.yml preserves appId, userData safety, and Public GitHub publish config', async () => {
  const yml = fs.readFileSync(path.join(ROOT_DIR, 'electron-builder.yml'), 'utf8');
  const appVer = await import('../src/config/appVersion.ts');
  assert.match(yml, /^appId:\s*com\.ipflix\.desktop/m);
  assert.match(yml, /^productName:\s*IPFLIX/m);
  assert.match(yml, /deleteAppDataOnUninstall:\s*false/);
  assert.match(yml, /provider:\s*github/);
  assert.match(yml, /owner:\s*3youemretube48-dot/);
  assert.match(yml, /repo:\s*efetvkaynak(?:\s|$)/);
  assert.match(yml, /target:\s*nsis/);
  assert.match(yml, /createDesktopShortcut:\s*always/);
  assert.match(yml, /createStartMenuShortcut:\s*true/);
  assert.match(yml, /include:\s*electron\/nsis-hooks\.nsh/);
  assert.equal(appVer.GITHUB_OWNER, '3youemretube48-dot');
  assert.equal(appVer.GITHUB_REPO, 'efetvkaynak');
  assert.equal(
    appVer.GITHUB_RELEASES_API,
    'https://api.github.com/repos/3youemretube48-dot/efetvkaynak/releases?per_page=100'
  );
  assert.equal(
    appVer.GITHUB_RELEASES_PAGE,
    'https://github.com/3youemretube48-dot/efetvkaynak/releases'
  );

  const releaseWorkflow = fs.readFileSync(
    path.join(ROOT_DIR, '.github', 'workflows', 'release-windows.yml'),
    'utf8'
  );
  assert.match(releaseWorkflow, /https:\/\/api\.github\.com\/repos\/3youemretube48-dot\/efetvkaynak/);
  assert.match(releaseWorkflow, /repository:\s*3youemretube48-dot\/efetvkaynak/);
  assert.match(releaseWorkflow, /target_commitish:\s*\$\{\{\s*steps\.release_repo\.outputs\.default_branch\s*\}\}/);
  assert.match(releaseWorkflow, /repos\/3youemretube48-dot\/efetvkaynak\/contents\/README\.md/);
  assert.match(releaseWorkflow, /secrets\.EFETV_GITHUB_TOKEN/);
  assert.match(releaseWorkflow, /release\/IPFlix-Windows-Setup\.exe/);
  assert.match(releaseWorkflow, /release\/latest\.yml/);
  assert.match(releaseWorkflow, /release\/SHA256SUMS\.txt/);
});

test('electron/installer.nsi and electron/nsis-hooks.nsh preserve shortcuts on update and %APPDATA% user data', () => {
  const nsi = fs.readFileSync(path.join(ROOT_DIR, 'electron', 'installer.nsi'), 'utf8');
  assert.match(nsi, /InstallDir\s+"\$LOCALAPPDATA\\Programs\\\$\{APP_NAME\}"/);
  assert.doesNotMatch(nsi, /RMDir\s+\/r\s+"\$APPDATA/i);
  assert.doesNotMatch(nsi, /RMDir\s+\/r\s+"\$LOCALAPPDATA\\IPFLIX"/i);

  const hooksNsh = fs.readFileSync(path.join(ROOT_DIR, 'electron', 'nsis-hooks.nsh'), 'utf8');
  assert.match(hooksNsh, /!macro\s+customInstall/);
  assert.match(hooksNsh, /\$newDesktopLink/);
  assert.match(hooksNsh, /\$newStartMenuLink/);
  assert.match(hooksNsh, /\$\{isNoDesktopShortcut\}/);
  assert.match(hooksNsh, /WinShell::SetLnkAUMI/);
  assert.match(hooksNsh, /Shell32::SHChangeNotify/);
  assert.doesNotMatch(hooksNsh, /RMDir/i);
  assert.doesNotMatch(hooksNsh, /\$APPDATA/i);
});

test('electron/updater.ts configures electron-updater safely with error guard and silent quitAndInstall', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'electron', 'updater.ts'), 'utf8');
  assert.match(src, /autoUpdater\.autoDownload\s*=\s*false/);
  assert.match(src, /autoUpdater\.autoInstallOnAppQuit\s*=\s*false/);
  assert.match(src, /autoUpdater\.allowDowngrade\s*=\s*false/);
  assert.match(src, /autoUpdater\.on\('error'/);
  assert.match(src, /autoUpdater\.quitAndInstall\(true,\s*true\)/);
  assert.match(src, /storageManager\.flush\(\)/);
  assert.match(src, /provider:\s*'generic'/);
  assert.doesNotMatch(src, /provider:\s*'github'/);
});

test('releaseParser compares SemVer, validates GitHub hosts, and verifies SHA-256 assets', async () => {
  const mod = await import('../src/services/releaseParser.ts');
  const appVer = await import('../src/config/appVersion.ts');

  assert.equal(appVer.normalizeSemver('v1.0.7'), '1.0.7');
  assert.equal(appVer.normalizeSemver('v1.0.7-android'), '1.0.7-android');
  assert.equal(appVer.normalizeSemver('android-v1.0.7'), '0.0.0');
  assert.equal(appVer.compareSemver('1.0.7', 'v1.0.7-android'), 1);
  assert.equal(appVer.compareSemver('1.0.7', '1.0.7-beta.1'), 1);
  assert.equal(appVer.compareSemver('1.0.1', '1.0.0'), 1);
  assert.equal(appVer.compareSemver('v1.2.0', '1.1.9'), 1);
  assert.equal(appVer.compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(appVer.compareSemver('0.9.9', '1.0.0'), -1);

  assert.equal(
    mod.isAllowedGitHubUrl('https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.1/IPFlix-Windows-Setup.exe'),
    true
  );
  assert.equal(
    mod.isAllowedGitHubUrl('https://objects.githubusercontent.com/github-production-release-asset/foo.exe'),
    true
  );
  assert.equal(mod.isAllowedGitHubUrl('http://github.com/3youemretube48-dot/efetvkaynak/foo.exe'), false);
  assert.equal(mod.isAllowedGitHubUrl('https://evil.example.com/IPFlix-Windows-Setup.exe'), false);

  const validHash = 'a'.repeat(64);
  const checksumText = `${validHash}  IPFlix-Windows-Setup.exe\n${'b'.repeat(64)}  IPFlix-Android-Phone.apk\n`;
  assert.equal(mod.parseChecksumTextForAsset(checksumText, 'IPFlix-Windows-Setup.exe'), validHash);

  const checkRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'windows_electron',
    currentVersion: '1.0.0',
    currentVersionCode: 10000,
    checksumTextOverride: checksumText,
    releases: [
      {
        tag_name: 'v1.0.1',
        name: 'IPFLIX v1.0.1',
        body: 'Bug fixes and auto-updater',
        draft: false,
        prerelease: false,
        published_at: '2026-11-21T12:00:00Z',
        html_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.1',
        assets: [
          {
            name: 'IPFlix-Windows-Setup.exe',
            browser_download_url:
              'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.1/IPFlix-Windows-Setup.exe',
            size: 95_000_000,
          },
        ],
      },
    ],
  });

  assert.equal(checkRes.status, 'update_available');
  assert.equal(checkRes.updateAvailable, true);
  assert.equal(checkRes.latest?.version, '1.0.1');
  assert.equal(checkRes.latest?.sha256, validHash);
  assert.equal(checkRes.latest?.sha256Source, 'asset');
});

test('releaseParser strictly separates Mobile-only and Windows releases across shared GitHub repository', async () => {
  const mod = await import('../src/services/releaseParser.ts');
  const win105Hash = '1'.repeat(64);
  const phone106Hash = '2'.repeat(64);
  const tv105Hash = '3'.repeat(64);

  const androidOnly106 = {
    tag_name: 'v1.0.6',
    name: 'IPFLIX v1.0.6',
    body: 'Android mobile update',
    draft: false,
    prerelease: false,
    published_at: '2026-11-24T16:32:08Z',
    html_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.6',
    assets: [
      {
        name: 'IPFlix-Android-Phone.apk',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/IPFlix-Android-Phone.apk',
        size: 8_317_280,
      },
      {
        name: 'IPFlix-Android-TV.apk',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/IPFlix-Android-TV.apk',
        size: 8_317_390,
      },
    ],
  };

  const windowsAndAndroid105 = {
    tag_name: 'v1.0.5',
    name: 'IPFLIX v1.0.5',
    body: 'Windows & Android v1.0.5',
    draft: false,
    prerelease: false,
    published_at: '2026-11-25T11:45:01Z',
    html_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.5',
    assets: [
      {
        name: 'IPFlix-Windows-Setup.exe',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/IPFlix-Windows-Setup.exe',
        size: 186_671_891,
      },
      {
        name: 'IPFlix-Android-Phone.apk',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/IPFlix-Android-Phone.apk',
        size: 8_314_083,
      },
    ],
  };

  const mixedReleases = [androidOnly106, windowsAndAndroid105];

  // Windows 1.0.4 MUST find Windows v1.0.5 (never get blocked by Android-only v1.0.6!)
  const winFrom104 = mod.buildUpdateCheckResultFromRelease({
    channel: 'windows_electron',
    currentVersion: '1.0.4',
    currentVersionCode: 10004,
    checksumTextOverride: `${win105Hash}  IPFlix-Windows-Setup.exe\n`,
    releases: mixedReleases,
  });
  assert.equal(winFrom104.status, 'update_available');
  assert.equal(winFrom104.updateAvailable, true);
  assert.equal(winFrom104.latest?.version, '1.0.5');
  assert.equal(winFrom104.latest?.tagName, 'v1.0.5');
  assert.equal(winFrom104.latest?.assetName, 'IPFlix-Windows-Setup.exe');
  assert.equal(winFrom104.latest?.sha256, win105Hash);

  // Windows 1.0.5 MUST report up_to_date (never report asset_missing for Android v1.0.6!)
  const winFrom105 = mod.buildUpdateCheckResultFromRelease({
    channel: 'windows_electron',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: `${win105Hash}  IPFlix-Windows-Setup.exe\n`,
    releases: mixedReleases,
  });
  assert.equal(winFrom105.status, 'up_to_date');
  assert.equal(winFrom105.updateAvailable, false);
  assert.equal(winFrom105.latest?.version, '1.0.5');

  // If ONLY Android releases exist, Windows MUST NOT fall back to Android v1.0.6
  const winNoExeRelease = mod.buildUpdateCheckResultFromRelease({
    channel: 'windows_electron',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    releases: [androidOnly106],
  });
  assert.equal(winNoExeRelease.status, 'no_releases');
  assert.equal(winNoExeRelease.updateAvailable, false);
  assert.equal(winNoExeRelease.latest, undefined);

  // Android Phone 1.0.5 still finds Android v1.0.6 cleanly (and ignores Windows-only v1.0.7 if added on top)
  const windowsOnly107 = {
    tag_name: 'v1.0.7',
    name: 'IPFLIX v1.0.7',
    draft: false,
    prerelease: false,
    assets: [
      {
        name: 'IPFlix-Windows-Setup.exe',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.7/IPFlix-Windows-Setup.exe',
        size: 187_000_000,
      },
    ],
  };

  const phoneFrom105 = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_apk',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: `${phone106Hash}  IPFlix-Android-Phone.apk\n${tv105Hash}  IPFlix-Android-TV.apk\n`,
    manifestOverride: {
      version: '1.0.6',
      versionCode: 10006,
      channelVersions: { android_apk: '1.0.6', android_tv_apk: '1.0.5' },
      channelVersionCodes: { android_apk: 10006, android_tv_apk: 10005 },
    },
    releases: [windowsOnly107, ...mixedReleases],
  });
  assert.equal(phoneFrom105.status, 'update_available');
  assert.equal(phoneFrom105.latest?.version, '1.0.6');
  assert.equal(phoneFrom105.latest?.assetName, 'IPFlix-Android-Phone.apk');
  assert.equal(phoneFrom105.latest?.sha256, phone106Hash);

  // Android TV 1.0.5 honors channelVersions.android_tv_apk and stays up_to_date without looping
  const tvFrom105 = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_tv_apk',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: `${phone106Hash}  IPFlix-Android-Phone.apk\n${tv105Hash}  IPFlix-Android-TV.apk\n`,
    manifestOverride: {
      version: '1.0.6',
      versionCode: 10006,
      channelVersions: { android_apk: '1.0.6', android_tv_apk: '1.0.5' },
      channelVersionCodes: { android_apk: 10006, android_tv_apk: 10005 },
    },
    releases: [windowsOnly107, ...mixedReleases],
  });
  assert.equal(tvFrom105.status, 'up_to_date');
  assert.equal(tvFrom105.updateAvailable, false);

  // Windows 1.0.7 completely ignores Android-only v1.0.7-android release and stays up_to_date on Windows v1.0.7
  const androidPhone107Only = {
    tag_name: 'v1.0.7-android',
    name: 'IPFLIX Android v1.0.7',
    body: '<!-- ipflix-meta: {"version":"1.0.7","versionCode":10007,"channelVersions":{"android_apk":"1.0.7"},"channelVersionCodes":{"android_apk":10007}} -->',
    draft: false,
    prerelease: false,
    assets: [
      {
        name: 'IPFlix-Android-Phone.apk',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.7-android/IPFlix-Android-Phone.apk',
        size: 9_100_000,
      },
    ],
  };
  const win107Check = mod.buildUpdateCheckResultFromRelease({
    channel: 'windows_electron',
    currentVersion: '1.0.7',
    currentVersionCode: 10007,
    releases: [androidPhone107Only, windowsOnly107, ...mixedReleases],
  });
  assert.equal(win107Check.status, 'up_to_date');
  assert.equal(win107Check.updateAvailable, false);
  assert.equal(win107Check.latest?.tagName, 'v1.0.7');
  assert.equal(win107Check.latest?.assetName, 'IPFlix-Windows-Setup.exe');
});

test('Windows release checksum merger preserves Mobile hashes and ElectronUpdaterService falls back to verified HTTPS download', async () => {
  const crypto = await import('node:crypto');
  const http = await import('node:http');
  const os = await import('node:os');
  const esbuild = await import('esbuild');
  const genMod = await import('../scripts/generate-release-checksums.mjs');
  const pubMod = await import('../scripts/publish-android-release.mjs');

  // 1. Verify Windows checksum/manifest merger preserves Mobile APK entries
  const winHash = 'a'.repeat(64);
  const phoneHash = 'b'.repeat(64);
  const tvHash = 'c'.repeat(64);
  const mergedSums = pubMod.mergeSha256Sums(
    `${phoneHash}  IPFlix-Android-Phone.apk\n${tvHash}  IPFlix-Android-TV.apk\n`,
    { 'IPFlix-Windows-Setup.exe': winHash }
  );
  assert.match(mergedSums, new RegExp(`${phoneHash}  IPFlix-Android-Phone\\.apk`));
  assert.match(mergedSums, new RegExp(`${tvHash}  IPFlix-Android-TV\\.apk`));
  assert.match(mergedSums, new RegExp(`${winHash}  IPFlix-Windows-Setup\\.exe`));

  const mergedManifest = genMod.mergeWindowsReleaseManifest({
    existingManifest: {
      version: '1.0.6',
      versionCode: 10006,
      androidApkSha256: phoneHash,
      androidTvApkSha256: tvHash,
      channelVersions: { android_apk: '1.0.6', android_tv_apk: '1.0.5' },
      channelVersionCodes: { android_apk: 10006, android_tv_apk: 10005 },
      checksums: {
        'IPFlix-Android-Phone.apk': phoneHash,
        'IPFlix-Android-TV.apk': tvHash,
      },
    },
    version: '1.0.5',
    versionCode: 10005,
    localChecksums: { 'IPFlix-Windows-Setup.exe': winHash },
    mergedChecksums: Object.fromEntries(pubMod.parseSha256SumsMap(mergedSums).entries()),
  });
  assert.equal(mergedManifest.windowsSha256, winHash);
  assert.equal(mergedManifest.androidApkSha256, phoneHash);
  assert.equal(mergedManifest.androidTvApkSha256, tvHash);
  assert.equal(mergedManifest.channelVersions.windows_electron, '1.0.5');
  assert.equal(mergedManifest.channelVersions.android_apk, '1.0.6');

  // 2. Verify LocalApiServer.kt uses channel-aware release lookup
  const localApi = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'proxy', 'LocalApiServer.kt'),
    'utf8'
  );
  assert.match(localApi, /private fun pickReleaseForChannel\(/);
  assert.match(localApi, /manifest\?\.optJSONObject\("channelVersions"\)/);

  // 3. Verify server.ts uses channel-aware release lookup & per-channel cache
  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
  assert.match(serverSrc, /selectReleaseForChannel/);
  assert.match(serverSrc, /fetchChannelReleaseMetadata/);

  // 4. End-to-end runtime test of ElectronUpdaterService with mocked autoUpdater failing on Android v1.0.6 /latest.yml
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipflix-win-updater-e2e-'));
  const fakeInstallerBytes = Buffer.from('MZ-IPFLIX-WINDOWS-SETUP-TEST-BINARY-PAYLOAD-1234567890');
  const expectedExeHash = crypto.createHash('sha256').update(fakeInstallerBytes).digest('hex');

  let forceApiRateLimit = false;
  let lastFeedConfig = null;

  const srv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/repos/3youemretube48-dot/efetvkaynak/releases') {
      assert.equal(reqUrl.searchParams.get('per_page'), '100');
      if (forceApiRateLimit) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            tag_name: 'v1.0.6',
            name: 'IPFLIX v1.0.6',
            draft: false,
            prerelease: false,
            assets: [
              {
                name: 'IPFlix-Android-Phone.apk',
                browser_download_url:
                  'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/IPFlix-Android-Phone.apk',
                size: 8_317_280,
              },
              {
                name: 'ipflix-release.json',
                browser_download_url:
                  'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/ipflix-release.json',
              },
            ],
          },
          {
            tag_name: 'v1.0.5',
            name: 'IPFLIX v1.0.5',
            draft: false,
            prerelease: false,
            assets: [
              {
                name: 'IPFlix-Windows-Setup.exe',
                browser_download_url:
                  'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/IPFlix-Windows-Setup.exe',
                size: fakeInstallerBytes.length,
              },
              {
                name: 'IPFlix-Windows-Setup.exe.sha256',
                browser_download_url:
                  'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/IPFlix-Windows-Setup.exe.sha256',
              },
              {
                name: 'latest.yml',
                browser_download_url:
                  'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/latest.yml',
              },
            ],
          },
        ])
      );
      return;
    }

    if (reqUrl.pathname === '/3youemretube48-dot/efetvkaynak/releases.atom') {
      res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><feed>
        <entry><link href="https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.6"/></entry>
        <entry><link href="https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.5"/></entry>
      </feed>`);
      return;
    }

    if (reqUrl.pathname === '/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/latest.yml') {
      res.writeHead(200, { 'Content-Type': 'text/yaml' });
      res.end('version: 1.0.5\npath: IPFlix-Windows-Setup.exe\n');
      return;
    }

    if (reqUrl.pathname === '/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/ipflix-release.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '1.0.6', versionCode: 10006, checksums: {} }));
      return;
    }

    if (
      reqUrl.pathname ===
      '/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/IPFlix-Windows-Setup.exe.sha256'
    ) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${expectedExeHash}  IPFlix-Windows-Setup.exe\n`);
      return;
    }

    if (
      reqUrl.pathname ===
      '/3youemretube48-dot/efetvkaynak/releases/download/v1.0.5/IPFlix-Windows-Setup.exe'
    ) {
      res.writeHead(302, {
        Location: 'https://release-assets.githubusercontent.com/github-production-release-asset/IPFlix-Windows-Setup.exe',
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/github-production-release-asset/IPFlix-Windows-Setup.exe') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(fakeInstallerBytes.length),
      });
      res.end(fakeInstallerBytes);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.address();
    const localPort = typeof addr === 'object' && addr ? addr.port : 0;
    const bundlePath = path.join(tmpDir, 'updater-bundle.mjs');

    await esbuild.build({
      entryPoints: [path.join(ROOT_DIR, 'electron', 'updater.ts')],
      outfile: bundlePath,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['node:child_process', 'node:crypto', 'node:fs', 'node:http', 'node:path'],
      plugins: [
        {
          name: 'mock-electron-and-https',
          setup(build) {
            build.onResolve({ filter: /^(electron|electron-updater|node:https)$/ }, (args) => ({
              path: args.path,
              namespace: 'mock-electron-ns',
            }));
            build.onLoad({ filter: /.*/, namespace: 'mock-electron-ns' }, (args) => {
              if (args.path === 'electron') {
                return {
                  contents: `export const app = { isPackaged: true, getVersion: () => '1.0.4', getPath: () => ${JSON.stringify(tmpDir)} };`,
                  loader: 'js',
                };
              }
              if (args.path === 'node:https') {
                return {
                  contents: `
                    import http from 'node:http';
                    export function get(opts, cb) {
                      const nextOpts = { ...opts, protocol: 'http:', hostname: '127.0.0.1', port: ${localPort} };
                      delete nextOpts.rejectUnauthorized;
                      return http.get(nextOpts, cb);
                    }
                    export default { get };
                  `,
                  loader: 'js',
                };
              }
              return {
                contents: `
                  let feedCfg = null;
                  export const autoUpdater = {
                    autoDownload: false,
                    autoInstallOnAppQuit: false,
                    allowDowngrade: false,
                    allowPrerelease: false,
                    disableDifferentialDownload: false,
                    disableWebInstaller: true,
                    on() {},
                    removeListener() {},
                    setFeedURL(cfg) {
                      feedCfg = cfg;
                      globalThis.__ipflixTestLastFeed = cfg;
                    },
                    async checkForUpdates() {
                      if (!feedCfg || feedCfg.provider !== 'generic' || !String(feedCfg.url || '').endsWith('/v1.0.5')) {
                        throw new Error('Cannot find latest.yml in the latest release artifacts (v1.0.6)');
                      }
                      return {
                        updateInfo: {
                          version: '1.0.5',
                          path: 'IPFlix-Windows-Setup.exe',
                          files: [{ url: 'IPFlix-Windows-Setup.exe', size: ${fakeInstallerBytes.length} }],
                        },
                      };
                    },
                    async downloadUpdate() {
                      throw new Error('Simulated differential failure to verify HTTPS fallback');
                    },
                    quitAndInstall() {},
                  };
                `,
                loader: 'js',
              };
            });
          },
        },
      ],
    });

    const { ElectronUpdaterService } = await import(`file://${bundlePath}`);
    const mockStorage = {
      getSqliteStore() {
        return { isAvailable: () => false };
      },
      async flush() {},
    };

    const updater = new ElectronUpdaterService({
      storageManager: mockStorage,
      currentVersion: '1.0.4',
      updatesTempDir: path.join(tmpDir, 'updates'),
      releasesApiUrl: 'https://api.github.com/repos/3youemretube48-dot/efetvkaynak/releases?per_page=100',
      useElectronUpdater: true,
    });

    const checkRes = await updater.checkForUpdates(true);
    assert.equal(checkRes.status, 'update_available');
    assert.equal(checkRes.updateAvailable, true);
    assert.equal(checkRes.latest?.version, '1.0.5');
    assert.equal(checkRes.latest?.sha256, expectedExeHash);

    // Rate-limited REST API (403) MUST use releases.atom + Windows generic feed (v1.0.5), never /releases/latest (v1.0.6)
    forceApiRateLimit = true;
    const atomFallbackRes = await updater.checkForUpdates(true);
    lastFeedConfig = globalThis.__ipflixTestLastFeed;
    assert.equal(lastFeedConfig?.provider, 'generic');
    assert.match(String(lastFeedConfig?.url || ''), /\/releases\/download\/v1\.0\.5$/);
    assert.equal(atomFallbackRes.status, 'update_available');
    assert.equal(atomFallbackRes.latest?.version, '1.0.5');
    assert.equal(atomFallbackRes.latest?.assetName, 'IPFlix-Windows-Setup.exe');
    assert.equal(atomFallbackRes.latest?.sha256, expectedExeHash);
    forceApiRateLimit = false;

    // Even when autoUpdater downloadUpdate fails AND expectedSha256 is initially blank,
    // updater fetches companion .sha256, follows 302 redirect, verifies SHA-256, and succeeds cleanly.
    const dlRes = await updater.downloadAndVerifyInstaller({
      downloadUrl: checkRes.latest.downloadUrl,
      expectedSha256: '',
      assetName: checkRes.latest.assetName,
    });
    assert.equal(dlRes.ok, true, dlRes.error);
    assert.equal(dlRes.sha256, expectedExeHash);
    assert.ok(dlRes.filePath && fs.existsSync(dlRes.filePath));
    assert.deepEqual(fs.readFileSync(dlRes.filePath), fakeInstallerBytes);

    // Tampered expectedSha256 MUST fail verification and never leave invalid file verified
    const tamperedRes = await updater.downloadAndVerifyInstaller({
      downloadUrl: checkRes.latest.downloadUrl,
      expectedSha256: 'f'.repeat(64),
      assetName: checkRes.latest.assetName,
    });
    assert.equal(tamperedRes.ok, false);
    assert.match(tamperedRes.error || '', /SHA-256/);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
