// ============================================================================
// Clean TV (Part of Clean Suite) — Cloudflare Worker Backend
// Shared Movie/Episode Filter Cue Database (D1), Workers AI Whisper Audio
// Auto-Scan, Non-DRM Vision Frame Scan, Gemini Subtitle/Scene Filter Builder,
// PIN-Locked Parent Controls, and Android TV Live Companion & Remote Sync.
// ============================================================================

import {
  DEFAULT_PARENT_SETTINGS,
  MAX_AI_SCAN_ATTEMPTS,
  SOURCE_PRIORITY,
  extractBlockedCuesFromWhisper,
  extractMuteCuesFromSubtitles,
  isAiLockedSource,
  normalizeComparableText,
  normalizeMediaKey,
  parseFilterFileAuto,
  sanitizeAndDedupeCues,
  sanitizeParentSettings,
} from "./filters.js";
import {
  autoFetchSubtitleText,
  getSubtitleProvidersStatus,
} from "./subtitles.js";
import {
  fetchAngelFinFilter,
  searchAngelFinCatalog,
} from "./angelfin.js";
// Removable Audio Auto-Sync module (delete import + /api/audio-sync route to remove)
import { handleAudioSyncRequest } from "./audio-sync.js";
import { submitStudioBugReport } from "./studio-lib.js";

const MAX_JSON_BODY_BYTES = 262144;     // 256 KB (handles full movie cue lists)
const MAX_SUBTITLE_BODY_BYTES = 1048576; // 1 MB (.srt / .vtt files)
const MAX_AUDIO_BODY_BYTES = 1600000;    // 1.6 MB (16kHz mono WAV clip)
const MAX_FRAME_BODY_BYTES = 600000;     // 600 KB (downscaled JPEG frame)
const PARENT_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

const STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "manifest-src 'self'",
  "media-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const ALLOWED_PWA_ICONS = new Set([
  "/icons/icon-192.png",
  "/icons/icon-192-maskable.png",
  "/icons/icon-512.png",
  "/icons/icon-512-maskable.png",
  "/icons/logo-tv.png",
  "/icons/logo-suite.png",
]);
const BLOCKED_MEDIA_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif|tiff?|heic|mp4|webm|mov|m4v|mp3|wav|ogg|pdf)$/i;

const ALLOWED_ORIGINS = new Set([
  "https://clean-tv.tvstandselect.workers.dev",
  "https://clean-studio.tvstandselect.workers.dev",
]);

function isAllowedOrigin(origin) {
  if (!origin) return true; // Native Android TV app sends no browser Origin header
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin);
}

function applySecurityHeaders(headers, request = null) {
  headers.set("Content-Security-Policy", STRICT_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Permissions-Policy", "camera=(), microphone=(self), geolocation=()");
  if (request) {
    const origin = request.headers.get("Origin") || "";
    headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Device-Token");
    headers.set("Vary", "Origin");
    if (origin && isAllowedOrigin(origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
    }
  }
  return headers;
}

function jsonResponse(payload, status = 200, request = null) {
  const headers = applySecurityHeaders(
    new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    }),
    request
  );
  return new Response(JSON.stringify(payload), { status, headers });
}

async function readBoundedText(request, maxBytes) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > maxBytes) return null;
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function readBoundedJson(request, maxBytes) {
  const raw = await readBoundedText(request, maxBytes);
  if (raw === null) {
    throw Object.assign(new Error("Payload too large"), { status: 413 });
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

// ============================================================================
// Web Crypto Parent PIN Auth & Signed Sessions (Matches Clean AI)
// ============================================================================

function toBase64Url(bytes) {
  let binary = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function verifySecretConstantTime(provided, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(provided || ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(expected || ""))),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function getSigningKey(env) {
  const seed = env.SESSION_SECRET || `${env.PARENT_PIN || "dev-pin"}:${env.GEMINI_API_KEY || "clean-tv"}`;
  const keyMat = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`clean-tv:${seed}`));
  return crypto.subtle.importKey("raw", keyMat, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function createParentToken(env) {
  const key = await getSigningKey(env);
  const payload = { role: "parent", exp: Date.now() + PARENT_SESSION_TTL_MS };
  const bodyB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(bodyB64));
  return `${bodyB64}.${toBase64Url(new Uint8Array(sig))}`;
}

async function verifyParentToken(request, env) {
  // If PARENT_PIN is not configured yet, allow setup mode with a warning flag
  if (!env.PARENT_PIN) return { ok: true, devMode: true };

  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token || !token.includes(".")) return { ok: false };

  const [bodyB64, sigB64] = token.split(".");
  try {
    const key = await getSigningKey(env);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(sigB64),
      new TextEncoder().encode(bodyB64)
    );
    if (!valid) return { ok: false };
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(bodyB64)));
    if (!payload || payload.role !== "parent" || Number(payload.exp) < Date.now()) {
      return { ok: false };
    }
    return { ok: true, devMode: false };
  } catch {
    return { ok: false };
  }
}

// ============================================================================
// Database Row Mappers & Helpers
// ============================================================================

function rowToFilterRecord(row) {
  if (!row) return null;
  let cues = [];
  try {
    cues = sanitizeAndDedupeCues(JSON.parse(row.cues_json || "[]"));
  } catch {
    cues = [];
  }
  const allAiVerified = cues.length > 0
    ? cues.every((c) => isAiLockedSource(c.source) || (Number(c.aiMissCount) || 0) >= MAX_AI_SCAN_ATTEMPTS)
    : Boolean(row.calibrated);

  return {
    mediaKey: row.media_key,
    title: row.title || "Untitled",
    mediaType: row.media_type || "movie",
    seriesName: row.series_name || "",
    season: Number(row.season) || 0,
    episode: Number(row.episode) || 0,
    year: Number(row.year) || 0,
    durationMs: Number(row.duration_ms) || 0,
    calibrated: Boolean(row.calibrated),
    allAiVerified,
    updatedAt: Number(row.updated_at) || 0,
    revision: Number(row.revision) || 1,
    cues,
  };
}

async function loadParentSettings(env) {
  if (!env.DB) return DEFAULT_PARENT_SETTINGS;
  try {
    const row = await env.DB.prepare("SELECT settings_json FROM parent_settings WHERE id = 1").first();
    if (!row || !row.settings_json) return DEFAULT_PARENT_SETTINGS;
    return sanitizeParentSettings(JSON.parse(row.settings_json));
  } catch {
    return DEFAULT_PARENT_SETTINGS;
  }
}

function generatePairingCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

function generateDeviceToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

// ============================================================================
// Route Handlers — Filter Database
// ============================================================================

