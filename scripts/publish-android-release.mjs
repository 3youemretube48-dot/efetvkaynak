import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAndroidReleaseTag } from './androidReleaseTag.mjs';
import { readPlatformVersions } from './sync-version.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export const RELEASE_OWNER = 'ipflixstream';
export const RELEASE_REPO = 'ipflix-releasess';

export const PROTECTED_WINDOWS_ASSETS = new Set([
  'IPFlix-Windows-Setup.exe',
  'IPFlix-Windows-Setup.exe.blockmap',
  'latest.yml',
  'IPFlix-Windows-Setup.exe.sha256',
]);

export const ANDROID_BINARY_ASSETS = [
  'IPFlix-Android-Phone.apk',
  'IPFlix-Android-TV.apk',
];

export const ANDROID_SHARED_APK_ASSET = 'IPFlix-Android.apk';

export const ANDROID_MANAGED_ASSETS = new Set([
  'IPFlix-Android.apk',
  'IPFlix-Android.apk.sha256',
  'IPFlix-Android-Phone.apk',
  'IPFlix-Android-Phone.apk.sha256',
  'IPFlix-Android-TV.apk',
  'IPFlix-Android-TV.apk.sha256',
  'SHA256SUMS.txt',
  'ipflix-release.json',
]);

export function parseSha256SumsMap(text = '') {
  const map = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const fileName = match[2].trim().replace(/^\.\//, '');
    if (fileName) {
      map.set(fileName, hash);
    }
  }
  return map;
}

export function mergeSha256Sums(existingText = '', newEntries = {}) {
  const merged = parseSha256SumsMap(existingText);
  for (const [fileName, hash] of Object.entries(newEntries || {})) {
    if (!fileName || !/^[a-f0-9]{64}$/i.test(String(hash || '').trim())) continue;
    merged.set(fileName, String(hash).trim().toLowerCase());
  }
  const lines = Array.from(merged.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([fileName, hash]) => `${hash}  ${fileName}`);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function mergeReleaseManifest({
  existingManifest = null,
  version,
  versionCode,
  androidChecksums = {},
  channelVersions = null,
  channelVersionCodes = null,
}) {
  const base =
    existingManifest && typeof existingManifest === 'object' ? { ...existingManifest } : {};
  const existingChecksums =
    base.checksums && typeof base.checksums === 'object' ? { ...base.checksums } : {};
  const existingChannelVersions =
    base.channelVersions && typeof base.channelVersions === 'object'
      ? { ...base.channelVersions }
      : {};
  const existingChannelCodes =
    base.channelVersionCodes && typeof base.channelVersionCodes === 'object'
      ? { ...base.channelVersionCodes }
      : {};

  const mergedChecksums = {
    ...existingChecksums,
    ...androidChecksums,
  };

  const mergedChannelVersions = {
    ...existingChannelVersions,
    ...(channelVersions || {}),
  };
  const mergedChannelCodes = {
    ...existingChannelCodes,
    ...(channelVersionCodes || {}),
  };

  const normalizedSharedSha = androidChecksums['IPFlix-Android.apk'];
  const normalizedPhoneSha = androidChecksums['IPFlix-Android-Phone.apk'] || normalizedSharedSha;
  const normalizedTvSha = androidChecksums['IPFlix-Android-TV.apk'];

  return {
    version: base.version || version,
    versionCode: base.versionCode || versionCode,
    ...(Object.keys(mergedChannelVersions).length > 0
      ? { channelVersions: mergedChannelVersions }
      : {}),
    ...(Object.keys(mergedChannelCodes).length > 0
      ? { channelVersionCodes: mergedChannelCodes }
      : {}),
    releaseDate: base.releaseDate || new Date().toISOString(),
    minimumSupportedVersion: base.minimumSupportedVersion || '1.0.0',
    mandatoryUpdate: Boolean(base.mandatoryUpdate),
    changelog:
      base.changelog ||
      `IPFLIX v${version} — Windows (NSIS Setup), Android Telefon ve Android TV dağıtım sürümü.`,
    ...(base.windowsSha256 ? { windowsSha256: base.windowsSha256 } : {}),
    ...(normalizedPhoneSha ? { androidApkSha256: normalizedPhoneSha } : {}),
    ...(normalizedTvSha ? { androidTvApkSha256: normalizedTvSha } : {}),
    checksums: mergedChecksums,
  };
}

export function assertSafeAssetMutation(fileName) {
  if (PROTECTED_WINDOWS_ASSETS.has(fileName)) {
    throw new Error(`Refusing to modify protected Windows release asset: ${fileName}`);
  }
  if (!ANDROID_MANAGED_ASSETS.has(fileName)) {
    throw new Error(`Unexpected non-Android asset mutation requested: ${fileName}`);
  }
}

export function resolveAndroidUploadPlan({
  releaseDir,
  existingReleaseAssets = [],
  existingSha256SumsText = '',
  existingManifestJson = null,
  version,
  versionCode,
  channelVersions = null,
  channelVersionCodes = null,
  binaryAssets = ANDROID_BINARY_ASSETS,
}) {
  const selectedBinaryAssets =
    Array.isArray(binaryAssets) && binaryAssets.length > 0 ? binaryAssets : ANDROID_BINARY_ASSETS;
  const androidChecksums = {};
  const uploadEntries = [];

  for (const apkName of selectedBinaryAssets) {
    const apkPath = path.join(releaseDir, apkName);
    if (!fs.existsSync(apkPath)) {
      throw new Error(`Missing required Android release artifact: ${apkPath}`);
    }
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(apkPath)).digest('hex');
    androidChecksums[apkName] = sha256;
    fs.writeFileSync(path.join(releaseDir, `${apkName}.sha256`), `${sha256}  ${apkName}\n`, 'utf8');
    uploadEntries.push(
      { name: apkName, contentType: 'application/vnd.android.package-archive' },
      { name: `${apkName}.sha256`, contentType: 'text/plain; charset=utf-8' }
    );
  }

  const mergedSumsText = mergeSha256Sums(existingSha256SumsText, androidChecksums);
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), mergedSumsText, 'utf8');

  const mergedManifest = mergeReleaseManifest({
    existingManifest: existingManifestJson,
    version,
    versionCode,
    androidChecksums,
    channelVersions,
    channelVersionCodes,
  });
  fs.writeFileSync(
    path.join(releaseDir, 'ipflix-release.json'),
    `${JSON.stringify(mergedManifest, null, 2)}\n`,
    'utf8'
  );

  uploadEntries.push(
    { name: 'SHA256SUMS.txt', contentType: 'text/plain; charset=utf-8' },
    { name: 'ipflix-release.json', contentType: 'application/json; charset=utf-8' }
  );

  const uploadFiles = uploadEntries.map((item) => {
    assertSafeAssetMutation(item.name);
    const fullPath = path.join(releaseDir, item.name);
    const stat = fs.statSync(fullPath);
    return { ...item, fullPath, size: stat.size };
  });

  const existingToReplace = (existingReleaseAssets || [])
    .filter((asset) => asset && typeof asset.name === 'string' && ANDROID_MANAGED_ASSETS.has(asset.name))
    .map((asset) => {
      assertSafeAssetMutation(asset.name);
      return { id: asset.id, name: asset.name };
    });

  return {
    androidChecksums,
    mergedSumsText,
    mergedManifest,
    uploadFiles,
    existingToReplace,
  };
}

