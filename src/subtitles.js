// ============================================================================
// Clean TV — Automatic Subtitle Lookup ("LRCLIB for Movies & TV")
// Supports OpenSubtitles REST API v1 (OPENSUBTITLES_API_KEY) and
// SubDL API v1 (SUBDL_API_KEY) with zero-dependency ZIP extraction via
// Web DecompressionStream("deflate-raw").
// ============================================================================

const OPENSUBTITLES_BASE = "https://api.opensubtitles.com/api/v1";
const OPENSUBTITLES_UA = "CleanTV v1.0";
const SUBDL_BASE = "https://api.subdl.com/api/v1/subtitles";
const SUBDL_DL_BASE = "https://dl.subdl.com";

// In-memory JWT cache per Worker isolate (if OPENSUBTITLES_USERNAME/PASSWORD are set)
let cachedOsToken = "";
let cachedOsTokenExp = 0;

// Prefer streaming releases (Netflix, Disney+, Amazon, Hulu, Max, WEB-DL) so timing matches TV apps
const STREAMING_RELEASE_RX = /\b(?:web[-.]?dl|webrip|nf|netflix|dsnp|disney|amzn|amazon|hulu|hmax|max|atvp|pco?k|web)\b/i;

function scoreReleaseName(name = "") {
  const s = String(name || "");
  let score = 0;
  if (STREAMING_RELEASE_RX.test(s)) score += 30;
  if (/\b(?:1080p|2160p|4k|720p)\b/i.test(s)) score += 5;
  if (/\b(?:cam|ts|telesync|hdcam|workprint)\b/i.test(s)) score -= 40;
  return score;
}