async function autoFetchAndStoreFilter(env, { mediaKey, title, seriesName = "", season = 0, episode = 0, year = 0, durationMs = 0, saveToDb = true, useAngelFin = true, useSubtitles = true }) {
  const settings = await loadParentSettings(env);
  const providersUsed = [];
  let releaseName = "";
  let totalBlocks = 0;
  let combinedCues = [];

  // 1. AngelFin Community Registry (1,770+ movies & TV series — BOTH video blackouts & audio mutes!)
  if (useAngelFin && settings.autoScan?.autoAngelFinLookupEnabled !== false) {
    try {
      const af = await fetchAngelFinFilter(env, {
        title,
        seriesName,
        season,
        episode,
        year,
        durationMs,
      });
      if (af && af.cues.length > 0) {
        providersUsed.push("angelfin");
        releaseName = af.matchedLabel;
        combinedCues = [...combinedCues, ...af.cues];
      }
    } catch (err) {
      console.error(JSON.stringify({ event: "angelfin_fetch_error", error: err instanceof Error ? err.message : String(err) }));
    }
  }

  // 2. SubDL / OpenSubtitles (auto profanity mutes if AngelFin didn't match OR had no language cues)
  const hasLanguageCues = combinedCues.some((c) => c.category === "language");
  if (useSubtitles && (!providersUsed.length || !hasLanguageCues) && getSubtitleProvidersStatus(env).anyConfigured) {
    try {
      const fetched = await autoFetchSubtitleText(env, {
        title: seriesName && (season > 0 || episode > 0) ? seriesName : title,
        season,
        episode,
        year,
      });
      if (fetched) {
        const parsed = extractMuteCuesFromSubtitles(fetched.subtitleText, settings.customBlockedWords);
        providersUsed.push(fetched.provider);
        if (!releaseName) releaseName = fetched.releaseName;
        totalBlocks = parsed.totalBlocks;
        combinedCues = [...combinedCues, ...parsed.cues];
      }
    } catch (err) {
      console.error(JSON.stringify({ event: "subtitle_fetch_error", error: err instanceof Error ? err.message : String(err) }));
    }
  }

  if (providersUsed.length === 0) return null;

  const dedupedCues = sanitizeAndDedupeCues(combinedCues);
  const mediaType = season > 0 || episode > 0 || seriesName ? "episode" : "movie";
  const finalKey = normalizeMediaKey(mediaKey, title, season, episode, mediaType);
  const now = Date.now();
  const providerLabel = providersUsed.join("+");

  if (saveToDb && env.DB && finalKey) {
    const existing = await env.DB.prepare("SELECT * FROM tv_filters WHERE media_key = ?").bind(finalKey).first();
    const existingRec = rowToFilterRecord(existing);
    const mergedCues = existingRec
      ? sanitizeAndDedupeCues([...existingRec.cues, ...dedupedCues])
      : dedupedCues;
    const nextRevision = (Number(existing?.revision) || 0) + 1;

    await env.DB.prepare(
      `INSERT INTO tv_filters (media_key, title, media_type, series_name, season, episode, year, duration_ms, calibrated, all_ai_verified, cues_json, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
       ON CONFLICT(media_key) DO UPDATE SET
         title = excluded.title,
         series_name = CASE WHEN excluded.series_name != '' THEN excluded.series_name ELSE tv_filters.series_name END,
         calibrated = 1,
         cues_json = excluded.cues_json,
         updated_at = excluded.updated_at,
         revision = tv_filters.revision + 1`
    )
      .bind(
        finalKey,
        title || existingRec?.title || finalKey,
        mediaType,
        seriesName || existingRec?.seriesName || "",
        season,
        episode,
        year,
        durationMs || existingRec?.durationMs || 0,
        JSON.stringify(mergedCues),
        now,
        nextRevision
      )
      .run();

    console.log(JSON.stringify({
      event: "tv_filter_autofetched",
      provider: providerLabel,
      mediaKey: finalKey,
      releaseName,
      totalBlocks,
      cueCount: mergedCues.length,
    }));

    return {
      provider: providerLabel,
      releaseName,
      totalBlocks,
      record: {
        mediaKey: finalKey,
        title: title || existingRec?.title || finalKey,
        mediaType,
        seriesName: seriesName || existingRec?.seriesName || "",
        season,
        episode,
        year,
        durationMs: durationMs || existingRec?.durationMs || 0,
        calibrated: true,
        allAiVerified: true,
        updatedAt: now,
        revision: nextRevision,
        cues: mergedCues,
      },
    };
  }

  return {
    provider: providerLabel,
    releaseName,
    totalBlocks,
    cues: dedupedCues,
    record: null,
  };
}

async function handleGetFilter(url, env, request) {
  const rawKey = url.searchParams.get("key") || "";
  const rawTitle = url.searchParams.get("title") || "";
  const rawSeries = url.searchParams.get("series") || "";
  const season = Number(url.searchParams.get("season") || 0);
  const episode = Number(url.searchParams.get("episode") || 0);
  const year = Number(url.searchParams.get("year") || 0);
  const durationMs = Number(url.searchParams.get("durationMs") || 0);
  const allowAutoFetch = url.searchParams.get("autoFetch") === "1";

  const mediaKey = normalizeMediaKey(rawKey, rawTitle, season, episode, season > 0 || episode > 0 ? "episode" : "movie");
  if (!mediaKey) {
    return jsonResponse({ ok: false, error: "Missing key or title parameter" }, 400, request);
  }

  let row = await env.DB.prepare("SELECT * FROM tv_filters WHERE media_key = ?").bind(mediaKey).first();

  // Fuzzy title fallback if Android TV MediaSession title slightly differs (e.g., year omitted)
  if (!row && rawTitle) {
    const normTitle = normalizeComparableText(rawTitle);
    if (normTitle.length >= 2) {
      if (season > 0 && episode > 0) {
        row = await env.DB.prepare(
          "SELECT * FROM tv_filters WHERE season = ? AND episode = ? AND LOWER(title) LIKE ? ORDER BY calibrated DESC, updated_at DESC LIMIT 1"
        )
          .bind(season, episode, `%${normTitle}%`)
          .first();
      }
      if (!row) {
        row = await env.DB.prepare(
          "SELECT * FROM tv_filters WHERE LOWER(title) LIKE ? OR media_key LIKE ? ORDER BY calibrated DESC, updated_at DESC LIMIT 1"
        )
          .bind(`%${normTitle}%`, `%${normTitle}%`)
          .first();
      }
    }
  }

  // Automatic lookup (AngelFin Community Registry + SubDL / OpenSubtitles) when title isn't in D1 yet!
  if (!row && allowAutoFetch && (rawTitle || rawSeries)) {
    const settings = await loadParentSettings(env);
    const useAngelFin = settings.autoScan?.autoAngelFinLookupEnabled !== false;
    const useSubtitles = settings.autoScan?.autoSubtitleLookupEnabled !== false && getSubtitleProvidersStatus(env).anyConfigured;
    if (useAngelFin || useSubtitles) {
      const auto = await autoFetchAndStoreFilter(env, {
        mediaKey,
        title: rawTitle || rawSeries,
        seriesName: rawSeries,
        season,
        episode,
        year,
        durationMs,
        saveToDb: true,
        useAngelFin,
        useSubtitles,
      });
      if (auto && auto.record) {
        return jsonResponse({
          ok: true,
          found: true,
          autoFetched: true,
          provider: auto.provider,
          releaseName: auto.releaseName,
          record: auto.record,
        }, 200, request);
      }
    }
  }

  if (!row) {
    return jsonResponse({ ok: true, found: false, mediaKey, record: null }, 200, request);
  }

  return jsonResponse({ ok: true, found: true, record: rowToFilterRecord(row) }, 200, request);
}

