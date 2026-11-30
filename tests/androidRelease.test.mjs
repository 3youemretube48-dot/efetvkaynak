import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('android/app/build.gradle.kts stays synced with package.json & appVersion.ts and defines Phone + TV flavors safely', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'sync-version.mjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.match(out, /android\/app\/build\.gradle\.kts/);

  const rootGradle = fs.readFileSync(path.join(ROOT_DIR, 'android', 'build.gradle.kts'), 'utf8');
  assert.match(rootGradle, /id\("com\.android\.application"\)\s+version\s+"8\.10\.0"/);
  assert.match(rootGradle, /id\("org\.jetbrains\.kotlin\.android"\)\s+version\s+"2\.2\.21"/);

  const gradle = fs.readFileSync(path.join(ROOT_DIR, 'android', 'app', 'build.gradle.kts'), 'utf8');
  assert.match(gradle, /JvmTarget\.JVM_17/);
  assert.doesNotMatch(gradle, /kotlinOptions\s*\{/);
  assert.match(gradle, /compileSdk\s*=\s*36/);
  assert.match(gradle, /applicationId\s*=\s*"com\.ipflix\.app"/);
  assert.match(gradle, /targetSdk\s*=\s*34/);
  assert.match(gradle, /versionCode\s*=\s*10005/);
  assert.match(gradle, /versionName\s*=\s*"1\.0\.5"/);

  // Android Phone and Android TV both use 1.0.9 (10009) and inherit targetSdk 34
  const phoneFlavorMatch = gradle.match(/create\("phone"\)[\s\S]*?buildConfigField\("boolean",\s*"ALLOW_EXTERNAL_APK_INSTALL",\s*"true"\)\s*\}/);
  assert.ok(phoneFlavorMatch, 'Phone flavor block must exist');
  assert.match(phoneFlavorMatch[0], /versionCode\s*=\s*10009/);
  assert.match(phoneFlavorMatch[0], /versionName\s*=\s*"1\.0\.9"/);
  assert.doesNotMatch(phoneFlavorMatch[0], /targetSdk\s*=/);
  assert.match(gradle, /create\("phone"\)[\s\S]*?DISTRIBUTION_CHANNEL",\s*"\\"android_apk\\""/);

  const tvFlavorMatch = gradle.match(/create\("tv"\)[\s\S]*?buildConfigField\("boolean",\s*"ALLOW_EXTERNAL_APK_INSTALL",\s*"true"\)\s*\}/);
  assert.ok(tvFlavorMatch, 'TV flavor block must exist');
  assert.match(tvFlavorMatch[0], /versionCode\s*=\s*10009/);
  assert.match(tvFlavorMatch[0], /versionName\s*=\s*"1\.0\.9"/);
  assert.doesNotMatch(tvFlavorMatch[0], /targetSdk\s*=/);
  assert.match(gradle, /create\("tv"\)[\s\S]*?applicationIdSuffix\s*=\s*"\.tv"[\s\S]*?DISTRIBUTION_CHANNEL",\s*"\\"android_tv_apk\\""/);
  assert.match(gradle, /create\("playPhone"\)[\s\S]*?targetSdk\s*=\s*36[\s\S]*?ALLOW_EXTERNAL_APK_INSTALL",\s*"false"/);
  assert.match(gradle, /create\("playTv"\)[\s\S]*?ALLOW_EXTERNAL_APK_INSTALL",\s*"false"/);

  // Signing must come strictly from env/properties with fail-fast when required
  assert.match(gradle, /IPFLIX_KEYSTORE_PATH/);
  assert.match(gradle, /IPFLIX_KEYSTORE_PASSWORD/);
  assert.match(gradle, /IPFLIX_KEY_ALIAS/);
  assert.match(gradle, /IPFLIX_KEY_PASSWORD/);
  assert.match(gradle, /if\s*\(requireSigning\s*&&\s*!hasReleaseSigning\)/);
  assert.match(gradle, /enableV1Signing\s*=\s*true/);
  assert.match(gradle, /enableV2Signing\s*=\s*true/);
  assert.match(gradle, /enableV3Signing\s*=\s*true/);
});

test('Android manifests and TV Leanback resources are configured for Phone and Android TV', () => {
  const mainManifest = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    'utf8'
  );
  const phoneManifest = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'phone', 'AndroidManifest.xml'),
    'utf8'
  );
  const tvManifest = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'tv', 'AndroidManifest.xml'),
    'utf8'
  );

  assert.match(mainManifest, /android\.software\.leanback"\s+android:required="false"/);
  assert.match(mainManifest, /android\.hardware\.touchscreen"\s+android:required="false"/);
  assert.match(mainManifest, /android:launchMode="singleTop"/);
  assert.match(mainManifest, /android:networkSecurityConfig="@xml\/network_security_config"/);

  assert.match(phoneManifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.match(phoneManifest, /android:banner="@drawable\/tv_banner"/);
  assert.match(phoneManifest, /android\.intent\.category\.LEANBACK_LAUNCHER/);
  assert.doesNotMatch(phoneManifest, /screenOrientation/);
  assert.match(tvManifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.match(tvManifest, /android:banner="@drawable\/tv_banner"/);
  assert.match(tvManifest, /android:screenOrientation="landscape"/);
  assert.match(tvManifest, /android\.intent\.category\.LEANBACK_LAUNCHER/);

  assert.ok(
    fs.existsSync(path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'res', 'drawable', 'tv_banner.xml')),
    'TV Leanback banner drawable must exist'
  );
});

test('Android LocalApiServer, MainActivity, and IPFlixNativeBridge use 3youemretube48-dot/efetvkaynak, isolate Phone vs TV APKs, and handle install confirmation', () => {
  const localApi = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'proxy', 'LocalApiServer.kt'),
    'utf8'
  );
  assert.match(localApi, /https:\/\/api\.github\.com\/repos\/3youemretube48-dot\/efetvkaynak\/releases\?per_page=100/);
  assert.match(localApi, /https:\/\/github\.com\/3youemretube48-dot\/efetvkaynak\/releases/);
  assert.doesNotMatch(localApi, /ipflixx\/ipflix-ai-studio/);
  assert.doesNotMatch(localApi, /bestRelease\s*\?:\s*pool\.firstOrNull\(\)/);

  // Strict channel isolation: android_tv_apk never falls back to phone APK and vice-versa
  assert.match(localApi, /"android_tv_apk"\s*->/);
  assert.match(localApi, /!n\.contains\("phone",\s*ignoreCase\s*=\s*true\)/);
  assert.match(localApi, /"android_apk"\s*->/);
  assert.match(localApi, /!n\.contains\("tv",\s*ignoreCase\s*=\s*true\)/);
  assert.doesNotMatch(
    localApi,
    /list\.firstOrNull\s*\{\s*it\.optString\("name"\)\.endsWith\("\.apk",\s*ignoreCase\s*=\s*true\)\s*\}/
  );

  const mainActivity = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'MainActivity.kt'),
    'utf8'
  );
  assert.match(mainActivity, /override fun onNewIntent\(intent:\s*Intent\)/);
  assert.match(mainActivity, /com\.ipflix\.app\.INSTALL_COMMIT/);
  assert.match(mainActivity, /PackageInstaller\.STATUS_PENDING_USER_ACTION/);
  assert.match(mainActivity, /startActivity\(confirmIntent\)/);

  assert.match(mainActivity, /ViewCompat\.setOnApplyWindowInsetsListener/);
  assert.match(mainActivity, /setPlayerImmersiveMode/);
  assert.match(mainActivity, /setPreferredScreenOrientation/);
  assert.match(mainActivity, /BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE/);
  assert.match(mainActivity, /LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES/);

  const bridge = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'updates', 'IPFlixNativeBridge.kt'),
    'utf8'
  );
  assert.match(bridge, /canRequestPackageInstalls\(\)/);
  assert.match(bridge, /REQUEST_INSTALL_PACKAGES/);
  assert.match(bridge, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(bridge, /isAllowedGitHubHost/);
  assert.match(bridge, /session\.commit\(pending\.intentSender\)/);
  assert.match(bridge, /fun setImmersiveFullscreen\(/);
  assert.match(bridge, /fun setScreenOrientation\(/);
});

test('releaseParser strictly isolates Phone APK, TV APK, and Windows EXE on shared 3youemretube48-dot/efetvkaynak release', async () => {
  const mod = await import('../src/services/releaseParser.ts');
  const phoneHash = '1'.repeat(64);
  const tvHash = '2'.repeat(64);
  const winHash = '3'.repeat(64);
  const checksumText = [
    `${phoneHash}  IPFlix-Android-Phone.apk`,
    `${tvHash}  IPFlix-Android-TV.apk`,
    `${winHash}  IPFlix-Windows-Setup.exe`,
  ].join('\n');

  const sharedRelease = {
    tag_name: 'v1.0.6',
    name: 'IPFLIX v1.0.6',
    body: 'Multi-platform update',
    draft: false,
    prerelease: false,
    published_at: '2026-11-24T12:00:00Z',
    html_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.6',
    assets: [
      {
        name: 'IPFlix-Windows-Setup.exe',
        browser_download_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/IPFlix-Windows-Setup.exe',
        size: 95_000_000,
      },
      {
        name: 'IPFlix-Android-Phone.apk',
        browser_download_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/IPFlix-Android-Phone.apk',
        size: 25_000_000,
      },
      {
        name: 'IPFlix-Android-TV.apk',
        browser_download_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.6/IPFlix-Android-TV.apk',
        size: 26_000_000,
      },
    ],
  };

  const phoneRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_apk',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: checksumText,
    releases: [sharedRelease],
  });
  assert.equal(phoneRes.status, 'update_available');
  assert.equal(phoneRes.latest?.assetName, 'IPFlix-Android-Phone.apk');
  assert.equal(phoneRes.latest?.sha256, phoneHash);

  const tvRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_tv_apk',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: checksumText,
    releases: [sharedRelease],
  });
  assert.equal(tvRes.status, 'update_available');
  assert.equal(tvRes.latest?.assetName, 'IPFlix-Android-TV.apk');
  assert.equal(tvRes.latest?.sha256, tvHash);

  const winRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'windows_electron',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: checksumText,
    releases: [sharedRelease],
  });
  assert.equal(winRes.status, 'update_available');
  assert.equal(winRes.latest?.assetName, 'IPFlix-Windows-Setup.exe');
  assert.equal(winRes.latest?.sha256, winHash);

  // Strict cross-channel isolation when one platform APK is missing (never fall back to another platform's release)
  const tvMissingRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_tv_apk',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: checksumText,
    releases: [{ ...sharedRelease, assets: [sharedRelease.assets[0], sharedRelease.assets[1]] }],
  });
  assert.equal(tvMissingRes.status, 'no_releases');
  assert.equal(tvMissingRes.updateAvailable, false);
  assert.equal(tvMissingRes.latest?.assetName ?? null, null);

  const phoneMissingRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_apk',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    checksumTextOverride: checksumText,
    releases: [{ ...sharedRelease, assets: [sharedRelease.assets[0], sharedRelease.assets[2]] }],
  });
  assert.equal(phoneMissingRes.status, 'no_releases');
  assert.equal(phoneMissingRes.updateAvailable, false);
  assert.equal(phoneMissingRes.latest?.assetName ?? null, null);
});

