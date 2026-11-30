export function foldTurkishToAscii(raw: string): string {
  return String(raw || '')
    .replace(/İ/g, 'I')
    .replace(/ı/g, 'i')
    .replace(/Ş/g, 'S')
    .replace(/ş/g, 's')
    .replace(/Ğ/g, 'G')
    .replace(/ğ/g, 'g')
    .replace(/Ü/g, 'U')
    .replace(/ü/g, 'u')
    .replace(/Ö/g, 'O')
    .replace(/ö/g, 'o')
    .replace(/Ç/g, 'C')
    .replace(/ç/g, 'c');
}

export function normalizeTitleForMatch(raw: string): string {
  return String(raw || '')
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripLeadingArticle(norm: string): string {
  return norm.replace(/^(the|a|an)\s+/i, '').trim();
}

export function extractStartYear(raw?: string | number | null): number | null {
  if (raw === undefined || raw === null) return null;
  const m = String(raw).match(/\b((?:19|20)\d{2})\b/);
  return m ? parseInt(m[1], 10) : null;
}

export function scorePosterCandidate(
  queryTitle: string,
  queryYear: number | null,
  candTitle: string,
  candYear: number | null
): number {
  const qNorm = normalizeTitleForMatch(queryTitle);
  const cNorm = normalizeTitleForMatch(candTitle);
  if (!qNorm || !cNorm) return 0;

  if (queryYear !== null && candYear !== null && Math.abs(queryYear - candYear) > 1) {
    return 0;
  }

  const qNoArt = stripLeadingArticle(qNorm);
  const cNoArt = stripLeadingArticle(cNorm);

  let titleScore = 0;
  if (qNorm === cNorm) {
    titleScore = 1.0;
  } else if (qNoArt && qNoArt === cNoArt) {
    titleScore = 0.97;
  } else {
    const qTokens = qNoArt.split(' ').filter(Boolean);
    const cTokens = cNoArt.split(' ').filter(Boolean);
    if (qTokens.length === 0 || cTokens.length === 0) return 0;

    const qSet = new Set(qTokens);
    const cSet = new Set(cTokens);
    let intersection = 0;
    for (const tok of qSet) {
      if (cSet.has(tok)) intersection += 1;
    }
    const union = new Set([...qTokens, ...cTokens]).size;
    const jaccard = union > 0 ? intersection / union : 0;
    const containment = intersection / Math.max(qTokens.length, 1);

    if (containment === 1 && Math.abs(cTokens.length - qTokens.length) <= 1 && qTokens.length >= 2) {
      titleScore = 0.88;
    } else {
      titleScore = jaccard;
    }
  }

  // Without a year, require near-exact title match to prevent false positives
  const minRequired = queryYear !== null ? 0.82 : 0.92;
  if (titleScore < minRequired) return 0;

  let finalScore = titleScore;
  if (queryYear !== null && candYear !== null) {
    if (queryYear === candYear) finalScore += 0.15;
    else if (Math.abs(queryYear - candYear) === 1) finalScore += 0.05;
  }
  return finalScore;
}

export function sanitizePosterImageUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.protocol === 'http:') parsed.protocol = 'https:';
    const host = parsed.hostname.toLowerCase();
    const allowedHost =
      host === 'images.metahub.space' ||
      host === 'static.tvmaze.com' ||
      host.endsWith('.media-amazon.com') ||
      host === 'ia.media-imdb.com' ||
      host === 'v3-cinemeta.strem.io';
    if (!allowedHost) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}