async function handleAutoFetchSubtitles(request, env) {
  const body = await readBoundedJson(request, 8192);
  const title = String(body?.title || "").trim().slice(0, 160);
  const seriesName = String(body?.seriesName || "").trim().slice(0, 140);
  if (!title && !seriesName) {
    return jsonResponse({ ok: false, error: "Enter a movie or show title" }, 400, request);
  }

  const season = Math.max(0, Math.min(99, Math.floor(Number(body?.season) || 0)));
  const episode = Math.max(0, Math.min(999, Math.floor(Number(body?.episode) || 0)));
  const year = Math.max(0, Math.min(2100, Math.floor(Number(body?.year) || 0)));
  const durationMs = Math.max(0, Math.round(Number(body?.durationMs) || 0));
  const saveToDb = Boolean(body?.saveToDb);
  const mode = String(body?.mode || "all"); // "all" | "angelfin" | "subtitles"

  const useAngelFin = mode === "all" || mode === "angelfin";
  const useSubtitles = mode === "all" || mode === "subtitles";

  if (mode === "subtitles" && !getSubtitleProvidersStatus(env).anyConfigured) {
    return jsonResponse({
      ok: false,
      error: "No subtitle API key configured yet. Add SUBDL_API_KEY or OPENSUBTITLES_API_KEY in Cloudflare Worker Secrets.",
    }, 503, request);
  }

  const auto = await autoFetchAndStoreFilter(env, {
    mediaKey: String(body?.mediaKey || ""),
    title: title || seriesName,
    seriesName,
    season,
    episode,
    year,
    durationMs,
    saveToDb,
    useAngelFin,
    useSubtitles,
  });

  if (!auto) {
    return jsonResponse({
      ok: false,
      error: `No AngelFin or subtitle match found for "${title || seriesName}"${season > 0 ? ` S${season}E${episode}` : ""}. Try adjusting the title or uploading an .srt/.edl/.mcf file.`,
    }, 404, request);
  }

  const cues = auto.record ? auto.record.cues : (auto.cues || []);
  return jsonResponse({
    ok: true,
    provider: auto.provider,
    releaseName: auto.releaseName,
    totalBlocks: auto.totalBlocks,
    cueCount: cues.length,
    cues,
    record: auto.record,
  }, 200, request);
}

async function handleSearchAngelFin(url, env, request) {
  const q = String(url.searchParams.get("q") || "").trim().slice(0, 100);
  const limit = Math.min(25, Math.max(1, Number(url.searchParams.get("limit") || 12)));
  const data = await searchAngelFinCatalog(env, q, limit);
  return jsonResponse({ ok: true, total: data.total, items: data.items }, 200, request);
}

async function handleSearchFilters(url, env, request) {
  const q = String(url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 100);
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") || 25)));

  let rows;
  if (q) {
    const like = `%${q}%`;
    const res = await env.DB.prepare(
      "SELECT * FROM tv_filters WHERE LOWER(title) LIKE ? OR LOWER(series_name) LIKE ? OR media_key LIKE ? ORDER BY updated_at DESC LIMIT ?"
    )
      .bind(like, like, like, limit)
      .all();
    rows = res?.results || [];
  } else {
    const res = await env.DB.prepare(
      "SELECT * FROM tv_filters ORDER BY updated_at DESC LIMIT ?"
    )
      .bind(limit)
      .all();
    rows = res?.results || [];
  }

  return jsonResponse({
    ok: true,
    items: rows.map(rowToFilterRecord),
  }, 200, request);
}

async function handleFilterStats(env, request) {
  const stats = await env.DB.prepare(
    "SELECT COUNT(*) AS totalTitles, SUM(CASE WHEN calibrated = 1 THEN 1 ELSE 0 END) AS calibratedTitles, SUM(CASE WHEN all_ai_verified = 1 THEN 1 ELSE 0 END) AS aiVerifiedTitles FROM tv_filters"
  ).first();

  return jsonResponse({
    ok: true,
    totalTitles: Number(stats?.totalTitles) || 0,
    calibratedTitles: Number(stats?.calibratedTitles) || 0,
    aiVerifiedTitles: Number(stats?.aiVerifiedTitles) || 0,
  }, 200, request);
}