test('Android release workflow & publish-android-release.mjs target 3youemretube48-dot/efetvkaynak safely without altering Windows assets', async () => {
  const workflow = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.doesNotMatch(workflow, /build-windows:/);
  assert.doesNotMatch(workflow, /secrets\.GITHUB_TOKEN/);
  assert.match(workflow, /secrets\.EFETV_GITHUB_TOKEN/);
  assert.match(workflow, /3youemretube48-dot\/efetvkaynak/);
  assert.match(workflow, /default:\s*'v1\.0\.9-android'/);
  assert.match(workflow, /default:\s*'all'/);
  assert.doesNotMatch(workflow, /workflow_call:/);
  assert.match(workflow, /RELEASE_PLATFORM:\s*android/);
  assert.match(workflow, /readPlatformVersions\(\)\.androidPhone\.version/);
  assert.match(workflow, /readPlatformVersions\(\)\.androidTv\.version/);
  assert.match(workflow, /versionCode='\$PHONE_VERSION_CODE'/);
  assert.match(workflow, /versionCode='\$TV_VERSION_CODE'/);
  assert.match(workflow, /release\/IPFlix-Android\.apk/);
  assert.match(workflow, /release\/IPFlix-Android\*\.apk/);
  assert.match(workflow, /secrets\.ANDROID_KEYSTORE_BASE64/);
  assert.match(workflow, /secrets\.ANDROID_KEYSTORE_PASSWORD/);
  assert.match(workflow, /secrets\.ANDROID_KEY_ALIAS/);
  assert.match(workflow, /secrets\.ANDROID_KEY_PASSWORD/);
  assert.match(workflow, /npm run version:sync -- --check/);
  assert.match(workflow, /ANDROID_RELEASE_TARGET:\s*\$\{\{\s*steps\.meta\.outputs\.target\s*\}\}/);
  assert.match(workflow, /Android TV release tag '\$TAG' must use target='tv'/);
  assert.match(workflow, /Invalid or unsupported Android push tag/);
  assert.match(workflow, /build-android\.mjs --release-only/);
  assert.match(workflow, /--phone-only/);
  assert.match(workflow, /java-version:\s*'17'/);
  assert.match(workflow, /gradle-version:\s*'8\.11\.1'/);
  assert.match(workflow, /platforms;android-36/);
  assert.match(workflow, /apksigner"\s+verify/);
  assert.match(workflow, /aapt2"\s+dump badging/);
  assert.match(workflow, /targetSdkVersion:'34'/);
  assert.match(workflow, /LEANBACK_LAUNCHER/);
  assert.match(workflow, /node scripts\/publish-android-release\.mjs/);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, '.github', 'workflows', 'release-all.yml')), false);

  const pub = await import('../scripts/publish-android-release.mjs');
  assert.throws(() => pub.assertSafeAssetMutation('IPFlix-Windows-Setup.exe'));
  assert.throws(() => pub.assertSafeAssetMutation('IPFlix-Windows-Setup.exe.blockmap'));
  assert.throws(() => pub.assertSafeAssetMutation('latest.yml'));
  assert.throws(() => pub.assertSafeAssetMutation('IPFlix-Windows-Setup.exe.sha256'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipflix-android-pub-'));
  try {
    const sharedBytes = Buffer.from('fake-shared-android-apk-bytes-for-hash-test');
    const phoneBytes = Buffer.from('fake-phone-apk-bytes-for-hash-test');
    const tvBytes = Buffer.from('fake-tv-apk-bytes-for-hash-test');
    fs.writeFileSync(path.join(tmpDir, 'IPFlix-Android.apk'), sharedBytes);
    fs.writeFileSync(path.join(tmpDir, 'IPFlix-Android-Phone.apk'), phoneBytes);
    fs.writeFileSync(path.join(tmpDir, 'IPFlix-Android-TV.apk'), tvBytes);

    const expectedSharedHash = crypto.createHash('sha256').update(sharedBytes).digest('hex');
    const expectedPhoneHash = crypto.createHash('sha256').update(phoneBytes).digest('hex');
    const expectedTvHash = crypto.createHash('sha256').update(tvBytes).digest('hex');
    const winHash = 'f'.repeat(64);

    const plan = pub.resolveAndroidUploadPlan({
      releaseDir: tmpDir,
      version: '1.0.9',
      versionCode: 10009,
      binaryAssets: [pub.ANDROID_SHARED_APK_ASSET, ...pub.ANDROID_BINARY_ASSETS],
      existingReleaseAssets: [
        { id: 1, name: 'IPFlix-Windows-Setup.exe' },
        { id: 2, name: 'IPFlix-Windows-Setup.exe.blockmap' },
        { id: 3, name: 'latest.yml' },
        { id: 4, name: 'IPFlix-Windows-Setup.exe.sha256' },
        { id: 5, name: 'SHA256SUMS.txt' },
        { id: 6, name: 'ipflix-release.json' },
      ],
      existingSha256SumsText: `${winHash}  IPFlix-Windows-Setup.exe\n`,
      existingManifestJson: {
        version: '1.0.7',
        versionCode: 10007,
        windowsSha256: winHash,
        checksums: {
          'IPFlix-Windows-Setup.exe': winHash,
        },
      },
    });

    const uploadedNames = plan.uploadFiles.map((f) => f.name);
    assert.deepEqual(uploadedNames, [
      'IPFlix-Android.apk',
      'IPFlix-Android.apk.sha256',
      'IPFlix-Android-Phone.apk',
      'IPFlix-Android-Phone.apk.sha256',
      'IPFlix-Android-TV.apk',
      'IPFlix-Android-TV.apk.sha256',
      'SHA256SUMS.txt',
      'ipflix-release.json',
    ]);

    const replacedNames = plan.existingToReplace.map((a) => a.name);
    assert.deepEqual(replacedNames, ['SHA256SUMS.txt', 'ipflix-release.json']);
    for (const protectedName of pub.PROTECTED_WINDOWS_ASSETS) {
      assert.ok(!uploadedNames.includes(protectedName));
      assert.ok(!replacedNames.includes(protectedName));
    }

    assert.match(plan.mergedSumsText, new RegExp(`${winHash}  IPFlix-Windows-Setup\\.exe`));
    assert.match(plan.mergedSumsText, new RegExp(`${expectedSharedHash}  IPFlix-Android\\.apk`));
    assert.match(plan.mergedSumsText, new RegExp(`${expectedPhoneHash}  IPFlix-Android-Phone\\.apk`));
    assert.match(plan.mergedSumsText, new RegExp(`${expectedTvHash}  IPFlix-Android-TV\\.apk`));

    assert.equal(plan.mergedManifest.windowsSha256, winHash);
    assert.equal(plan.mergedManifest.androidApkSha256, expectedPhoneHash);
    assert.equal(plan.mergedManifest.androidTvApkSha256, expectedTvHash);
    assert.equal(plan.mergedManifest.checksums['IPFlix-Windows-Setup.exe'], winHash);
    assert.equal(plan.mergedManifest.checksums['IPFlix-Android.apk'], expectedSharedHash);
    assert.equal(plan.mergedManifest.checksums['IPFlix-Android-Phone.apk'], expectedPhoneHash);
    assert.equal(plan.mergedManifest.checksums['IPFlix-Android-TV.apk'], expectedTvHash);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scripts/build-android.mjs enforces signing credentials when --release-only is passed without creating fake keys', () => {
  let failed = false;
  try {
    execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'build-android.mjs'), '--release-only'], {
      env: {
        ...process.env,
        IPFLIX_KEYSTORE_PATH: '',
        IPFLIX_KEYSTORE_PASSWORD: '',
        IPFLIX_KEY_ALIAS: '',
        IPFLIX_KEY_PASSWORD: '',
      },
      stdio: 'pipe',
    });
  } catch (err) {
    failed = true;
    const stderr = String(err?.stderr || err?.message || '');
    assert.match(stderr, /Release signing credentials are missing/);
  }
  assert.equal(failed, true);
});