async function githubRequest(url, token, options = {}) {
  const resp = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'IPFLIX-Android-Release-Publisher',
      ...(options.headers || {}),
    },
  });
  return resp;
}

export function resolveAndroidReleaseTargetVersion(
  tag,
  platformVersions = readPlatformVersions(ROOT_DIR),
  explicitTarget = ''
) {
  const cleanTag = String(tag || '').trim();
  const parsed = parseAndroidReleaseTag(cleanTag);
  if (!parsed) {
    throw new Error(
      `Invalid RELEASE_TAG "${cleanTag}". Must use an Android-namespaced tag such as v1.0.8-android (never bare v1.0.8 to avoid colliding with Windows releases).`
    );
  }

  const tagSemver = parsed.version;
  const requestedTarget = String(explicitTarget || '').trim().toLowerCase();
  if (
    requestedTarget &&
    requestedTarget !== 'phone' &&
    requestedTarget !== 'tv' &&
    requestedTarget !== 'all'
  ) {
    throw new Error(`Invalid ANDROID_RELEASE_TARGET "${requestedTarget}". Expected phone, tv, or all.`);
  }

  if (parsed.channelHint === 'tv' && requestedTarget && requestedTarget !== 'tv') {
    throw new Error(
      `Android TV release tag (${cleanTag}) cannot be published with target="${requestedTarget}".`
    );
  }
  if (parsed.channelHint === 'phone' && requestedTarget && requestedTarget !== 'phone') {
    throw new Error(
      `Android Phone release tag (${cleanTag}) cannot be published with target="${requestedTarget}".`
    );
  }

  const phone = platformVersions.androidPhone;
  const tv = platformVersions.androidTv;

  if (parsed.channelHint === 'tv' || requestedTarget === 'tv') {
    if (tv?.version && tagSemver === tv.version) {
      return {
        version: tv.version,
        versionCode: tv.versionCode,
        matchedChannel: 'tv',
        binaryAssets: ['IPFlix-Android-TV.apk'],
      };
    }
    throw new Error(
      `RELEASE_TAG (${cleanTag}) does not match Android TV (v${tv?.version || '?'}).`
    );
  }

  if (parsed.channelHint === 'phone' || requestedTarget === 'phone') {
    if (phone?.version && tagSemver === phone.version) {
      return {
        version: phone.version,
        versionCode: phone.versionCode,
        matchedChannel: 'phone',
        binaryAssets: ['IPFlix-Android-Phone.apk'],
      };
    }
    throw new Error(
      `RELEASE_TAG (${cleanTag}) does not match Android Phone (v${phone?.version || '?'}).`
    );
  }

  if (requestedTarget === 'all') {
    if (
      phone?.version &&
      tv?.version &&
      tagSemver === phone.version &&
      tagSemver === tv.version
    ) {
      return {
        version: phone.version,
        versionCode: phone.versionCode,
        matchedChannel: 'phone',
        binaryAssets: [ANDROID_SHARED_APK_ASSET, ...ANDROID_BINARY_ASSETS],
      };
    }
    throw new Error(
      `RELEASE_TAG (${cleanTag}) with target="all" requires both Android Phone (v${phone?.version || '?'}) and Android TV (v${tv?.version || '?'}) to match.`
    );
  }

  if (phone?.version && tagSemver === phone.version) {
    return {
      version: phone.version,
      versionCode: phone.versionCode,
      matchedChannel: 'phone',
      binaryAssets: ['IPFlix-Android-Phone.apk'],
    };
  }
  if (tv?.version && tagSemver === tv.version) {
    return {
      version: tv.version,
      versionCode: tv.versionCode,
      matchedChannel: 'tv',
      binaryAssets: ['IPFlix-Android-TV.apk'],
    };
  }

  throw new Error(
    `RELEASE_TAG (${cleanTag}) does not match Android Phone (v${phone?.version || '?'}) or Android TV (v${tv?.version || '?'}).`
  );
}