async function handlePostFilter(request, env) {
  const body = await readBoundedJson(request, MAX_JSON_BODY_BYTES);
  const title = String(body?.title || "").trim().slice(0, 160);
  const mediaType = body?.mediaType === "episode" ? "episode" : "movie";
  const seriesName = String(body?.seriesName || "").trim().slice(0, 140);
  const season = Math.max(0, Math.min(99, Math.floor(Number(body?.season) || 0)));
  const episode = Math.max(0, Math.min(999, Math.floor(Number(body?.episode) || 0)));
  const year = Math.max(0, Math.min(2100, Math.floor(Number(body?.year) || 0)));
  const durationMs = Math.max(0, Math.round(Number(body?.durationMs) || 0));
  const mergeMode = body?.merge !== false; // Default true: merge new cues with existing higher-priority cues

  const mediaKey = normalizeMediaKey(body?.mediaKey, title || seriesName, season, episode, mediaType);
  if (!mediaKey) {
    return jsonResponse({ ok: false, error: "Missing mediaKey or title" }, 400, request);
  }

  const incomingCues = sanitizeAndDedupeCues(body?.cues);
  const incomingCalibrated = Boolean(body?.calibrated);

  const existing = await env.DB.prepare("SELECT * FROM tv_filters WHERE media_key = ?").bind(mediaKey).first();
  const existingRec = rowToFilterRecord(existing);

  let finalCues = incomingCues;
  if (existingRec && mergeMode && !body?.replaceAll) {
    // Combine existing + incoming using source priority (ai-adjusted > ai > subtitle-exact > manual > caption-est)
    finalCues = sanitizeAndDedupeCues([...existingRec.cues, ...incomingCues]);
  }

  const incomingMaxPrio = incomingCues.reduce((mx, c) => Math.max(mx, SOURCE_PRIORITY[c.source] || 1), 0);
  const existingMaxPrio = (existingRec?.cues || []).reduce(
    (mx, c) => Math.max(mx, SOURCE_PRIORITY[c.source] || 1),
    existingRec?.calibrated ? 2 : 1
  );

  // Never let raw uncalibrated caption estimates wipe an existing calibrated record
  if (existingRec && body?.replaceAll && incomingMaxPrio <= 1 && !incomingCalibrated && existingMaxPrio >= 2) {
    return jsonResponse({
      ok: true,
      skipped: true,
      reason: "Existing calibrated filter record preserved",
      record: existingRec,
    }, 200, request);
  }

  const allAiVerified = finalCues.length > 0
    ? finalCues.every((c) => isAiLockedSource(c.source) || (Number(c.aiMissCount) || 0) >= MAX_AI_SCAN_ATTEMPTS)
    : incomingCalibrated;
  const calibratedFlag = (incomingCalibrated && finalCues.length === 0) || allAiVerified || finalCues.some((c) => c.source !== "caption-est")
    ? 1
    : 0;

  const now = Date.now();
  const nextRevision = (Number(existing?.revision) || 0) + 1;
  const finalTitle = title || existingRec?.title || mediaKey;

  await env.DB.prepare(
    `INSERT INTO tv_filters (media_key, title, media_type, series_name, season, episode, year, duration_ms, calibrated, all_ai_verified, cues_json, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(media_key) DO UPDATE SET
       title = excluded.title,
       media_type = excluded.media_type,
       series_name = CASE WHEN excluded.series_name != '' THEN excluded.series_name ELSE tv_filters.series_name END,
       season = CASE WHEN excluded.season > 0 THEN excluded.season ELSE tv_filters.season END,
       episode = CASE WHEN excluded.episode > 0 THEN excluded.episode ELSE tv_filters.episode END,
       year = CASE WHEN excluded.year > 0 THEN excluded.year ELSE tv_filters.year END,
       duration_ms = CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE tv_filters.duration_ms END,
       calibrated = excluded.calibrated,
       all_ai_verified = excluded.all_ai_verified,
       cues_json = excluded.cues_json,
       updated_at = excluded.updated_at,
       revision = tv_filters.revision + 1`
  )
    .bind(
      mediaKey,
      finalTitle,
      mediaType,
      seriesName,
      season,
      episode,
      year,
      durationMs,
      calibratedFlag,
      allAiVerified ? 1 : 0,
      JSON.stringify(finalCues),
      now,
      nextRevision
    )
    .run();

  console.log(JSON.stringify({
    event: "tv_filter_saved",
    mediaKey,
    cueCount: finalCues.length,
    calibrated: Boolean(calibratedFlag),
    revision: nextRevision,
  }));

  return jsonResponse({
    ok: true,
    record: {
      mediaKey,
      title: finalTitle,
      mediaType,
      seriesName: seriesName || existingRec?.seriesName || "",
      season: season || existingRec?.season || 0,
      episode: episode || existingRec?.episode || 0,
      year: year || existingRec?.year || 0,
      durationMs: durationMs || existingRec?.durationMs || 0,
      calibrated: Boolean(calibratedFlag),
      allAiVerified,
      updatedAt: now,
      revision: nextRevision,
      cues: finalCues,
    },
  }, 200, request);
}

async function handleDeleteFilter(url, env, request) {
  const auth = await verifyParentToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: "Parent PIN unlock required" }, 401, request);
  }
  const mediaKey = normalizeMediaKey(url.searchParams.get("key"));
  if (!mediaKey) {
    return jsonResponse({ ok: false, error: "Missing key" }, 400, request);
  }
  await env.DB.prepare("DELETE FROM tv_filters WHERE media_key = ?").bind(mediaKey).run();
  return jsonResponse({ ok: true, deleted: mediaKey }, 200, request);
}

// ============================================================================
// Route Handlers — Subtitle Parser, AI Filter Generator & Auto-Scan Pipelines
// ============================================================================

function isSafePublicHttpsUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (/^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|\[::1\])/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

async function handleImportFilterFile(request, env) {
  const body = await readBoundedJson(request, MAX_SUBTITLE_BODY_BYTES);
  let content = String(body?.content || "").trim();
  let filename = String(body?.filename || "").trim().slice(0, 160);
  const remoteUrl = String(body?.url || "").trim();

  if (!content && remoteUrl) {
    if (!isSafePublicHttpsUrl(remoteUrl)) {
      return jsonResponse({ ok: false, error: "Only public https:// URLs are allowed for filter import." }, 400, request);
    }
    const resp = await fetch(remoteUrl, {
      headers: { "User-Agent": "CleanTV/1.2 (+https://clean-tv.tvstandselect.workers.dev)" },
    });
    if (!resp.ok) {
      return jsonResponse({ ok: false, error: `Could not fetch URL (HTTP ${resp.status})` }, 502, request);
    }
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > MAX_SUBTITLE_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "Remote filter file exceeds 1 MB limit" }, 413, request);
    }
    content = new TextDecoder("utf-8", { fatal: false }).decode(buf);
    if (!filename) {
      filename = new URL(remoteUrl).pathname.split("/").pop() || "";
    }
  }

  if (!content) {
    return jsonResponse({ ok: false, error: "Paste or upload an .edl, .mcf, or .json file, or provide a public https:// URL." }, 400, request);
  }

  const parsed = parseFilterFileAuto(content, filename);
  return jsonResponse({
    ok: true,
    format: parsed.format,
    cueCount: parsed.cues.length,
    cues: parsed.cues,
  }, 200, request);
}

async function handleParseSubtitles(request, env) {
  const body = await readBoundedJson(request, MAX_SUBTITLE_BODY_BYTES);
  const subtitleText = String(body?.subtitleText || "");
  if (!subtitleText.trim()) {
    return jsonResponse({ ok: false, error: "Subtitle text is empty" }, 400, request);
  }

  const settings = await loadParentSettings(env);
  const extraWords = Array.isArray(body?.customBlockedWords)
    ? [...settings.customBlockedWords, ...body.customBlockedWords]
    : settings.customBlockedWords;

  const { totalBlocks, cues } = extractMuteCuesFromSubtitles(subtitleText, extraWords);
  return jsonResponse({
    ok: true,
    totalBlocks,
    cueCount: cues.length,
    cues,
  }, 200, request);
}