test('Phone 1.0.7 mobile player fullscreen/rotate/insets wiring and 1.0.6 -> 1.0.7 Phone auto-update compatibility are intact', async () => {
  const playerSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.match(playerSrc, /setAndroidImmersiveFullscreen/);
  assert.match(playerSrc, /setAndroidScreenOrientation/);
  assert.match(playerSrc, /getNextMobileScreenOrientation/);
  assert.match(playerSrc, /mobile-rotate-screen-button/);
  assert.match(playerSrc, /const showMobileRotateButton = isNativeAndroidPhone\(\);/);
  assert.match(playerSrc, /--ipflix-safe-top/);
  assert.match(playerSrc, /--ipflix-safe-bottom/);
  assert.match(playerSrc, /object-contain object-center/);

  const bridgeMod = await import('../src/services/androidBridge.ts');
  assert.equal(bridgeMod.getNextMobileScreenOrientation(null), 'landscape');
  assert.equal(bridgeMod.getNextMobileScreenOrientation('landscape'), 'portrait');
  assert.equal(bridgeMod.getNextMobileScreenOrientation('portrait'), 'landscape');

  const settingsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'SettingsView.tsx'), 'utf8');
  assert.match(settingsSrc, /resolveActiveAppVersion\(\)/);
  assert.match(settingsSrc, /resolveActiveVersionCode\(\)/);

  const mod = await import('../src/services/releaseParser.ts');
  const phone107Hash = '4'.repeat(64);
  const android107Release = {
    tag_name: 'v1.0.7-android',
    name: 'IPFLIX Android v1.0.7',
    body: 'Android Phone rotation update\n<!-- ipflix-meta: {"version":"1.0.7","versionCode":10007,"channelVersions":{"android_apk":"1.0.7"},"channelVersionCodes":{"android_apk":10007}} -->',
    draft: false,
    prerelease: false,
    html_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.7-android',
    assets: [
      {
        name: 'IPFlix-Android-Phone.apk',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.7-android/IPFlix-Android-Phone.apk',
        size: 25_000_000,
      },
    ],
  };

  // Android Phone 1.0.6 receives 1.0.7 from v1.0.7-android
  const res = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_apk',
    currentVersion: '1.0.6',
    currentVersionCode: 10006,
    checksumTextOverride: `${phone107Hash}  IPFlix-Android-Phone.apk\n`,
    releases: [android107Release],
  });
  assert.equal(res.status, 'update_available');
  assert.equal(res.updateAvailable, true);
  assert.equal(res.latest?.version, '1.0.7');
  assert.equal(res.latest?.versionCode, 10007);
  assert.equal(res.latest?.assetName, 'IPFlix-Android-Phone.apk');
  assert.equal(res.latest?.sha256, phone107Hash);

  // Android Phone 1.0.7 reports up_to_date against v1.0.7-android
  const upToDateRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_apk',
    currentVersion: '1.0.7',
    currentVersionCode: 10007,
    checksumTextOverride: `${phone107Hash}  IPFlix-Android-Phone.apk\n`,
    releases: [android107Release],
  });
  assert.equal(upToDateRes.status, 'up_to_date');
  assert.equal(upToDateRes.updateAvailable, false);

  // Shared Phone+TV IPFlix-Android.apk on v1.0.8-android updates 1.0.7 -> 1.0.8 cleanly
  const shared108Hash = '5'.repeat(64);
  const shared108Release = {
    tag_name: 'v1.0.8-android',
    name: 'IPFLIX Android v1.0.8',
    body: 'Shared Android Phone + TV v1.0.8\n<!-- ipflix-meta: {"version":"1.0.8","versionCode":10008,"channelVersions":{"android_apk":"1.0.8","android_tv_apk":"1.0.8"},"channelVersionCodes":{"android_apk":10008,"android_tv_apk":10008}} -->',
    draft: false,
    prerelease: false,
    html_url: 'https://github.com/3youemretube48-dot/efetvkaynak/releases/tag/v1.0.8-android',
    assets: [
      {
        name: 'IPFlix-Android.apk',
        browser_download_url:
          'https://github.com/3youemretube48-dot/efetvkaynak/releases/download/v1.0.8-android/IPFlix-Android.apk',
        size: 26_000_000,
      },
    ],
  };
  const sharedRes = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_apk',
    currentVersion: '1.0.7',
    currentVersionCode: 10007,
    checksumTextOverride: `${shared108Hash}  IPFlix-Android.apk\n`,
    releases: [shared108Release],
  });
  assert.equal(sharedRes.status, 'update_available');
  assert.equal(sharedRes.updateAvailable, true);
  assert.equal(sharedRes.latest?.version, '1.0.8');
  assert.equal(sharedRes.latest?.versionCode, 10008);
  assert.equal(sharedRes.latest?.assetName, 'IPFlix-Android.apk');
  assert.equal(sharedRes.latest?.sha256, shared108Hash);

  // Android TV 1.0.5 ignores Phone-only v1.0.7-android (no TV APK attached)
  const tvIgnoresPhoneOnly = mod.buildUpdateCheckResultFromRelease({
    channel: 'android_tv_apk',
    currentVersion: '1.0.5',
    currentVersionCode: 10005,
    releases: [android107Release],
  });
  assert.equal(tvIgnoresPhoneOnly.status, 'no_releases');
  assert.equal(tvIgnoresPhoneOnly.updateAvailable, false);
});

