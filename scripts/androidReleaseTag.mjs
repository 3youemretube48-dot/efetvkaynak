export function parseStrictSemver(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return {
    version: `${major}.${minor}.${patch}`,
    versionCode: major * 10000 + minor * 100 + patch,
  };
}

/**
 * Independent parser for Android release tags on 3youemretube48-dot/efetvkaynak.
 * Completely decoupled from Windows SemVer normalization in src/config/appVersion.ts.
 *
 * Accepted release tag formats:
 *   - vX.Y.Z-android        (generic Android tag; requires matching target/version)
 *   - vX.Y.Z-android-phone  (Phone-only channel)
 *   - vX.Y.Z-android-tv     (TV-only channel)
 *
 * Bare tags (e.g. v1.0.7) and Windows/unknown tags are always rejected.
 */
export function parseAndroidReleaseTag(raw) {
  const cleanTag = String(raw || '').trim();
  const match = cleanTag.match(/^v(\d+\.\d+\.\d+)-(android|android-phone|android-tv)$/i);
  if (!match) {
    return null;
  }

  const parsed = parseStrictSemver(match[1]);
  if (!parsed) {
    return null;
  }

  const suffix = match[2].toLowerCase();
  const channelHint =
    suffix === 'android-tv' ? 'tv' : suffix === 'android-phone' ? 'phone' : null;

  return {
    tag: `v${parsed.version}-${suffix}`,
    version: parsed.version,
    versionCode: parsed.versionCode,
    suffix,
    channelHint,
  };
}

/**
 * Resolves and validates Android workflow event inputs (`push` tag or `workflow_dispatch`)
 * into a canonical release tag + explicit target (`phone` | `tv` | `all`).
 * Rejects unrecognized tags or conflicting tag/target combinations before any build starts.
 */
export function resolveAndroidWorkflowDispatchOrPush({
  eventName,
  refName = '',
  inputTagName = '',
  inputTarget = '',
}) {
  const mode = String(eventName || '').trim().toLowerCase();
  let rawTag = '';
  let target = '';

  if (mode === 'workflow_dispatch') {
    rawTag = String(inputTagName || '').trim();
    target = String(inputTarget || '').trim().toLowerCase();
  } else {
    const cleanRef = String(refName || '').trim();
    let m;
    if ((m = cleanRef.match(/^android-v(\d+\.\d+\.\d+)(?:-android)?$/i))) {
      rawTag = `v${m[1]}-android`;
      target = 'phone';
    } else if ((m = cleanRef.match(/^android-v(\d+\.\d+\.\d+)-(?:android-phone|phone)$/i))) {
      rawTag = `v${m[1]}-android-phone`;
      target = 'phone';
    } else if ((m = cleanRef.match(/^android-v(\d+\.\d+\.\d+)-(?:android-tv|tv)$/i))) {
      rawTag = `v${m[1]}-android-tv`;
      target = 'tv';
    } else if ((m = cleanRef.match(/^android-tv-v(\d+\.\d+\.\d+)$/i))) {
      rawTag = `v${m[1]}-android-tv`;
      target = 'tv';
    } else {
      throw new Error(
        `Invalid or unsupported Android push tag "${cleanRef}". Expected android-vX.Y.Z, android-vX.Y.Z-android, android-vX.Y.Z-phone, or android-vX.Y.Z-tv / android-vX.Y.Z-android-tv.`
      );
    }
  }

  if (/^v\d+\.\d+\.\d+$/i.test(rawTag)) {
    throw new Error(
      `Bare tag "${rawTag}" is reserved for Windows releases. Use an Android-specific tag such as ${rawTag}-android.`
    );
  }

  const parsedTag = parseAndroidReleaseTag(rawTag);
  if (!parsedTag) {
    throw new Error(
      `Invalid Android release tag "${rawTag}". Expected format v1.0.8-android, v1.0.8-android-phone, or v1.0.8-android-tv.`
    );
  }

  if (target !== 'phone' && target !== 'tv' && target !== 'all') {
    throw new Error(`Invalid Android target "${target}". Expected phone, tv, or all.`);
  }

  if (parsedTag.channelHint === 'tv' && target !== 'tv') {
    throw new Error(
      `Android TV release tag "${parsedTag.tag}" requires target="tv" (got "${target}").`
    );
  }

  if (parsedTag.channelHint === 'phone' && target !== 'phone') {
    throw new Error(
      `Android Phone release tag "${parsedTag.tag}" requires target="phone" (got "${target}").`
    );
  }

  return {
    ...parsedTag,
    target,
  };
}
