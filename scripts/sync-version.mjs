import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAndroidReleaseTag } from './androidReleaseTag.mjs';

export { parseAndroidReleaseTag };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PACKAGE_JSON_PATH = path.join(ROOT_DIR, 'package.json');
const APP_VERSION_TS_PATH = path.join(ROOT_DIR, 'src', 'config', 'appVersion.ts');
const ANDROID_GRADLE_PATH = path.join(ROOT_DIR, 'android', 'app', 'build.gradle.kts');

export function parseSemver(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const versionCode = major * 10000 + minor * 100 + patch;
  return { version: `${major}.${minor}.${patch}`, versionCode };
}

function extractBraceBlock(source, headerRegex) {
  const match = source.match(headerRegex);
  if (!match || match.index === undefined) return null;
  const openBraceIndex = source.indexOf('{', match.index);
  if (openBraceIndex < 0) return null;

  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return {
          start: match.index,
          openBrace: openBraceIndex,
          end: i + 1,
          body: source.slice(openBraceIndex + 1, i),
          full: source.slice(match.index, i + 1),
        };
      }
    }
  }
  return null;
}

function readBlockVersion(blockBody) {
  if (!blockBody) return { versionName: null, versionCode: null };
  const verMatch = blockBody.match(/\bversionName\s*=\s*"([^"]+)"/);
  const codeMatch = blockBody.match(/\bversionCode\s*=\s*(\d+)/);
  return {
    versionName: verMatch ? verMatch[1].trim() : null,
    versionCode: codeMatch ? Number(codeMatch[1]) : null,
  };
}