async function handleAiGenerateFilters(request, env) {
  const body = await readBoundedJson(request, MAX_SUBTITLE_BODY_BYTES);
  const title = String(body?.title || "").trim().slice(0, 160);
  const notes = String(body?.notes || "").trim().slice(0, 16000);
  const subtitleText = String(body?.subtitleText || "").trim().slice(0, 60000);

  if (!title && !notes && !subtitleText) {
    return jsonResponse({ ok: false, error: "Provide a title, scene notes, or subtitle excerpt" }, 400, request);
  }

  if (!env.GEMINI_API_KEY) {
    // Graceful fallback: parse any subtitles locally without requiring a Gemini key
    if (subtitleText) {
      const settings = await loadParentSettings(env);
      const parsed = extractMuteCuesFromSubtitles(subtitleText, settings.customBlockedWords);
      return jsonResponse({
        ok: true,
        provider: "local-subtitle-parser",
        note: "GEMINI_API_KEY is not configured; generated exact profanity mute cues from subtitles locally.",
        cues: parsed.cues,
      }, 200, request);
    }
    return jsonResponse({
      ok: false,
      error: "GEMINI_API_KEY is not configured in Cloudflare Secrets. Add GEMINI_API_KEY or paste .srt/.vtt subtitles to parse locally.",
    }, 503, request);
  }

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const prompt = [
    "You are a family-safety TV filter timing assistant for Clean TV.",
    "Analyze the provided movie/show scene notes and/or timestamped subtitles and return ONLY valid JSON:",
    '{ "cues": [ { "action": "mute" | "blackout" | "both", "category": "language" | "immodesty" | "violence" | "scary" | "substance", "severity": "mild" | "moderate" | "severe", "startMs": integer, "endMs": integer, "label": "short safe parent label (mask any profanity)", "note": "brief reason" } ] }',
    "Rules:",
    "- Use 'mute' for profanity/crude dialogue, 'blackout' for visual immodesty/nudity/gore, and 'both' for intense violence/scary/sensual scenes with audio.",
    "- Only output cues when timestamps can be determined from the provided subtitles or user timestamps. Never fabricate random timestamps.",
    "- Mask profanity in label (e.g. 'f***', 's***').",
    title ? `Title: ${title}` : "",
    notes ? `Parent / Scene Notes:\n${notes}` : "",
    subtitleText ? `Timestamped Subtitles Excerpt:\n${subtitleText}` : "",
  ].filter(Boolean).join("\n\n");

  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
  const aiResp = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.1,
      },
    }),
  });

  if (!aiResp.ok) {
    const errText = await aiResp.text().catch(() => "");
    console.error(JSON.stringify({ event: "gemini_filter_error", status: aiResp.status, detail: errText.slice(0, 200) }));
    return jsonResponse({ ok: false, error: `Gemini API returned HTTP ${aiResp.status}` }, 502, request);
  }

  const data = await aiResp.json();
  const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    parsed = { cues: [] };
  }

  const tagged = (Array.isArray(parsed?.cues) ? parsed.cues : []).map((c, idx) => ({
    ...c,
    id: `gemini_${idx}_${Math.round(Number(c.startMs) || 0)}`,
    source: "subtitle-exact",
    calibrated: true,
  }));

  const cues = sanitizeAndDedupeCues(tagged);
  return jsonResponse({
    ok: true,
    provider: `gemini:${model}`,
    cueCount: cues.length,
    cues,
  }, 200, request);
}

// Exact Clean Music Auto-Scan Audio Endpoint (Workers AI Whisper Large v3 Turbo)
async function handleScanAudioClip(request, env) {
  if (!env.AI) {
    return jsonResponse({ ok: false, error: "Workers AI binding not configured" }, 503, request);
  }

  const body = await readBoundedJson(request, MAX_AUDIO_BODY_BYTES);
  const audioBase64 = typeof body?.audioBase64 === "string" ? body.audioBase64.trim() : "";
  if (!audioBase64 || audioBase64.length < 200) {
    return jsonResponse({ ok: false, error: "Missing audioBase64" }, 400, request);
  }

  const clipStartMs = Math.max(0, Math.round(Number(body?.clipStartMs) || 0));
  const clipDurationMs = Math.min(20000, Math.max(1000, Math.round(Number(body?.clipDurationMs) || 12000)));
  const promptHint = String(body?.promptHint || "").trim().slice(0, 180);

  const aiInput = {
    audio: audioBase64,
    task: "transcribe",
    language: "en",
  };
  if (promptHint) aiInput.initial_prompt = promptHint;

  let aiRes;
  try {
    aiRes = await env.AI.run("@cf/openai/whisper-large-v3-turbo", aiInput);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: "tv_whisper_error", error: msg, clipStartMs }));
    return jsonResponse({ ok: false, error: `AI transcription error: ${msg.slice(0, 140)}` }, 502, request);
  }

  const settings = await loadParentSettings(env);
  const hits = extractBlockedCuesFromWhisper(aiRes, clipStartMs, clipDurationMs, settings.customBlockedWords);

  console.log(JSON.stringify({
    event: "tv_audio_clip_scanned",
    clipStartMs,
    clipDurationMs,
    hitsFound: hits.length,
  }));

  return jsonResponse({
    ok: true,
    transcript: String(aiRes?.text || "").trim().slice(0, 400),
    hits,
  }, 200, request);
}

