// ============================================================================
// Clean TV — AngelFin Community Registry Connector (CC-BY-4.0)
// Queries https://angelfin.media/api/registry/v1 for community-maintained
// movie & TV episode filters (both video blackouts/skips AND profanity mutes).
// Public read access requires no API key; optional ANGELFIN_API_TOKEN supported.
// ============================================================================

import { normalizeComparableText, sanitizeAndDedupeCues } from "./filters.js";

const DEFAULT_ANGELFIN_BASE = "https://angelfin.media/api/registry/v1";
const ANGELFIN_UA = "CleanTV/1.2 (+https://clean-tv.tvstandselect.workers.dev)";

function getBaseUrl(env) {
  return String(env?.ANGELFIN_BASE_URL || DEFAULT_ANGELFIN_BASE).replace(/\/+$/, "");
}

function buildHeaders(env) {
  const headers = {
    "Accept": "application/json",
    "User-Agent": ANGELFIN_UA,
  };
  if (env?.ANGELFIN_API_TOKEN) {
    headers["Authorization"] = `Bearer ${env.ANGELFIN_API_TOKEN}`;
  }
  return headers;
}

function mapAngelFinCategory(rawCategory, subcategory = "", label = "") {
  const c = String(rawCategory || "").toLowerCase();
  const extra = `${subcategory || ""} ${label || ""}`.toLowerCase();
  if (c === "language" || c === "profanity") return "language";
  if (c === "sexnudity" || c === "nudity" || c === "sex") return "immodesty";
  if (c === "violence" || c === "gore") return "violence";
  if (c === "substances" || c === "substance" || c === "drugs") return "substance";
  if (c === "scary" || /scary|horror|fright|jump.?scare|monster/.test(extra)) return "scary";
  if (/nudit|immodest|sensual|kiss|bath|lingerie|sex/.test(extra)) return "immodesty";
  if (/blood|kill|fight|violen|gore|stab|shoot/.test(extra)) return "violence";
  if (/swear|profan|curse|f-word|slur/.test(extra)) return "language";
  return "custom";
}

function mapAngelFinSeverity(sev) {
  const n = Number(sev);
  if (Number.isFinite(n)) {
    if (n <= 2) return "mild";
    if (n >= 4) return "severe";
    return "moderate";
  }
  const s = String(sev || "").toLowerCase();
  if (s === "mild" || s === "low") return "mild";
  if (s === "severe" || s === "high") return "severe";
  return "moderate";
}

function mapAngelFinAction(recommendedAction, category) {
  const a = String(recommendedAction || "").toLowerCase();
  if (a === "mute") return "mute";
  if (a === "blackout") return "blackout";
  if (a === "skip" || a === "cut" || a === "both") {
    return category === "language" ? "mute" : "both";
  }
  return category === "language" ? "mute" : "both";
}

function convertAngelFinEntriesToCues(entries, filterId) {
  if (!Array.isArray(entries)) return [];
  const raw = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== "object") continue;
    const startMs = Math.max(0, Math.round(Number(e.startMs)));
    const endMs = Math.round(Number(e.endMs));
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;

    const category = mapAngelFinCategory(e.category, e.subcategory, e.label);
    const action = mapAngelFinAction(e.recommendedAction, category);
    const severity = mapAngelFinSeverity(e.severity);
    const label = String(e.label || e.subcategory || category).trim().slice(0, 80);

    raw.push({
      id: `sub_af_${filterId.slice(-6)}_${i}_${startMs}`,
      action,
      category,
      severity,
      startMs,
      endMs,
      label,
      note: "AngelFin Community (CC-BY-4.0)",
      source: "subtitle-exact",
      calibrated: true,
      aiMissCount: 0,
    });
  }
  return sanitizeAndDedupeCues(raw);
}

function scoreWorkMatch(item, queryNorm, wantSeries, year, durationMs) {
  const itemTitleNorm = normalizeComparableText(item?.work?.title || "");
  if (!itemTitleNorm) return -100;

  let score = 0;
  if (itemTitleNorm === queryNorm) score += 100;
  else if (itemTitleNorm.startsWith(queryNorm) || queryNorm.startsWith(itemTitleNorm)) score += 60;
  else if (itemTitleNorm.includes(queryNorm) || queryNorm.includes(itemTitleNorm)) score += 35;
  else {
    // Word overlap check
    const qWords = new Set(queryNorm.split(" ").filter((w) => w.length > 2));
    const tWords = itemTitleNorm.split(" ").filter((w) => w.length > 2);
    const overlap = tWords.filter((w) => qWords.has(w)).length;
    if (overlap === 0) return -50;
    score += overlap * 15;
  }

  const isSeries = String(item?.mediaType || "").toLowerCase() === "series";
  if (wantSeries && isSeries) score += 25;
  if (!wantSeries && !isSeries) score += 20;

  if (year > 1900 && Number(item?.work?.year) === year) score += 20;

  // Prefer matching runtime for movie editions
  const edRuntime = Number(item?.edition?.runtimeMs) || 0;
  if (!isSeries && durationMs > 60000 && edRuntime > 60000) {
    const diffMs = Math.abs(edRuntime - durationMs);
    if (diffMs <= 15000) score += 30;
    else if (diffMs <= 60000) score += 15;
    else if (diffMs > 300000) score -= 20;
  }

  const totalCounts = (Number(item?.counts?.mute) || 0) + (Number(item?.counts?.skip) || 0);
  if (totalCounts > 0) score += Math.min(15, Math.log10(totalCounts + 1) * 5);
  return score;
}