export function readCurrentVersions(rootDir = ROOT_DIR) {
  const pkgPath = path.join(rootDir, 'package.json');
  const appVerPath = path.join(rootDir, 'src', 'config', 'appVersion.ts');
  const gradlePath = path.join(rootDir, 'android', 'app', 'build.gradle.kts');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const appVerSrc = fs.readFileSync(appVerPath, 'utf8');
  const verMatch = appVerSrc.match(/export const APP_VERSION = '([^']+)'/);
  const codeMatch = appVerSrc.match(/export const APP_VERSION_CODE = (\d+)/);

  const hasAndroidGradle = fs.existsSync(gradlePath);
  const androidGradleSrc = hasAndroidGradle ? fs.readFileSync(gradlePath, 'utf8') : '';

  const defaultConfigBlock = hasAndroidGradle
    ? extractBraceBlock(androidGradleSrc, /\bdefaultConfig\s*\{/)
    : null;
  const phoneBlock = hasAndroidGradle
    ? extractBraceBlock(androidGradleSrc, /\bcreate\("phone"\)\s*\{/)
    : null;
  const tvBlock = hasAndroidGradle
    ? extractBraceBlock(androidGradleSrc, /\bcreate\("tv"\)\s*\{/)
    : null;
  const playPhoneBlock = hasAndroidGradle
    ? extractBraceBlock(androidGradleSrc, /\bcreate\("playPhone"\)\s*\{/)
    : null;

  const defaultVer = readBlockVersion(defaultConfigBlock?.body || androidGradleSrc);
  const phoneExplicit = readBlockVersion(phoneBlock?.body || null);
  const tvExplicit = readBlockVersion(tvBlock?.body || null);
  const playPhoneExplicit = readBlockVersion(playPhoneBlock?.body || null);

  return {
    pkg,
    pkgVersion: String(pkg.version || '').trim(),
    appVersion: verMatch ? verMatch[1].trim() : null,
    appVersionCode: codeMatch ? Number(codeMatch[1]) : null,
    appVerSrc,
    hasAndroidGradle,
    androidGradleSrc,
    defaultConfigBlock,
    androidVersionName: defaultVer.versionName,
    androidVersionCode: defaultVer.versionCode,
    androidPhoneVersionName: phoneExplicit.versionName ?? defaultVer.versionName,
    androidPhoneVersionCode: phoneExplicit.versionCode ?? defaultVer.versionCode,
    androidTvVersionName: tvExplicit.versionName ?? defaultVer.versionName,
    androidTvVersionCode: tvExplicit.versionCode ?? defaultVer.versionCode,
    androidPlayPhoneVersionName: playPhoneExplicit.versionName ?? defaultVer.versionName,
    androidPlayPhoneVersionCode: playPhoneExplicit.versionCode ?? defaultVer.versionCode,
  };
}

export function readPlatformVersions(rootDir = ROOT_DIR) {
  const state = readCurrentVersions(rootDir);
  const parsedPkg = parseSemver(state.pkgVersion);
  return {
    windows: {
      version: parsedPkg ? parsedPkg.version : state.pkgVersion,
      versionCode: parsedPkg ? parsedPkg.versionCode : state.appVersionCode,
    },
    androidDefault: {
      version: state.androidVersionName,
      versionCode: state.androidVersionCode,
    },
    androidPhone: {
      version: state.androidPhoneVersionName,
      versionCode: state.androidPhoneVersionCode,
    },
    androidTv: {
      version: state.androidTvVersionName,
      versionCode: state.androidTvVersionCode,
    },
    androidPlayPhone: {
      version: state.androidPlayPhoneVersionName,
      versionCode: state.androidPlayPhoneVersionCode,
    },
  };
}

export function verifySynchronizedVersions(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const releaseTag = String(options.releaseTag ?? process.env.RELEASE_TAG ?? '').trim();
  const releasePlatform = String(options.releasePlatform ?? process.env.RELEASE_PLATFORM ?? '')
    .trim()
    .toLowerCase();

  const state = readCurrentVersions(rootDir);
  const parsedPkg = parseSemver(state.pkgVersion);
  if (!parsedPkg) {
    throw new Error(`[version:sync] Invalid SemVer in package.json: "${state.pkgVersion}"`);
  }
  if (state.appVersion !== parsedPkg.version) {
    throw new Error(
      `[version:sync] Version mismatch: package.json=${parsedPkg.version}, src/config/appVersion.ts=${state.appVersion}`
    );
  }
  if (state.appVersionCode !== parsedPkg.versionCode) {
    throw new Error(
      `[version:sync] Version code mismatch: expected ${parsedPkg.versionCode}, got ${state.appVersionCode}`
    );
  }

  let defaultAndroidParsed = parsedPkg;
  let phoneParsed = parsedPkg;
  let tvParsed = parsedPkg;
  let playPhoneParsed = parsedPkg;

  if (state.hasAndroidGradle) {
    defaultAndroidParsed = parseSemver(state.androidVersionName);
    if (!defaultAndroidParsed || state.androidVersionCode !== defaultAndroidParsed.versionCode) {
      throw new Error(
        `[version:sync] Invalid Android defaultConfig version/code: versionName=${state.androidVersionName}, versionCode=${state.androidVersionCode}`
      );
    }

    phoneParsed = parseSemver(state.androidPhoneVersionName);
    if (!phoneParsed || state.androidPhoneVersionCode !== phoneParsed.versionCode) {
      throw new Error(
        `[version:sync] Invalid Android Phone flavor version/code: versionName=${state.androidPhoneVersionName}, versionCode=${state.androidPhoneVersionCode}`
      );
    }
    if (phoneParsed.versionCode < defaultAndroidParsed.versionCode) {
      throw new Error(
        `[version:sync] Android Phone versionCode (${phoneParsed.versionCode}) cannot be lower than Android defaultConfig versionCode (${defaultAndroidParsed.versionCode}).`
      );
    }

    tvParsed = parseSemver(state.androidTvVersionName);
    if (!tvParsed || state.androidTvVersionCode !== tvParsed.versionCode) {
      throw new Error(
        `[version:sync] Invalid Android TV flavor version/code: versionName=${state.androidTvVersionName}, versionCode=${state.androidTvVersionCode}`
      );
    }
    if (tvParsed.versionCode < defaultAndroidParsed.versionCode) {
      throw new Error(
        `[version:sync] Android TV versionCode (${tvParsed.versionCode}) cannot be lower than Android defaultConfig versionCode (${defaultAndroidParsed.versionCode}).`
      );
    }

    playPhoneParsed = parseSemver(state.androidPlayPhoneVersionName);
    if (!playPhoneParsed || state.androidPlayPhoneVersionCode !== playPhoneParsed.versionCode) {
      throw new Error(
        `[version:sync] Invalid Google Play (playPhone) flavor version/code: versionName=${state.androidPlayPhoneVersionName}, versionCode=${state.androidPlayPhoneVersionCode}`
      );
    }
    if (playPhoneParsed.versionCode < defaultAndroidParsed.versionCode) {
      throw new Error(
        `[version:sync] Google Play (playPhone) versionCode (${playPhoneParsed.versionCode}) cannot be lower than Android defaultConfig versionCode (${defaultAndroidParsed.versionCode}).`
      );
    }
  }

  if (releaseTag) {
    if (releasePlatform === 'android') {
      const parsedTag = parseAndroidReleaseTag(releaseTag);
      if (!parsedTag) {
        throw new Error(`[version:sync] Invalid Android release tag "${releaseTag}".`);
      }
      const androidTarget = String(
        options.androidTarget ?? process.env.ANDROID_RELEASE_TARGET ?? ''
      )
        .trim()
        .toLowerCase();

      if (androidTarget && androidTarget !== 'phone' && androidTarget !== 'tv' && androidTarget !== 'all') {
        throw new Error(`[version:sync] Invalid Android release target "${androidTarget}".`);
      }
      if (parsedTag.channelHint === 'tv' && androidTarget && androidTarget !== 'tv') {
        throw new Error(
          `[version:sync] Android TV release tag "${releaseTag}" cannot be used with target "${androidTarget}".`
        );
      }
      if (parsedTag.channelHint === 'phone' && androidTarget && androidTarget !== 'phone') {
        throw new Error(
          `[version:sync] Android Phone release tag "${releaseTag}" cannot be used with target "${androidTarget}".`
        );
      }

      const effectiveTarget = androidTarget || parsedTag.channelHint || '';
      if (effectiveTarget === 'tv') {
        if (parsedTag.version !== tvParsed.version) {
          throw new Error(
            `[version:sync] Android TV release tag "${releaseTag}" does not match Android TV (${tvParsed.version}).`
          );
        }
      } else if (effectiveTarget === 'phone') {
        if (parsedTag.version !== phoneParsed.version) {
          throw new Error(
            `[version:sync] Android Phone release tag "${releaseTag}" does not match Android Phone (${phoneParsed.version}).`
          );
        }
      } else if (effectiveTarget === 'all') {
        if (parsedTag.version !== phoneParsed.version || parsedTag.version !== tvParsed.version) {
          throw new Error(
            `[version:sync] Android release tag "${releaseTag}" with target="all" requires both Android Phone (${phoneParsed.version}) and Android TV (${tvParsed.version}) to match.`
          );
        }
      } else if (parsedTag.version !== phoneParsed.version && parsedTag.version !== tvParsed.version) {
        throw new Error(
          `[version:sync] Android release tag "${releaseTag}" does not match Android Phone (${phoneParsed.version}) or Android TV (${tvParsed.version}).`
        );
      }
    } else {
      const parsedTag = parseSemver(releaseTag);
      if (!parsedTag) {
        throw new Error(`[version:sync] Invalid release tag "${releaseTag}".`);
      }
      if (parsedTag.version !== parsedPkg.version) {
        throw new Error(
          `[version:sync] Release tag "${releaseTag}" does not match package.json version "${parsedPkg.version}".`
        );
      }
    }
  }

  return {
    windows: { version: parsedPkg.version, versionCode: parsedPkg.versionCode },
    androidDefault: {
      version: defaultAndroidParsed.version,
      versionCode: defaultAndroidParsed.versionCode,
    },
    androidPhone: { version: phoneParsed.version, versionCode: phoneParsed.versionCode },
    androidTv: { version: tvParsed.version, versionCode: tvParsed.versionCode },
    androidPlayPhone: { version: playPhoneParsed.version, versionCode: playPhoneParsed.versionCode },
  };
}

function runCli() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const printJson = args.includes('--json');
  const isAndroidFlag = args.includes('--android');
  const targetArg = args.find((a) => !a.startsWith('-'));

  if (printJson) {
    console.log(JSON.stringify(readPlatformVersions(ROOT_DIR), null, 2));
    process.exit(0);
  }

  if (checkOnly) {
    try {
      const verified = verifySynchronizedVersions({
        releasePlatform: isAndroidFlag ? 'android' : process.env.RELEASE_PLATFORM,
      });
      console.log(
        `[version:sync] Verified v${verified.windows.version} (code ${verified.windows.versionCode}) across package.json, src/config/appVersion.ts, and android/app/build.gradle.kts | Windows: v${verified.windows.version} (${verified.windows.versionCode}) | Android Phone: v${verified.androidPhone.version} (${verified.androidPhone.versionCode}) | Android TV: v${verified.androidTv.version} (${verified.androidTv.versionCode}) | Google Play AAB (playPhone): v${verified.androidPlayPhone.version} (${verified.androidPlayPhone.versionCode})`
      );
      process.exit(0);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  const includeAndroidDefault = args.includes('--android-default');
  const state = readCurrentVersions();
  const nextRaw = targetArg || state.pkgVersion;
  const parsedNext = parseSemver(nextRaw);
  if (!parsedNext) {
    console.error(
      `[version:sync] Usage: node scripts/sync-version.mjs [--check | --json | --windows <major.minor.patch>]`
    );
    process.exit(1);
  }

  state.pkg.version = parsedNext.version;
  fs.writeFileSync(PACKAGE_JSON_PATH, `${JSON.stringify(state.pkg, null, 2)}\n`, 'utf8');

  const lockPath = path.join(ROOT_DIR, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.version = parsedNext.version;
    if (lock.packages && lock.packages['']) {
      lock.packages[''].version = parsedNext.version;
    }
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  }

  const nextAppVerSrc = state.appVerSrc
    .replace(/export const APP_VERSION = '[^']+';/, `export const APP_VERSION = '${parsedNext.version}';`)
    .replace(/export const APP_VERSION_CODE = \d+;/, `export const APP_VERSION_CODE = ${parsedNext.versionCode};`);
  fs.writeFileSync(APP_VERSION_TS_PATH, nextAppVerSrc, 'utf8');

  const nsiPath = path.join(ROOT_DIR, 'electron', 'installer.nsi');
  if (fs.existsSync(nsiPath)) {
    const nsiSrc = fs.readFileSync(nsiPath, 'utf8');
    const nextNsiSrc = nsiSrc.replace(
      /(!define\s+APP_VERSION\s+")[^"]+(")/,
      `$1${parsedNext.version}$2`
    );
    fs.writeFileSync(nsiPath, nextNsiSrc, 'utf8');
  }

  const winWorkflowPath = path.join(ROOT_DIR, '.github', 'workflows', 'release-windows.yml');
  if (fs.existsSync(winWorkflowPath)) {
    const wfSrc = fs.readFileSync(winWorkflowPath, 'utf8');
    const nextWfSrc = wfSrc
      .replace(/(e\.g\.\s*v)\d+\.\d+\.\d+/g, `$1${parsedNext.version}`)
      .replace(/(default:\s*')v\d+\.\d+\.\d+(')/g, `$1v${parsedNext.version}$2`);
    fs.writeFileSync(winWorkflowPath, nextWfSrc, 'utf8');
  }

  // Android Gradle versions (Phone 1.0.9 / TV 1.0.9) are NEVER modified during Windows version updates
  // unless --android-default is explicitly requested.
  if (includeAndroidDefault && state.hasAndroidGradle && state.defaultConfigBlock) {
    const updatedBlock = state.defaultConfigBlock.full
      .replace(/(\bversionCode\s*=\s*)\d+/, `$1${parsedNext.versionCode}`)
      .replace(/(\bversionName\s*=\s*)"[^"]+"/, `$1"${parsedNext.version}"`);
    const nextGradleSrc =
      state.androidGradleSrc.slice(0, state.defaultConfigBlock.start) +
      updatedBlock +
      state.androidGradleSrc.slice(state.defaultConfigBlock.end);
    fs.writeFileSync(ANDROID_GRADLE_PATH, nextGradleSrc, 'utf8');
  }

  console.log(
    `[version:sync] Synchronized Windows version v${parsedNext.version} (code ${parsedNext.versionCode}) in package.json, package-lock.json, src/config/appVersion.ts, electron/installer.nsi, and .github/workflows/release-windows.yml (Android Phone & TV preserved).`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