// Optional Non-DRM Video Frame Scanner (detects inappropriate visual scenes for blackout)
async function handleScanVideoFrame(request, env) {
  const body = await readBoundedJson(request, MAX_FRAME_BODY_BYTES);
  const imageBase64 = typeof body?.imageBase64 === "string" ? body.imageBase64.trim() : "";
  const positionMs = Math.max(0, Math.round(Number(body?.positionMs) || 0));

  if (!imageBase64 || imageBase64.length < 200) {
    return jsonResponse({ ok: false, error: "Missing imageBase64" }, 400, request);
  }

  if (!env.GEMINI_API_KEY) {
    return jsonResponse({
      ok: false,
      error: "GEMINI_API_KEY required for visual frame classification",
    }, 503, request);
  }

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  const aiResp = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{
        role: "user",
        parts: [
          {
            text: 'Classify this single TV video frame for child/family safety. Return ONLY JSON: {"inappropriate": boolean, "category": "immodesty"|"violence"|"scary"|"substance"|"safe", "severity": "mild"|"moderate"|"severe", "reason": "short 5-word label", "suggestedHoldMs": integer}. Flag nudity, revealing/sensual scenes, graphic violence/gore, intense horror imagery, or drug use.',
          },
          {
            inline_data: {
              mime_type: "image/jpeg",
              data: imageBase64,
            },
          },
        ],
      }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.0,
      },
    }),
  });

  if (!aiResp.ok) {
    return jsonResponse({ ok: false, error: `Vision API HTTP ${aiResp.status}` }, 502, request);
  }

  const data = await aiResp.json();
  let result = { inappropriate: false, category: "safe", severity: "mild", reason: "Clean frame", suggestedHoldMs: 0 };
  try {
    const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
    result = {
      inappropriate: Boolean(parsed.inappropriate),
      category: String(parsed.category || "safe"),
      severity: String(parsed.severity || "moderate"),
      reason: String(parsed.reason || "Visual scene").slice(0, 80),
      suggestedHoldMs: Math.min(15000, Math.max(2500, Number(parsed.suggestedHoldMs) || 4500)),
    };
  } catch {
    // Fallback safe
  }

  const cue = result.inappropriate
    ? sanitizeAndDedupeCues([{
        id: `ai_vis_${positionMs}`,
        action: result.category === "violence" || result.category === "scary" ? "both" : "blackout",
        category: result.category,
        severity: result.severity,
        startMs: Math.max(0, positionMs - 500),
        endMs: positionMs + result.suggestedHoldMs,
        label: result.reason,
        note: "Auto-detected by Clean TV Vision Scanner",
        source: "ai",
        calibrated: true,
      }])[0]
    : null;

  return jsonResponse({ ok: true, result, cue }, 200, request);
}

// ============================================================================
// Route Handlers — Parent PIN Settings & Audit Log
// ============================================================================

async function handleParentUnlock(request, env) {
  const body = await readBoundedJson(request, 2048);
  const pin = String(body?.pin || "").trim();

  if (!env.PARENT_PIN) {
    const token = await createParentToken(env);
    return jsonResponse({ ok: true, token, devMode: true, note: "PARENT_PIN secret not set yet — unlocked in setup mode." }, 200, request);
  }

  const matches = await verifySecretConstantTime(pin, env.PARENT_PIN);
  if (!matches) {
    return jsonResponse({ ok: false, error: "Incorrect Parent PIN" }, 401, request);
  }

  const token = await createParentToken(env);
  return jsonResponse({ ok: true, token, expiresInMs: PARENT_SESSION_TTL_MS }, 200, request);
}

async function handleGetParentSettings(env, request) {
  const settings = await loadParentSettings(env);
  return jsonResponse({
    ok: true,
    pinConfigured: Boolean(env.PARENT_PIN),
    geminiConfigured: Boolean(env.GEMINI_API_KEY),
    subtitleProviders: getSubtitleProvidersStatus(env),
    settings,
  }, 200, request);
}

async function handlePostParentSettings(request, env) {
  const auth = await verifyParentToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: "Parent PIN unlock required" }, 401, request);
  }

  const body = await readBoundedJson(request, 32768);
  const sanitized = sanitizeParentSettings(body?.settings || body);
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO parent_settings (id, settings_json, updated_at)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`
  )
    .bind(JSON.stringify(sanitized), now)
    .run();

  console.log(JSON.stringify({ event: "tv_parent_settings_updated", preset: sanitized.agePreset }));
  return jsonResponse({ ok: true, settings: sanitized, updatedAt: now }, 200, request);
}

async function handlePostAuditEvent(request, env) {
  const body = await readBoundedJson(request, 8192);
  const id = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO filter_audit_log (id, created_at, device_id, device_name, app_package, media_key, title, action, category, position_ms, source, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      now,
      String(body?.deviceId || "").slice(0, 64),
      String(body?.deviceName || "Android TV").slice(0, 64),
      String(body?.appPackage || "").slice(0, 100),
      String(body?.mediaKey || "").slice(0, 180),
      String(body?.title || "Unknown").slice(0, 160),
      String(body?.action || "mute").slice(0, 20),
      String(body?.category || "language").slice(0, 30),
      Math.max(0, Math.round(Number(body?.positionMs) || 0)),
      String(body?.source || "manual").slice(0, 30),
      String(body?.detail || "").slice(0, 160)
    )
    .run();

  return jsonResponse({ ok: true, id }, 200, request);
}

async function handleGetAuditLog(url, env, request) {
  const auth = await verifyParentToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: "Parent PIN unlock required" }, 401, request);
  }
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 40)));
  const res = await env.DB.prepare(
    "SELECT * FROM filter_audit_log ORDER BY created_at DESC LIMIT ?"
  )
    .bind(limit)
    .all();

  return jsonResponse({ ok: true, events: res?.results || [] }, 200, request);
}

// ============================================================================
// Route Handlers — Android TV Pairing, Live Heartbeat & Parent Remote Control
// ============================================================================

async function handleDeviceRegister(request, env) {
  const body = await readBoundedJson(request, 8192);
  const deviceId = String(body?.deviceId || "").trim().slice(0, 64);
  if (!deviceId) {
    return jsonResponse({ ok: false, error: "Missing deviceId" }, 400, request);
  }
  const deviceName = String(body?.deviceName || "Living Room TV").trim().slice(0, 64);

  const existing = await env.DB.prepare("SELECT * FROM tv_devices WHERE device_id = ?").bind(deviceId).first();
  if (existing && existing.paired === 1 && existing.device_token) {
    await env.DB.prepare("UPDATE tv_devices SET device_name = ?, last_seen_at = ? WHERE device_id = ?")
      .bind(deviceName, Date.now(), deviceId)
      .run();
    return jsonResponse({
      ok: true,
      deviceId,
      deviceName,
      paired: true,
      pairingCode: existing.pairing_code,
      deviceToken: existing.device_token,
    }, 200, request);
  }

  const pairingCode = existing?.pairing_code || generatePairingCode();
  const deviceToken = existing?.device_token || generateDeviceToken();
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO tv_devices (device_id, device_name, pairing_code, paired, device_token, last_seen_at, now_playing_json, pending_command_json, sync_offset_ms)
     VALUES (?, ?, ?, 0, ?, ?, '{}', '{}', 0)
     ON CONFLICT(device_id) DO UPDATE SET
       device_name = excluded.device_name,
       pairing_code = excluded.pairing_code,
       device_token = excluded.device_token,
       last_seen_at = excluded.last_seen_at`
  )
    .bind(deviceId, deviceName, pairingCode, deviceToken, now)
    .run();

  return jsonResponse({
    ok: true,
    deviceId,
    deviceName,
    paired: false,
    pairingCode,
    deviceToken,
  }, 200, request);
}

