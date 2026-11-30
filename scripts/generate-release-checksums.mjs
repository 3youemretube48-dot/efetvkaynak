import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergeSha256Sums, parseSha256SumsMap, RELEASE_OWNER, RELEASE_REPO } from './publish-android-release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

export function mergeWindowsReleaseManifest({
  existingManifest = null,
  version,
  versionCode,
  localChecksums = {},
  mergedChecksums = {},
}) {
  const base =
    existingManifest && typeof existingManifest === 'object' ? { ...existingManifest } : {};
  const existingChannelVersions =
    base.channelVersions && typeof base.channelVersions === 'object'
      ? { ...base.channelVersions }
      : {};
  const existingChannelCodes =
    base.channelVersionCodes && typeof base.channelVersionCodes === 'object'
      ? { ...base.channelVersionCodes }
      : {};

  const winExeName = Object.keys(localChecksums).find((name) => /\.exe$/i.test(name));
  const windowsSha256 =
    (winExeName ? localChecksums[winExeName] : undefined) || base.windowsSha256;

  return {
    version: base.version || version,
    versionCode: base.versionCode || versionCode,
    channelVersions: {
      ...existingChannelVersions,
      windows_electron: version,
    },
    channelVersionCodes: {
      ...existingChannelCodes,
      windows_electron: versionCode,
    },
    releaseDate: new Date().toISOString(),
    minimumSupportedVersion: base.minimumSupportedVersion || '1.0.0',
    mandatoryUpdate: Boolean(base.mandatoryUpdate),
    changelog:
      base.changelog ||
      `IPFLIX v${version} — Windows (NSIS Setup), Android Telefon ve Android TV dağıtım sürümü.`,
    ...(windowsSha256 ? { windowsSha256 } : {}),
    ...(base.androidApkSha256 ? { androidApkSha256: base.androidApkSha256 } : {}),
    ...(base.androidTvApkSha256 ? { androidTvApkSha256: base.androidTvApkSha256 } : {}),
    checksums: mergedChecksums,
  };
}

async function fetchExistingReleaseMetadata(tag, token) {
  if (!tag || !token) return { existingSumsText: '', existingManifest: null };
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'IPFLIX-Windows-Release-Checksums',
  };
  try {
    const relResp = await fetch(
      `https://api.github.com/repos/${RELEASE_OWNER}/${RELEASE_REPO}/releases/tags/${encodeURIComponent(tag)}`,
      { headers }
    );
    if (!relResp.ok) return { existingSumsText: '', existingManifest: null };
    const release = await relResp.json();
    const assets = Array.isArray(release.assets) ? release.assets : [];

    let existingSumsText = '';
    const sumsAsset = assets.find((a) => a?.name === 'SHA256SUMS.txt');
    if (sumsAsset?.url) {
      const r = await fetch(sumsAsset.url, {
        headers: { ...headers, Accept: 'application/octet-stream' },
      });
      if (r.ok) existingSumsText = await r.text();
    }

    // Recover individual *.apk.sha256 entries if SHA256SUMS.txt was missing or incomplete
    for (const apkShaName of ['IPFlix-Android-Phone.apk.sha256', 'IPFlix-Android-TV.apk.sha256']) {
      const a = assets.find((x) => x?.name === apkShaName);
      if (a?.url) {
        const r = await fetch(a.url, {
          headers: { ...headers, Accept: 'application/octet-stream' },
        });
        if (r.ok) {
          const txt = await r.text();
          if (txt.trim()) {
            existingSumsText = existingSumsText ? `${existingSumsText.trim()}\n${txt.trim()}\n` : `${txt.trim()}\n`;
          }
        }
      }
    }

    let existingManifest = null;
    const manifestAsset = assets.find((a) => a?.name === 'ipflix-release.json');
    if (manifestAsset?.url) {
      const r = await fetch(manifestAsset.url, {
        headers: { ...headers, Accept: 'application/octet-stream' },
      });
      if (r.ok) {
        try {
          existingManifest = JSON.parse(await r.text());
        } catch {
          existingManifest = null;
        }
      }
    }

    return { existingSumsText, existingManifest };
  } catch {
    return { existingSumsText: '', existingManifest: null };
  }
}

export async function runGenerateChecksums(rootDir = projectRoot) {
  const releaseDir = path.join(rootDir, 'release');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

  const version = String(pkg.version || '1.0.0').trim();
  const parts = version.split('.').map((n) => parseInt(n, 10) || 0);
  const versionCode = (parts[0] || 0) * 10000 + (parts[1] || 0) * 100 + (parts[2] || 0);

  if (!fs.existsSync(releaseDir)) {
    throw new Error(`Release directory missing: ${releaseDir}`);
  }

  const files = fs
    .readdirSync(releaseDir)
    .filter((f) => /\.(exe|apk)$/i.test(f))
    .sort();

  if (files.length === 0) {
    throw new Error(`No .exe or .apk artifacts found in ${releaseDir}`);
  }

  const localChecksums = {};
  for (const file of files) {
    const fullPath = path.join(releaseDir, file);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
    localChecksums[file] = hash;
    fs.writeFileSync(`${fullPath}.sha256`, `${hash}  ${file}\n`, 'utf8');
  }

  const releaseTag = String(process.env.RELEASE_TAG || '').trim();
  const token = String(process.env.PUBLIC_RELEASE_TOKEN || '').trim();
  const { existingSumsText, existingManifest } = await fetchExistingReleaseMetadata(releaseTag, token);

  const mergedSumsText = mergeSha256Sums(existingSumsText, localChecksums);
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), mergedSumsText, 'utf8');

  const mergedMap = Object.fromEntries(parseSha256SumsMap(mergedSumsText).entries());
  const manifest = mergeWindowsReleaseManifest({
    existingManifest,
    version,
    versionCode,
    localChecksums,
    mergedChecksums: mergedMap,
  });

  fs.writeFileSync(
    path.join(releaseDir, 'ipflix-release.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );

  console.log(
    `[release-checksums] Generated SHA256SUMS.txt and ipflix-release.json for ${files.length} local artifacts (total checksum entries: ${Object.keys(mergedMap).length}).`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runGenerateChecksums().catch((err) => {
    console.error(`[release-checksums] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