export async function searchAngelFinCatalog(env, query, limit = 15) {
  const q = String(query || "").trim();
  const base = getBaseUrl(env);
  const params = new URLSearchParams({ pageSize: String(Math.min(25, Math.max(1, limit))) });
  if (q) params.set("q", q);

  const res = await fetch(`${base}/filters?${params.toString()}`, {
    headers: buildHeaders(env),
  });
  if (!res.ok) return { items: [], total: 0 };
  const data = await res.json();
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: Number(data?.total) || 0,
  };
}

export async function fetchAngelFinFilter(env, { title, seriesName = "", season = 0, episode = 0, year = 0, durationMs = 0 }) {
  const cleanTitle = String(title || "").trim();
  const cleanSeries = String(seriesName || "").trim();
  if (!cleanTitle && !cleanSeries) return null;

  const wantSeries = season > 0 || episode > 0 || Boolean(cleanSeries);
  const searchQueries = [];
  if (cleanSeries) searchQueries.push(cleanSeries);
  if (cleanTitle && cleanTitle.toLowerCase() !== cleanSeries.toLowerCase()) searchQueries.push(cleanTitle);

  let bestItem = null;
  let bestScore = 25; // Minimum threshold so unrelated titles never false-match

  for (const q of searchQueries) {
    const queryNorm = normalizeComparableText(q);
    if (!queryNorm) continue;
    const { items } = await searchAngelFinCatalog(env, q, 15);
    for (const item of items) {
      if (!item?.filterId || !item?.latestRevisionId) continue;
      const sc = scoreWorkMatch(item, queryNorm, wantSeries, year, durationMs);
      if (sc > bestScore) {
        bestScore = sc;
        bestItem = item;
      }
    }
    if (bestScore >= 100) break;
  }

  if (!bestItem) return null;

  const base = getBaseUrl(env);
  const revUrl = `${base}/filters/${encodeURIComponent(bestItem.filterId)}/revisions/${encodeURIComponent(bestItem.latestRevisionId)}`;
  const revRes = await fetch(revUrl, { headers: buildHeaders(env) });
  if (!revRes.ok) return null;

  const envelope = await revRes.json();
  // Spec PLG-054: Never use a REVOKED revision
  if (String(envelope?.status || "").toUpperCase() === "REVOKED") return null;

  const doc = envelope?.document || envelope;
  if (!doc || typeof doc !== "object") return null;

  let entries = [];
  let matchedEpisode = null;

  if (Array.isArray(doc.episodes) && doc.episodes.length > 0) {
    const normEpTitle = normalizeComparableText(cleanTitle);

    // 1. Exact season + episode match
    if (season > 0 && episode > 0) {
      matchedEpisode = doc.episodes.find(
        (ep) => Number(ep?.seasonNumber) === season && Number(ep?.episodeNumber) === episode
      );
    }

    // 2. Episode title match (crucial for Plex which sends episode title + series name!)
    if (!matchedEpisode && normEpTitle) {
      matchedEpisode = doc.episodes.find((ep) => {
        const t = normalizeComparableText(ep?.episodeTitle || "");
        return t && (t === normEpTitle || t.includes(normEpTitle) || normEpTitle.includes(t));
      });
    }

    // 3. Runtime proximity fallback when episode number wasn't provided
    if (!matchedEpisode && durationMs > 60000) {
      let closest = null;
      let minDiff = 15000; // Within 15s
      for (const ep of doc.episodes) {
        const rt = Number(ep?.edition?.runtimeMs) || 0;
        if (rt > 0 && Math.abs(rt - durationMs) < minDiff) {
          minDiff = Math.abs(rt - durationMs);
          closest = ep;
        }
      }
      matchedEpisode = closest;
    }

    if (!matchedEpisode) return null;
    entries = Array.isArray(matchedEpisode.entries) ? matchedEpisode.entries : [];
  } else {
    entries = Array.isArray(doc.entries) ? doc.entries : [];
  }

  const cues = convertAngelFinEntriesToCues(entries, bestItem.filterId);
  const workTitle = doc?.work?.title || bestItem?.work?.title || cleanTitle;
  const matchedLabel = matchedEpisode
    ? `${workTitle} S${String(matchedEpisode.seasonNumber || 0).padStart(2, "0")}E${String(matchedEpisode.episodeNumber || 0).padStart(2, "0")}${matchedEpisode.episodeTitle ? ` — ${matchedEpisode.episodeTitle}` : ""}`
    : `${workTitle}${doc?.work?.year ? ` (${doc.work.year})` : ""}`;

  return {
    provider: "angelfin",
    filterId: bestItem.filterId,
    revisionId: bestItem.latestRevisionId,
    matchedLabel,
    workTitle,
    year: Number(doc?.work?.year) || 0,
    season: Number(matchedEpisode?.seasonNumber) || season,
    episode: Number(matchedEpisode?.episodeNumber) || episode,
    runtimeMs: Number(matchedEpisode?.edition?.runtimeMs || doc?.edition?.runtimeMs) || 0,
    license: doc?.meta?.license || "CC-BY-4.0",
    cues,
  };
}