export function buildAndroidReleaseCreatePayload({
  tag,
  targetCommitish = 'main',
  version,
  versionCode,
  matchedChannel,
  includeShared = false,
  includePhone,
  includeTv,
  channelVersions,
  channelVersionCodes,
}) {
  const metaComment = JSON.stringify({
    version,
    versionCode,
    channelVersions,
    channelVersionCodes,
  });
  const downloadBullets = [
    ...(includeShared
      ? ['- **Android Ortak (Telefon & TV Release APK - `com.ipflix.app`):** `IPFlix-Android.apk`']
      : []),
    ...(includePhone
      ? ['- **Android Telefon (Release APK - `com.ipflix.app`):** `IPFlix-Android-Phone.apk`']
      : []),
    ...(includeTv
      ? ['- **Android TV (Release APK - `com.ipflix.app.tv`):** `IPFlix-Android-TV.apk`']
      : []),
    '- **SHA-256 Doğrulama Özeti:** `SHA256SUMS.txt` ve `ipflix-release.json`',
  ];

  return {
    tag_name: tag,
    target_commitish: targetCommitish,
    name: `IPFLIX Android ${matchedChannel === 'tv' ? 'TV ' : ''}v${version}`,
    draft: false,
    prerelease: false,
    make_latest: 'false',
    generate_release_notes: false,
    body: [
      `## IPFLIX Android ${matchedChannel === 'tv' ? 'TV ' : ''}v${version}`,
      'Resmi Android platform üretim sürümü.',
      '',
      '### İndirme Dosyaları',
      ...downloadBullets,
      '',
      `<!-- ipflix-meta: ${metaComment} -->`,
    ].join('\n'),
  };
}