async function handleDevicePairByCode(request, env) {
  const auth = await verifyParentToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: "Parent PIN unlock required" }, 401, request);
  }
  const body = await readBoundedJson(request, 4096);
  const code = String(body?.pairingCode || "").trim();
  const customName = String(body?.deviceName || "").trim().slice(0, 64);

  if (!/^\d{6}$/.test(code)) {
    return jsonResponse({ ok: false, error: "Enter the 6-digit pairing code shown on your TV" }, 400, request);
  }

  const row = await env.DB.prepare("SELECT * FROM tv_devices WHERE pairing_code = ?").bind(code).first();
  if (!row) {
    return jsonResponse({ ok: false, error: "No TV found with that pairing code" }, 404, request);
  }

  const finalName = customName || row.device_name || "Living Room TV";
  await env.DB.prepare("UPDATE tv_devices SET paired = 1, device_name = ? WHERE device_id = ?")
    .bind(finalName, row.device_id)
    .run();

  return jsonResponse({
    ok: true,
    device: {
      deviceId: row.device_id,
      deviceName: finalName,
      paired: true,
    },
  }, 200, request);
}

async function handleDeviceHeartbeat(request, env) {
  const body = await readBoundedJson(request, 16384);
  const deviceId = String(body?.deviceId || "").trim().slice(0, 64);
  if (!deviceId) {
    return jsonResponse({ ok: false, error: "Missing deviceId" }, 400, request);
  }

  const row = await env.DB.prepare("SELECT * FROM tv_devices WHERE device_id = ?").bind(deviceId).first();
  if (!row) {
    return jsonResponse({ ok: false, error: "Device not registered" }, 404, request);
  }

  const now = Date.now();
  const nowPlaying = {
    appPackage: String(body?.appPackage || "").slice(0, 100),
    appName: String(body?.appName || "").slice(0, 60),
    title: String(body?.title || "").slice(0, 160),
    mediaKey: String(body?.mediaKey || "").slice(0, 180),
    positionMs: Math.max(0, Math.round(Number(body?.positionMs) || 0)),
    durationMs: Math.max(0, Math.round(Number(body?.durationMs) || 0)),
    isPlaying: Boolean(body?.isPlaying),
    blackoutActive: Boolean(body?.blackoutActive),
    muteActive: Boolean(body?.muteActive),
    activeCueCount: Math.max(0, Math.floor(Number(body?.activeCueCount) || 0)),
    filterStatus: String(body?.filterStatus || "Monitoring").slice(0, 80),
    syncOffsetMs: Math.round(Number(body?.syncOffsetMs) || Number(row.sync_offset_ms) || 0),
    needsResync: Boolean(body?.needsResync),
    updatedAt: now,
  };

  let pendingCommand = null;
  try {
    const parsedCmd = JSON.parse(row.pending_command_json || "{}");
    if (parsedCmd && parsedCmd.type) {
      pendingCommand = parsedCmd;
      // Compensate for queue wait time between command creation and TV heartbeat delivery!
      if (pendingCommand.type === "set_manual_media" && Number(pendingCommand.createdAt) > 0) {
        const transitMs = Math.max(0, Math.min(20000, now - Number(pendingCommand.createdAt)));
        pendingCommand.positionMs = Math.max(0, Math.round((Number(pendingCommand.positionMs) || 0) + transitMs));
      }
    }
  } catch {
    pendingCommand = null;
  }

  await env.DB.prepare(
    "UPDATE tv_devices SET last_seen_at = ?, now_playing_json = ?, pending_command_json = '{}' WHERE device_id = ?"
  )
    .bind(now, JSON.stringify(nowPlaying), deviceId)
    .run();

  const settings = await loadParentSettings(env);
  return jsonResponse({
    ok: true,
    paired: row.paired === 1,
    syncOffsetMs: Number(row.sync_offset_ms) || 0,
    command: pendingCommand,
    settings,
  }, 200, request);
}

async function handleListDevices(env, request) {
  const res = await env.DB.prepare(
    "SELECT device_id, device_name, paired, last_seen_at, now_playing_json, sync_offset_ms FROM tv_devices WHERE paired = 1 ORDER BY last_seen_at DESC LIMIT 20"
  ).all();

  const now = Date.now();
  const devices = (res?.results || []).map((row) => {
    let nowPlaying = {};
    try { nowPlaying = JSON.parse(row.now_playing_json || "{}"); } catch {}
    return {
      deviceId: row.device_id,
      deviceName: row.device_name,
      paired: true,
      online: now - (Number(row.last_seen_at) || 0) < 25000,
      lastSeenAt: Number(row.last_seen_at) || 0,
      syncOffsetMs: Number(row.sync_offset_ms) || 0,
      nowPlaying,
    };
  });

  return jsonResponse({ ok: true, devices }, 200, request);
}

async function handleDeleteDevice(url, env, request) {
  const auth = await verifyParentToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: "Parent PIN unlock required" }, 401, request);
  }
  const deviceId = String(url.searchParams.get("deviceId") || "").trim().slice(0, 64);
  if (!deviceId) {
    return jsonResponse({ ok: false, error: "Missing deviceId" }, 400, request);
  }
  await env.DB.prepare("DELETE FROM tv_devices WHERE device_id = ?").bind(deviceId).run();
  return jsonResponse({ ok: true, deleted: deviceId }, 200, request);
}