test('sync-version.mjs and publish-android-release.mjs validate Phone 1.0.9, TV 1.0.9, and Windows 1.0.7 independently with non-colliding Android tags', async () => {
  const syncMod = await import('../scripts/sync-version.mjs');
  const pubMod = await import('../scripts/publish-android-release.mjs');

  const versions = syncMod.readPlatformVersions(ROOT_DIR);
  assert.deepEqual(versions.windows, { version: '1.0.7', versionCode: 10007 });
  assert.deepEqual(versions.androidDefault, { version: '1.0.5', versionCode: 10005 });
  assert.deepEqual(versions.androidPhone, { version: '1.0.9', versionCode: 10009 });
  assert.deepEqual(versions.androidTv, { version: '1.0.9', versionCode: 10009 });
  assert.deepEqual(versions.androidPlayPhone, { version: '1.0.6', versionCode: 10006 });

  // CLI version:sync --check verifies Windows 1.0.7, Android Phone 1.0.9, Android TV 1.0.9, Google Play 1.0.6
  const syncOut = execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'sync-version.mjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.match(syncOut, /Windows:\s*v1\.0\.7\s*\(10007\)/);
  assert.match(syncOut, /Android Phone:\s*v1\.0\.9\s*\(10009\)/);
  assert.match(syncOut, /Android TV:\s*v1\.0\.9\s*\(10009\)/);
  assert.match(syncOut, /Google Play AAB \(playPhone\):\s*v1\.0\.6\s*\(10006\)/);

  // Android CI with RELEASE_TAG=v1.0.9-android, RELEASE_PLATFORM=android, and ANDROID_RELEASE_TARGET=all passes
  const androidCiOut = execFileSync(
    process.execPath,
    [path.join(ROOT_DIR, 'scripts', 'sync-version.mjs'), '--check'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        RELEASE_PLATFORM: 'android',
        RELEASE_TAG: 'v1.0.9-android',
        ANDROID_RELEASE_TARGET: 'all',
      },
    }
  );
  assert.match(androidCiOut, /Android Phone:\s*v1\.0\.9\s*\(10009\)/);
  assert.match(androidCiOut, /Android TV:\s*v1\.0\.9\s*\(10009\)/);

  // Android CI with RELEASE_TAG=v1.0.9-android-tv (TV) passes, while mismatched/wrong-channel tags fail
  assert.doesNotThrow(() =>
    syncMod.verifySynchronizedVersions({ releasePlatform: 'android', releaseTag: 'v1.0.9-android-tv' })
  );
  assert.doesNotThrow(() =>
    syncMod.verifySynchronizedVersions({
      releasePlatform: 'android',
      releaseTag: 'v1.0.9-android',
      androidTarget: 'all',
    })
  );
  assert.throws(
    () => syncMod.verifySynchronizedVersions({ releasePlatform: 'android', releaseTag: 'v1.0.8-android-tv' }),
    /Android TV release tag "v1\.0\.8-android-tv" does not match Android TV \(1\.0\.9\)/
  );
  assert.throws(
    () =>
      syncMod.verifySynchronizedVersions({
        releasePlatform: 'android',
        releaseTag: 'v1.0.9-android-tv',
        androidTarget: 'phone',
      }),
    /Android TV release tag "v1\.0\.9-android-tv" cannot be used with target "phone"/
  );
  assert.throws(
    () => syncMod.verifySynchronizedVersions({ releasePlatform: 'android', releaseTag: 'v1.0.10-android' }),
    /does not match Android Phone \(1\.0\.9\) or Android TV \(1\.0\.9\)/
  );

  // Windows CI remains locked to package.json 1.0.7
  assert.doesNotThrow(() =>
    syncMod.verifySynchronizedVersions({ releasePlatform: 'windows', releaseTag: 'v1.0.7' })
  );
  assert.throws(
    () => syncMod.verifySynchronizedVersions({ releasePlatform: 'windows', releaseTag: 'v1.0.6' }),
    /does not match package\.json version "1\.0\.7"/
  );

  // Independent Android release tag & workflow push/dispatch parser
  const tagMod = await import('../scripts/androidReleaseTag.mjs');
  assert.deepEqual(tagMod.parseAndroidReleaseTag('v1.0.9-android'), {
    tag: 'v1.0.9-android',
    version: '1.0.9',
    versionCode: 10009,
    suffix: 'android',
    channelHint: null,
  });
  assert.deepEqual(tagMod.parseAndroidReleaseTag('v1.0.9-android-tv'), {
    tag: 'v1.0.9-android-tv',
    version: '1.0.9',
    versionCode: 10009,
    suffix: 'android-tv',
    channelHint: 'tv',
  });
  assert.equal(tagMod.parseAndroidReleaseTag('v1.0.9'), null);
  assert.equal(tagMod.parseAndroidReleaseTag('v1.0.9-windows'), null);

  assert.equal(
    tagMod.resolveAndroidWorkflowDispatchOrPush({
      eventName: 'push',
      refName: 'android-v1.0.9-android-tv',
    }).target,
    'tv'
  );
  assert.equal(
    tagMod.resolveAndroidWorkflowDispatchOrPush({
      eventName: 'push',
      refName: 'android-v1.0.9',
    }).target,
    'phone'
  );
  assert.equal(
    tagMod.resolveAndroidWorkflowDispatchOrPush({
      eventName: 'push',
      refName: 'android-v1.0.9-phone',
    }).target,
    'phone'
  );
  assert.throws(
    () =>
      tagMod.resolveAndroidWorkflowDispatchOrPush({
        eventName: 'push',
        refName: 'android-v1.0.9-windows',
      }),
    /Invalid or unsupported Android push tag/
  );
  assert.throws(
    () =>
      tagMod.resolveAndroidWorkflowDispatchOrPush({
        eventName: 'workflow_dispatch',
        inputTagName: 'v1.0.9-android-tv',
        inputTarget: 'phone',
      }),
    /requires target="tv"/
  );

  // Android release publisher supports Phone (1.0.9), TV (1.0.9), and combined target="all" (including IPFlix-Android.apk), rejects bare v1.0.9, and sets make_latest="false"
  assert.deepEqual(pubMod.resolveAndroidReleaseTargetVersion('v1.0.9-android', versions), {
    version: '1.0.9',
    versionCode: 10009,
    matchedChannel: 'phone',
    binaryAssets: ['IPFlix-Android-Phone.apk'],
  });
  assert.deepEqual(pubMod.resolveAndroidReleaseTargetVersion('v1.0.9-android', versions, 'phone'), {
    version: '1.0.9',
    versionCode: 10009,
    matchedChannel: 'phone',
    binaryAssets: ['IPFlix-Android-Phone.apk'],
  });
  assert.deepEqual(pubMod.resolveAndroidReleaseTargetVersion('v1.0.9-android', versions, 'all'), {
    version: '1.0.9',
    versionCode: 10009,
    matchedChannel: 'phone',
    binaryAssets: ['IPFlix-Android.apk', 'IPFlix-Android-Phone.apk', 'IPFlix-Android-TV.apk'],
  });
  assert.deepEqual(pubMod.resolveAndroidReleaseTargetVersion('v1.0.9-android-tv', versions), {
    version: '1.0.9',
    versionCode: 10009,
    matchedChannel: 'tv',
    binaryAssets: ['IPFlix-Android-TV.apk'],
  });
  assert.deepEqual(pubMod.resolveAndroidReleaseTargetVersion('v1.0.9-android-tv', versions, 'tv'), {
    version: '1.0.9',
    versionCode: 10009,
    matchedChannel: 'tv',
    binaryAssets: ['IPFlix-Android-TV.apk'],
  });
  assert.throws(
    () => pubMod.resolveAndroidReleaseTargetVersion('v1.0.9', versions),
    /Must use an Android-namespaced tag such as v\d+\.\d+\.\d+-android/
  );
  assert.throws(
    () => pubMod.resolveAndroidReleaseTargetVersion('v1.0.9-android-tv', versions, 'phone'),
    /Android TV release tag \(v1\.0\.9-android-tv\) cannot be published with target="phone"/
  );
  assert.throws(
    () => pubMod.resolveAndroidReleaseTargetVersion('v1.0.8-android-tv', versions),
    /RELEASE_TAG \(v1\.0\.8-android-tv\) does not match Android TV \(v1\.0\.9\)/
  );
  assert.throws(
    () => pubMod.resolveAndroidReleaseTargetVersion('v1.0.10-android', versions),
    /does not match Android Phone \(v1\.0\.9\) or Android TV \(v1\.0\.9\)/
  );

  const releasePayload = pubMod.buildAndroidReleaseCreatePayload({
    tag: 'v1.0.9-android',
    targetCommitish: 'main',
    version: '1.0.9',
    versionCode: 10009,
    matchedChannel: 'phone',
    includeShared: true,
    includePhone: true,
    includeTv: true,
    channelVersions: { android_apk: '1.0.9', android_tv_apk: '1.0.9' },
    channelVersionCodes: { android_apk: 10009, android_tv_apk: 10009 },
  });
  assert.equal(releasePayload.make_latest, 'false');
  assert.equal(releasePayload.draft, false);
  assert.equal(releasePayload.prerelease, false);
  assert.equal(releasePayload.tag_name, 'v1.0.9-android');
  assert.match(releasePayload.body, /`IPFlix-Android\.apk`/);
});