async function runCli() {
  const token = (process.env.PUBLIC_RELEASE_TOKEN || '').trim();
  const tag = (process.env.RELEASE_TAG || '').trim();
  const explicitTarget = (process.env.ANDROID_RELEASE_TARGET || '').trim().toLowerCase();
  const targetCommitish = (process.env.TARGET_COMMITISH || 'main').trim();
  const releaseDir = path.resolve(process.env.RELEASE_DIR || path.join(ROOT_DIR, 'release'));

  if (!token) {
    throw new Error('PUBLIC_RELEASE_TOKEN is required to publish Android APKs to ipflixstream/ipflix-releasess.');
  }

  const platformVersions = readPlatformVersions(ROOT_DIR);
  const { version, versionCode, matchedChannel, binaryAssets } = resolveAndroidReleaseTargetVersion(
    tag,
    platformVersions,
    explicitTarget
  );

  const includeShared = binaryAssets.includes(ANDROID_SHARED_APK_ASSET);
  const includePhone = binaryAssets.includes('IPFlix-Android-Phone.apk');
  const includeTv = binaryAssets.includes('IPFlix-Android-TV.apk');
  const channelVersions = {
    ...(includePhone || includeShared ? { android_apk: platformVersions.androidPhone?.version || version } : {}),
    ...(includeTv ? { android_tv_apk: platformVersions.androidTv?.version || version } : {}),
  };
  const channelVersionCodes = {
    ...(includePhone || includeShared ? { android_apk: platformVersions.androidPhone?.versionCode || versionCode } : {}),
    ...(includeTv ? { android_tv_apk: platformVersions.androidTv?.versionCode || versionCode } : {}),
  };

  const apiBase = `https://api.github.com/repos/${RELEASE_OWNER}/${RELEASE_REPO}`;
  let releaseResp = await githubRequest(`${apiBase}/releases/tags/${encodeURIComponent(tag)}`, token);
  let release;

  if (releaseResp.status === 404) {
    console.log(`[android-release] Release ${tag} does not exist yet on ${RELEASE_OWNER}/${RELEASE_REPO}; creating (make_latest=false)...`);
    const createPayload = buildAndroidReleaseCreatePayload({
      tag,
      targetCommitish,
      version,
      versionCode,
      matchedChannel,
      includeShared,
      includePhone,
      includeTv,
      channelVersions,
      channelVersionCodes,
    });
    const createResp = await githubRequest(`${apiBase}/releases`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createPayload),
    });
    if (!createResp.ok) {
      throw new Error(`Failed to create GitHub Release (${createResp.status}): ${await createResp.text()}`);
    }
    release = await createResp.json();
  } else if (!releaseResp.ok) {
    throw new Error(`Failed to inspect GitHub Release (${releaseResp.status}): ${await releaseResp.text()}`);
  } else {
    release = await releaseResp.json();
    console.log(
      `[android-release] Found existing release '${release.name || tag}' (${release.assets?.length || 0} existing assets). Preserving all Windows assets.`
    );
  }

  const existingAssets = Array.isArray(release.assets) ? release.assets : [];
  let existingSha256SumsText = '';
  let existingManifestJson = null;

  const sumsAsset = existingAssets.find((a) => a?.name === 'SHA256SUMS.txt');
  if (sumsAsset?.url) {
    const sumsRes = await githubRequest(sumsAsset.url, token, {
      headers: { Accept: 'application/octet-stream' },
    });
    if (sumsRes.ok) {
      existingSha256SumsText = await sumsRes.text();
    }
  }

  const manifestAsset = existingAssets.find((a) => a?.name === 'ipflix-release.json');
  if (manifestAsset?.url) {
    const manifestRes = await githubRequest(manifestAsset.url, token, {
      headers: { Accept: 'application/octet-stream' },
    });
    if (manifestRes.ok) {
      try {
        existingManifestJson = JSON.parse(await manifestRes.text());
      } catch {
        existingManifestJson = null;
      }
    }
  }

  const plan = resolveAndroidUploadPlan({
    releaseDir,
    existingReleaseAssets: existingAssets,
    existingSha256SumsText,
    existingManifestJson,
    version,
    versionCode,
    channelVersions,
    channelVersionCodes,
    binaryAssets,
  });

  for (const oldAsset of plan.existingToReplace) {
    console.log(`[android-release] Removing previous '${oldAsset.name}' asset before re-upload...`);
    const delResp = await githubRequest(`${apiBase}/releases/assets/${oldAsset.id}`, token, {
      method: 'DELETE',
    });
    if (!delResp.ok) {
      throw new Error(`Failed to delete existing asset ${oldAsset.name} (${delResp.status}).`);
    }
  }

  const uploadBase = String(release.upload_url || '').replace(/\{[^}]*\}/g, '');
  if (!uploadBase) {
    throw new Error('Release upload_url missing from GitHub API response.');
  }

  for (const item of plan.uploadFiles) {
    console.log(`[android-release] Uploading ${item.name} (${item.size} bytes)...`);
    const buf = fs.readFileSync(item.fullPath);
    const upResp = await githubRequest(`${uploadBase}?name=${encodeURIComponent(item.name)}`, token, {
      method: 'POST',
      headers: {
        'Content-Type': item.contentType,
        'Content-Length': String(buf.length),
      },
      body: buf,
    });
    if (!upResp.ok) {
      throw new Error(`Failed to upload ${item.name} (${upResp.status}): ${await upResp.text()}`);
    }
  }

  console.log('[android-release] Android Phone & TV APKs published safely to ipflixstream/ipflix-releasess.');
  console.log(plan.mergedSumsText.trim());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    console.error(`[android-release] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