async function handleDeviceRemoteCommand(request, env) {
  const auth = await verifyParentToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: "Parent PIN unlock required" }, 401, request);
  }
  const body = await readBoundedJson(request, 8192);
  const deviceId = String(body?.deviceId || "").trim().slice(0, 64);
  const type = String(body?.type || "").trim().slice(0, 40);
  if (!deviceId || !type) {
    return jsonResponse({ ok: false, error: "Missing deviceId or command type" }, 400, request);
  }

  const allowedTypes = new Set([
    "set_sync_offset",
    "nudge_sync_offset",
    "force_blackout",
    "force_mute",
    "clear_force",
    "reload_filters",
    "set_manual_media",
  ]);
  if (!allowedTypes.has(type)) {
    return jsonResponse({ ok: false, error: "Unsupported remote command" }, 400, request);
  }

  const row = await env.DB.prepare("SELECT sync_offset_ms FROM tv_devices WHERE device_id = ?").bind(deviceId).first();
  if (!row) {
    return jsonResponse({ ok: false, error: "Device not found" }, 404, request);
  }

  let nextOffset = Number(row.sync_offset_ms) || 0;
  if (type === "set_sync_offset") {
    nextOffset = Math.max(-10000, Math.min(10000, Math.round(Number(body?.valueMs) || 0)));
  } else if (type === "nudge_sync_offset") {
    nextOffset = Math.max(-10000, Math.min(10000, nextOffset + Math.round(Number(body?.deltaMs) || 0)));
  }

  const command = {
    id: `cmd_${Date.now()}`,
    type,
    valueMs: nextOffset,
    durationMs: Math.min(180000, Math.max(1000, Math.round(Number(body?.durationMs) || 5000))),
    title: String(body?.title || "").trim().slice(0, 160),
    season: Math.max(0, Math.min(99, Math.floor(Number(body?.season) || 0))),
    episode: Math.max(0, Math.min(999, Math.floor(Number(body?.episode) || 0))),
    positionMs: Math.max(0, Math.round(Number(body?.positionMs) || 0)),
    createdAt: Date.now(),
  };

  await env.DB.prepare(
    "UPDATE tv_devices SET sync_offset_ms = ?, pending_command_json = ? WHERE device_id = ?"
  )
    .bind(nextOffset, JSON.stringify(command), deviceId)
    .run();

  return jsonResponse({ ok: true, syncOffsetMs: nextOffset, command }, 200, request);
}

// ============================================================================
// Worker Fetch Entrypoint
// ============================================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/favicon.ico") {
      return new Response(null, { status: 204, headers: applySecurityHeaders(new Headers()) });
    }

    if (pathname.startsWith("/api/")) {
      const origin = request.headers.get("Origin") || "";
      if (origin && !isAllowedOrigin(origin)) {
        return jsonResponse({ ok: false, error: "Forbidden origin" }, 403, request);
      }

      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: applySecurityHeaders(new Headers(), request),
        });
      }

      try {
        // AI & Subtitle endpoints that don't strictly require D1
        if (pathname === "/api/parse-subtitles" && request.method === "POST") {
          return await handleParseSubtitles(request, env);
        }
        if (pathname === "/api/import-filter-file" && request.method === "POST") {
          return await handleImportFilterFile(request, env);
        }
        if (pathname === "/api/auto-fetch-subtitles" && request.method === "POST") {
          return await handleAutoFetchSubtitles(request, env);
        }
        if (pathname === "/api/angelfin/search" && request.method === "GET") {
          return await handleSearchAngelFin(url, env, request);
        }
        if (pathname === "/api/ai-generate-filters" && request.method === "POST") {
          return await handleAiGenerateFilters(request, env);
        }
        if (pathname === "/api/scan-audio-clip" && request.method === "POST") {
          return await handleScanAudioClip(request, env);
        }
        // Removable Audio Auto-Sync route
        if (pathname === "/api/bug-report" && request.method === "POST") {
          const body = await readBoundedJson(request, 655360);
          const result = await submitStudioBugReport(request, env, body, "tv");
          return jsonResponse(result, result.ok ? 201 : result.status || 400, request);
        }
        if (pathname === "/api/audio-sync" && request.method === "POST") {
          return await handleAudioSyncRequest(request, env, {
            readBoundedJson,
            jsonResponse,
            autoFetchAndStoreFilter,
          });
        }
        if (pathname === "/api/scan-video-frame" && request.method === "POST") {
          return await handleScanVideoFrame(request, env);
        }
        if (pathname === "/api/parent/unlock" && request.method === "POST") {
          return await handleParentUnlock(request, env);
        }

        if (!env.DB) {
          console.error(JSON.stringify({ event: "missing_d1_binding", path: pathname }));
          return jsonResponse({ ok: false, error: "D1 database binding (DB) not configured" }, 503, request);
        }

        if (pathname === "/api/filters" && request.method === "GET") {
          return await handleGetFilter(url, env, request);
        }
        if (pathname === "/api/filters" && request.method === "POST") {
          return await handlePostFilter(request, env);
        }
        if (pathname === "/api/filters" && request.method === "DELETE") {
          return await handleDeleteFilter(url, env, request);
        }
        if (pathname === "/api/filters/search" && request.method === "GET") {
          return await handleSearchFilters(url, env, request);
        }
        if (pathname === "/api/filters/stats" && request.method === "GET") {
          return await handleFilterStats(env, request);
        }

        if (pathname === "/api/parent/settings" && request.method === "GET") {
          return await handleGetParentSettings(env, request);
        }
        if (pathname === "/api/parent/settings" && request.method === "POST") {
          return await handlePostParentSettings(request, env);
        }
        if (pathname === "/api/parent/audit" && request.method === "GET") {
          return await handleGetAuditLog(url, env, request);
        }
        if (pathname === "/api/audit" && request.method === "POST") {
          return await handlePostAuditEvent(request, env);
        }

        if (pathname === "/api/devices/register" && request.method === "POST") {
          return await handleDeviceRegister(request, env);
        }
        if (pathname === "/api/devices/pair" && request.method === "POST") {
          return await handleDevicePairByCode(request, env);
        }
        if (pathname === "/api/devices/heartbeat" && request.method === "POST") {
          return await handleDeviceHeartbeat(request, env);
        }
        if (pathname === "/api/devices" && request.method === "GET") {
          return await handleListDevices(env, request);
        }
        if (pathname === "/api/devices" && request.method === "DELETE") {
          return await handleDeleteDevice(url, env, request);
        }
        if (pathname === "/api/devices/remote" && request.method === "POST") {
          return await handleDeviceRemoteCommand(request, env);
        }

        return jsonResponse({ ok: false, error: "API route not found" }, 404, request);
      } catch (err) {
        const status = Number(err?.status) || 500;
        console.error(JSON.stringify({
          event: "clean_tv_api_error",
          path: pathname,
          method: request.method,
          status,
          error: err instanceof Error ? err.message : String(err),
        }));
        return jsonResponse({ ok: false, error: status < 500 ? err.message : "Internal server error" }, status, request);
      }
    }

    // Static asset protection (zero-media Clean Suite policy)
    const isAllowedIcon = ALLOWED_PWA_ICONS.has(pathname);
    if (BLOCKED_MEDIA_EXTENSIONS.test(pathname) && !isAllowedIcon) {
      return new Response("Images and media are blocked in Clean TV Dashboard.", {
        status: 403,
        headers: applySecurityHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      });
    }

    const assetRes = await env.ASSETS.fetch(request);
    const headers = applySecurityHeaders(new Headers(assetRes.headers));
    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  },
};