test('Android smart AudioFix bundles FFmpegKit LGPL, inspects device MediaCodecList codecs, and preserves direct-first playback on supported phones', () => {
  const gradle = fs.readFileSync(path.join(ROOT_DIR, 'android', 'app', 'build.gradle.kts'), 'utf8');
  assert.match(gradle, /dev\.ffmpegkit-maintained:ffmpeg-kit-https:8\.1\.9/);

  const caps = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'proxy', 'AndroidAudioCapabilities.kt'),
    'utf8'
  );
  assert.match(caps, /MediaCodecList\(MediaCodecList\.ALL_CODECS\)/);
  for (const codec of ['ac3', 'eac3', 'dts', 'truehd', 'mp2', 'aac']) {
    assert.match(caps, new RegExp(`"${codec}"`));
  }

  const localApi = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'proxy', 'LocalApiServer.kt'),
    'utf8'
  );
  assert.match(localApi, /"\/api\/proxy\/probe"/);
  assert.match(localApi, /"\/api\/proxy\/remux"/);
  assert.match(localApi, /"\/api\/proxy\/subtitle"/);
  assert.match(localApi, /FFmpegKitConfig\.getFFmpegVersion\(\)/);
  assert.match(localApi, /"-c:v",\s*"copy"/);
  assert.match(localApi, /"-c:a",\s*"aac"/);
  assert.match(localApi, /frag_keyframe\+delay_moov\+default_base_moof/);

  const bridge = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'updates', 'IPFlixNativeBridge.kt'),
    'utf8'
  );
  assert.match(bridge, /fun getSupportedAudioCodecs\(\):\s*String/);

  const playerSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.match(playerSrc, /isAndroidNative = false/);
  assert.match(playerSrc, /if \(isAndroidNative\) \{\s*\/\/ Android devices/);
  assert.match(playerSrc, /isAndroidRuntime = Boolean\(getAndroidBridge\(\)\)/);
});