// --- Minimal Zero-Dependency ZIP Extractor for SubDL .zip Archives ---
async function extractSubtitleFromZip(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  // Check if file is actually plain text SRT/VTT (not a ZIP)
  if (bytes.length >= 4 && !(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end
  let eocdOffset = -1;
  const minOff = Math.max(0, bytes.length - 65558);
  for (let i = bytes.length - 22; i >= minOff; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const entryCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  const candidates = [];
  for (let idx = 0; idx < entryCount && cdOffset + 46 <= bytes.length; idx++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(cdOffset + 10, true);
    const compressedSize = view.getUint32(cdOffset + 20, true);
    const fileNameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const nameBytes = bytes.subarray(cdOffset + 46, cdOffset + 46 + fileNameLen);
    const fileName = new TextDecoder("utf-8").decode(nameBytes);
    cdOffset += 46 + fileNameLen + extraLen + commentLen;

    if (/\.(?:srt|vtt)$/i.test(fileName) && !fileName.startsWith("__MACOSX/")) {
      candidates.push({ fileName, compressionMethod, compressedSize, localHeaderOffset });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => scoreReleaseName(b.fileName) - scoreReleaseName(a.fileName));
  const best = candidates[0];

  const lh = best.localHeaderOffset;
  if (lh + 30 > bytes.length || view.getUint32(lh, true) !== 0x04034b50) return null;
  const lhNameLen = view.getUint16(lh + 26, true);
  const lhExtraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const dataEnd = Math.min(bytes.length, dataStart + best.compressedSize);
  const compressedSlice = bytes.subarray(dataStart, dataEnd);

  if (best.compressionMethod === 0) {
    return new TextDecoder("utf-8", { fatal: false }).decode(compressedSlice);
  }
  if (best.compressionMethod === 8 && typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(compressedSlice);
    writer.close();
    const outBuf = await new Response(ds.readable).arrayBuffer();
    return new TextDecoder("utf-8", { fatal: false }).decode(outBuf);
  }
  return null;
}

// --- Provider 1: OpenSubtitles REST API v1 ---
async function getOpenSubtitlesJwt(env) {
  if (!env.OPENSUBTITLES_USERNAME || !env.OPENSUBTITLES_PASSWORD) return "";
  if (cachedOsToken && Date.now() < cachedOsTokenExp) return cachedOsToken;

  try {
    const res = await fetch(`${OPENSUBTITLES_BASE}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Api-Key": env.OPENSUBTITLES_API_KEY,
        "User-Agent": OPENSUBTITLES_UA,
      },
      body: JSON.stringify({
        username: env.OPENSUBTITLES_USERNAME,
        password: env.OPENSUBTITLES_PASSWORD,
      }),
    });
    if (!res.ok) return "";
    const data = await res.json();
    if (data && data.token) {
      cachedOsToken = data.token;
      cachedOsTokenExp = Date.now() + 20 * 60 * 60 * 1000; // 20h
      return cachedOsToken;
    }
  } catch {
    // Fall back to anonymous download
  }
  return "";
}

async function fetchFromOpenSubtitles(env, { title, season = 0, episode = 0, year = 0 }) {
  if (!env.OPENSUBTITLES_API_KEY) return null;

  const params = new URLSearchParams({
    query: title,
    languages: "en",
  });
  if (season > 0 && episode > 0) {
    params.set("type", "episode");
    params.set("season_number", String(season));
    params.set("episode_number", String(episode));
  } else {
    params.set("type", "movie");
    if (year > 1900) params.set("year", String(year));
  }

  const searchRes = await fetch(`${OPENSUBTITLES_BASE}/subtitles?${params.toString()}`, {
    headers: {
      "Accept": "application/json",
      "Api-Key": env.OPENSUBTITLES_API_KEY,
      "User-Agent": OPENSUBTITLES_UA,
    },
  });
  if (!searchRes.ok) return null;

  const searchData = await searchRes.json();
  const items = Array.isArray(searchData?.data) ? searchData.data : [];
  if (items.length === 0) return null;

  // Rank candidates: prefer streaming WEB-DL releases, non-machine-translated, high download count
  const ranked = items
    .map((item) => {
      const attrs = item?.attributes || {};
      const file = Array.isArray(attrs.files) ? attrs.files[0] : null;
      if (!file || !file.file_id) return null;
      let score = scoreReleaseName(attrs.release || file.file_name || "");
      if (attrs.machine_translated) score -= 25;
      if (attrs.ai_translated) score -= 10;
      if (attrs.from_trusted) score += 15;
      score += Math.min(20, Math.log10((Number(attrs.download_count) || 1) + 1) * 5);
      return {
        fileId: file.file_id,
        releaseName: attrs.release || file.file_name || title,
        score,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  const best = ranked[0];
  if (!best) return null;

  const token = await getOpenSubtitlesJwt(env);
  const dlHeaders = {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "Api-Key": env.OPENSUBTITLES_API_KEY,
    "User-Agent": OPENSUBTITLES_UA,
  };
  if (token) dlHeaders["Authorization"] = `Bearer ${token}`;

  const dlRes = await fetch(`${OPENSUBTITLES_BASE}/download`, {
    method: "POST",
    headers: dlHeaders,
    body: JSON.stringify({ file_id: best.fileId }),
  });
  if (!dlRes.ok) return null;

  const dlData = await dlRes.json();
  const link = dlData?.link;
  if (!link) return null;

  const srtRes = await fetch(link);
  if (!srtRes.ok) return null;
  const subtitleText = await srtRes.text();
  if (!subtitleText || subtitleText.length < 30) return null;

  return {
    provider: "opensubtitles",
    releaseName: best.releaseName,
    subtitleText,
  };
}

// --- Provider 2: SubDL API v1 ---
async function querySubDL(env, queryParams) {
  const params = new URLSearchParams({
    api_key: env.SUBDL_API_KEY,
    languages: "EN",
    ...queryParams,
  });
  const searchRes = await fetch(`${SUBDL_BASE}?${params.toString()}`, {
    headers: { "Accept": "application/json" },
  });
  if (!searchRes.ok) return [];
  const data = await searchRes.json();
  return Array.isArray(data?.subtitles) ? data.subtitles : [];
}

async function fetchFromSubDL(env, { title, season = 0, episode = 0, year = 0 }) {
  if (!env.SUBDL_API_KEY) return null;

  let subs = [];
  if (season > 0 && episode > 0) {
    subs = await querySubDL(env, {
      film_name: title,
      type: "tv",
      season_number: String(season),
      episode_number: String(episode),
    });
  } else {
    const q = { film_name: title, type: "movie" };
    if (year > 1900) q.year = String(year);
    subs = await querySubDL(env, q);
    // Fallback without type restriction (catches TV shows/episodes when season/episode weren't exposed)
    if (subs.length === 0) {
      subs = await querySubDL(env, { film_name: title });
    }
  }
  if (subs.length === 0) return null;

  const ranked = subs
    .filter((s) => s && typeof s.url === "string" && s.url.trim())
    .map((s) => ({
      url: s.url.startsWith("http") ? s.url : `${SUBDL_DL_BASE}${s.url.startsWith("/") ? "" : "/"}${s.url}`,
      releaseName: s.release_name || s.name || title,
      score: scoreReleaseName(s.release_name || s.name || ""),
    }))
    .sort((a, b) => b.score - a.score);

  const best = ranked[0];
  if (!best) return null;

  const sep = best.url.includes("?") ? "&" : "?";
  const zipRes = await fetch(`${best.url}${sep}api_key=${encodeURIComponent(env.SUBDL_API_KEY)}`);
  if (!zipRes.ok) return null;

  const buf = await zipRes.arrayBuffer();
  const subtitleText = await extractSubtitleFromZip(buf);
  if (!subtitleText || subtitleText.length < 30) return null;

  return {
    provider: "subdl",
    releaseName: best.releaseName,
    subtitleText,
  };
}

export function getSubtitleProvidersStatus(env) {
  return {
    opensubtitlesConfigured: Boolean(env.OPENSUBTITLES_API_KEY),
    subdlConfigured: Boolean(env.SUBDL_API_KEY),
    anyConfigured: Boolean(env.OPENSUBTITLES_API_KEY || env.SUBDL_API_KEY),
  };
}

export async function autoFetchSubtitleText(env, query) {
  const cleanTitle = String(query?.title || "").trim();
  if (!cleanTitle || cleanTitle.length < 2) return null;

  const opts = {
    title: cleanTitle,
    season: Math.max(0, Math.floor(Number(query?.season) || 0)),
    episode: Math.max(0, Math.floor(Number(query?.episode) || 0)),
    year: Math.max(0, Math.floor(Number(query?.year) || 0)),
  };

  // Try OpenSubtitles first (direct .srt), then SubDL (.zip extracted on-edge)
  if (env.OPENSUBTITLES_API_KEY) {
    try {
      const osRes = await fetchFromOpenSubtitles(env, opts);
      if (osRes) return osRes;
    } catch {
      // Fall through to SubDL
    }
  }

  if (env.SUBDL_API_KEY) {
    try {
      const subdlRes = await fetchFromSubDL(env, opts);
      if (subdlRes) return subdlRes;
    } catch {
      // Return null
    }
  }

  return null;
}