test('Unified Google Play playPhone manifest supports Phone & Android TV without forcing landscape on phones or requesting install permission', () => {
  const mainManifest = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    'utf8'
  );
  const playPhoneManifest = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'playPhone', 'AndroidManifest.xml'),
    'utf8'
  );
  const gradle = fs.readFileSync(path.join(ROOT_DIR, 'android', 'app', 'build.gradle.kts'), 'utf8');

  assert.match(mainManifest, /android\.software\.leanback"\s+android:required="false"/);
  assert.match(mainManifest, /android\.hardware\.touchscreen"\s+android:required="false"/);

  assert.match(playPhoneManifest, /android:banner="@drawable\/tv_banner"/);
  assert.match(playPhoneManifest, /android\.intent\.category\.LEANBACK_LAUNCHER/);
  assert.match(playPhoneManifest, /android\.intent\.action\.MAIN/);
  assert.doesNotMatch(playPhoneManifest, /REQUEST_INSTALL_PACKAGES/);
  assert.doesNotMatch(playPhoneManifest, /screenOrientation/);

  // Single Google Play flavor keeps com.ipflix.app, version 1.0.6 / 10006, targets API 36, and playTv remains present
  const playPhoneMatch = gradle.match(/create\("playPhone"\)[\s\S]*?buildConfigField\("boolean",\s*"ALLOW_EXTERNAL_APK_INSTALL",\s*"false"\)\s*\}/);
  assert.ok(playPhoneMatch, 'playPhone flavor block must exist');
  assert.match(playPhoneMatch[0], /targetSdk\s*=\s*36/);
  assert.match(playPhoneMatch[0], /versionCode\s*=\s*10006/);
  assert.match(playPhoneMatch[0], /versionName\s*=\s*"1\.0\.6"/);
  assert.match(gradle, /create\("playPhone"\)[\s\S]*?DISTRIBUTION_CHANNEL",\s*"\\"google_play\\""[\s\S]*?ALLOW_EXTERNAL_APK_INSTALL",\s*"false"/);
  assert.match(gradle, /create\("playTv"/);

  // Verify xhdpi 320x180 raster TV banner PNG (required by Google Play Android TV review) & full IPFLIX vector banner
  const bannerPngPath = path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'res', 'drawable-xhdpi', 'tv_banner.png');
  assert.ok(fs.existsSync(bannerPngPath), 'drawable-xhdpi/tv_banner.png must exist for Google Play TV');
  const pngBuf = fs.readFileSync(bannerPngPath);
  assert.equal(pngBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(pngBuf.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(pngBuf.readUInt32BE(16), 320, 'TV banner width must be 320px');
  assert.equal(pngBuf.readUInt32BE(20), 180, 'TV banner height must be 180px');
  assert.equal(pngBuf[25], 2, 'TV banner PNG should be opaque RGB (colorType=2)');
});

test('build-google-play.yml produces a single signed Google Play AAB via bundlePlayPhoneRelease and uploads ipflix-google-play-aab', () => {
  const wf = fs.readFileSync(
    path.join(ROOT_DIR, '.github', 'workflows', 'build-google-play.yml'),
    'utf8'
  );
  assert.match(wf, /on:\s*\n\s*workflow_dispatch:/);
  assert.doesNotMatch(wf, /push:|pull_request:/);
  assert.match(wf, /java-version:\s*'17'/);
  assert.match(wf, /gradle-version:\s*'8\.11\.1'/);
  assert.match(wf, /platforms;android-36 build-tools;36\.0\.0/);
  assert.match(wf, /gradle bundlePlayPhoneRelease --no-daemon --max-workers=1/);
  assert.doesNotMatch(wf, /bundlePlayTvRelease/);
  assert.match(wf, /IPFLIX_REQUIRE_SIGNING:\s*'true'/);
  assert.match(wf, /jarsigner -verify -verbose -certs/);
  assert.match(wf, /base\/assets\/www\/index\.html/);
  assert.match(wf, /base\/manifest\/AndroidManifest\.xml/);
  assert.match(wf, /android\.software\.leanback/);
  assert.match(wf, /android\.hardware\.touchscreen/);
  assert.match(wf, /android\.intent\.category\.LAUNCHER/);
  assert.match(wf, /android\.intent\.category\.LEANBACK_LAUNCHER/);
  assert.match(wf, /REQUEST_INSTALL_PACKAGES/);
  assert.match(wf, /if target_sdk != 36:/);
  assert.match(wf, /android:targetSdkVersion="36"/);
  assert.match(wf, /name:\s*ipflix-google-play-aab/);
  assert.match(wf, /release\/IPFlix-GooglePlay\.aab/);
  assert.doesNotMatch(wf, /ipflix-releasess|efetvkaynak|publish-android-release\.mjs/);
});

test('Native MainActivity & IPFlixNativeBridge detect Android TV at runtime (UiModeManager + FEATURE_LEANBACK) and preserve Phone screen behavior', () => {
  const bridgeKt = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'updates', 'IPFlixNativeBridge.kt'),
    'utf8'
  );
  const mainActivityKt = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'MainActivity.kt'),
    'utf8'
  );

  // Priority: UI_MODE_TYPE_TELEVISION first, then FEATURE_LEANBACK
  const uiModeIdx = bridgeKt.indexOf('Configuration.UI_MODE_TYPE_TELEVISION');
  const leanbackIdx = bridgeKt.indexOf('PackageManager.FEATURE_LEANBACK');
  assert.ok(uiModeIdx > 0 && leanbackIdx > uiModeIdx, 'UI_MODE_TYPE_TELEVISION must precede FEATURE_LEANBACK');
  assert.match(bridgeKt, /@JavascriptInterface\s*\n\s*fun isTelevision\(\):\s*Boolean/);
  assert.match(bridgeKt, /fun setImmersiveFullscreen\([\s\S]*?if \(isTelevision\(\)\) return/);
  assert.match(bridgeKt, /fun setScreenOrientation\([\s\S]*?if \(isTelevision\(\)\) return/);

  assert.match(mainActivityKt, /private fun isTvDevice\(\):\s*Boolean\s*=\s*\n\s*IPFlixNativeBridge\.isTelevisionDevice/);
  assert.match(mainActivityKt, /if \(runningOnTv\) \{\s*\n\s*requestedOrientation = ActivityInfo\.SCREEN_ORIENTATION_SENSOR_LANDSCAPE/);
  assert.match(mainActivityKt, /fun setPlayerImmersiveMode\(enabled:\s*Boolean\)\s*\{\s*\n\s*if \(isTvDevice\(\)\) return/);
  assert.match(mainActivityKt, /fun setPreferredScreenOrientation\(mode:\s*String\)\s*\{\s*\n\s*if \(isTvDevice\(\)\) return/);
  assert.doesNotMatch(mainActivityKt, /isTvChannel\(/);
});

test('Frontend androidBridge, App tvRemoteMode auto-activation, VideoPlayer TV isolation, and hybrid D-Pad navigation work cleanly for unified Play AAB', async () => {
  const bridgeMod = await import('../src/services/androidBridge.ts');
  const storageMod = await import('../src/services/storage.ts');
  const prevWindow = globalThis.window;

  try {
    // 1. Unified Play AAB running on Android TV
    globalThis.window = {
      ipflixAndroid: {
        getDistributionChannel: () => 'google_play',
        isTelevision: () => true,
      },
    };
    assert.equal(bridgeMod.isAndroidTelevisionDevice(), true);
    assert.equal(bridgeMod.isNativeAndroidPhone(), false);
    assert.equal(bridgeMod.resolveTvRemoteModeForDevice(false, false), true);
    assert.equal(bridgeMod.resolveTvRemoteModeForDevice(false, true), false);
    assert.equal(storageMod.loadSettings().tvRemoteMode, true);

    // 2. Unified Play AAB running on Android Phone
    globalThis.window = {
      ipflixAndroid: {
        getDistributionChannel: () => 'google_play',
        isTelevision: () => false,
      },
    };
    assert.equal(bridgeMod.isAndroidTelevisionDevice(), false);
    assert.equal(bridgeMod.isNativeAndroidPhone(), true);
    assert.equal(bridgeMod.resolveTvRemoteModeForDevice(false, false), false);
    assert.equal(bridgeMod.resolveTvRemoteModeForDevice(true, true), true);
    assert.equal(storageMod.loadSettings().tvRemoteMode, false);

    // 3. Legacy GitHub APK channels remain strictly separated
    globalThis.window = {
      ipflixAndroid: {
        getDistributionChannel: () => 'android_tv_apk',
      },
    };
    assert.equal(bridgeMod.isAndroidTelevisionDevice(), true);
    assert.equal(bridgeMod.isNativeAndroidPhone(), false);

    globalThis.window = {
      ipflixAndroid: {
        getDistributionChannel: () => 'android_apk',
      },
    };
    assert.equal(bridgeMod.isAndroidTelevisionDevice(), false);
    assert.equal(bridgeMod.isNativeAndroidPhone(), true);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.match(appSrc, /resolveTvRemoteModeForDevice\(/);
  assert.match(appSrc, /tvRemoteModeOverridden:\s*true/);

  const playerSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.match(playerSrc, /if \(isAndroidTelevisionDevice\(\)\) return;/);
  assert.match(playerSrc, /const isNativePhone = isNativeAndroidPhone\(bridge\);/);

  const navSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'hooks', 'useHybridNavigation.ts'), 'utf8');
  assert.match(navSrc, /if \(!tvRemoteMode && !isOnFocusableCardOrNav && focusRoot === document\) return;/);
  assert.match(navSrc, /e\.key === 'GoBack'/);
  assert.match(navSrc, /findNextSpatialTarget\(anchor, e\.key\)/);
});



