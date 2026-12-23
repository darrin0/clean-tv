// ============================================================================
// Clean TV (Clean Suite) — Filter Engine, Subtitle Parser & Validation Helpers
// Mirrors Clean Music's source-priority cue deduplication & profanity matching
// extended for both Video Blackouts and Audio Mutes across TV streaming apps.
// ============================================================================

export const MAX_CUES_PER_TITLE = 400;
export const MAX_SINGLE_MUTE_MS = 30000;       // Up to 30s single mute window
export const MAX_SINGLE_BLACKOUT_MS = 600000;  // Up to 10 min single blackout scene
export const MERGE_OVERLAP_GAP_MS = 200;
export const MAX_AI_SCAN_ATTEMPTS = 2;

export const VALID_ACTIONS = new Set(["mute", "blackout", "both"]);
export const VALID_CATEGORIES = new Set([
  "language",
  "immodesty",
  "violence",
  "scary",
  "substance",
  "custom",
]);
export const VALID_SEVERITIES = new Set(["mild", "moderate", "severe"]);
export const SEVERITY_RANK = { mild: 1, moderate: 2, severe: 3 };

// Source precedence (exact Clean Music architecture adapted for TV):
// ai-adjusted (parent tuned AI hit) > ai (Whisper / Vision Auto-Scan) >
// subtitle-exact (SRT/VTT or Gemini timestamped) > manual > caption-est (live CC)
export const VALID_SOURCES = new Set([
  "caption-est",
  "manual",
  "subtitle-exact",
  "ai",
  "ai-adjusted",
]);

export const SOURCE_PRIORITY = {
  "caption-est": 1,
  "manual": 2,
  "subtitle-exact": 3,
  "ai": 4,
  "ai-adjusted": 5,
};

export function isAiLockedSource(source) {
  return source === "ai" || source === "ai-adjusted" || source === "subtitle-exact";
}

export const BLOCKED_WORD_PATTERNS = [
  { rx: /\bmotherf[\*u@]ck(?:er|ers|ing|in|ed|s)?\b/i, severity: "severe" },
  { rx: /\bf[\*u@]ck(?:er|ers|ing|in|ed|s|wit|tard)?\b/i, severity: "severe" },
  { rx: /\bbullsh[\*i1]t(?:ting|ter|ters|ted|s)?\b/i, severity: "severe" },
  { rx: /\bsh[\*i1]t(?:ty|tier|tiest|ting|ted|head|heads|hole|holes|s)?\b/i, severity: "moderate" },
  { rx: /\bb[\*i1]tch(?:es|ing|in|ed|y|ier|iest)?\b/i, severity: "moderate" },
  { rx: /\bassh[\*o0]le(?:s)?\b/i, severity: "moderate" },
  { rx: /\b(?:bad|dumb|jack|smart|kick|half-?)?ass(?:es)?\b/i, severity: "mild" },
  { rx: /\b(?:god)?damn(?:ed|it|ing)?\b/i, severity: "mild" },
  { rx: /\bjesus\s+christ\b/i, severity: "moderate" },
  { rx: /\boh\s+my\s+god\b/i, severity: "mild" },
  { rx: /\bhell\b/i, severity: "mild" },
  { rx: /\bpiss(?:ed|ing|y)?\b/i, severity: "mild" },
  { rx: /\bdouche(?:bag|bags)?\b/i, severity: "moderate" },
  { rx: /\bnigg(?:er|ers|a|as)\b/i, severity: "severe" },
  { rx: /\bbastard(?:s)?\b/i, severity: "moderate" },
  { rx: /\bslut(?:s|ty|tier)?\b/i, severity: "severe" },
  { rx: /\bwhore(?:s|d|ing)?\b/i, severity: "severe" },
  { rx: /\bdick(?:s|head|heads|wad)?\b/i, severity: "severe" },
  { rx: /\bcock(?:s|sucker|suckers)?\b/i, severity: "severe" },
  { rx: /\bpuss(?:y|ies)\b/i, severity: "severe" },
  { rx: /\bc[\*u@]nt(?:s)?\b/i, severity: "severe" },
  { rx: /\btwat(?:s)?\b/i, severity: "severe" },
  { rx: /\bfagg?ot(?:s|ry)?\b/i, severity: "severe" },
  { rx: /\bfag(?:s)?\b/i, severity: "severe" },
  { rx: /\bcrap\b/i, severity: "mild" },
];

export const DEFAULT_MONITORED_APPS = [
  { pkg: "com.netflix.ninja", name: "Netflix (TV)", enabled: true },
  { pkg: "com.netflix.mediaclient", name: "Netflix", enabled: true },
  { pkg: "com.google.android.youtube.tv", name: "YouTube (TV)", enabled: true },
  { pkg: "com.google.android.youtube.tvkids", name: "YouTube Kids (TV)", enabled: true },
  { pkg: "com.disney.disneyplus", name: "Disney+", enabled: true },
  { pkg: "com.amazon.amazonvideo.livingroom", name: "Prime Video (TV)", enabled: true },
  { pkg: "com.amazon.avod.thirdpartyclient", name: "Prime Video", enabled: true },
  { pkg: "com.hulu.livingroomplus", name: "Hulu (TV)", enabled: true },
  { pkg: "com.wbd.stream", name: "Max", enabled: true },
  { pkg: "com.peacocktv.peacockandroid", name: "Peacock", enabled: true },
  { pkg: "com.cbs.ott", name: "Paramount+", enabled: true },
  { pkg: "com.apple.atve.androidtv.appletv", name: "Apple TV", enabled: true },
  { pkg: "com.plexapp.android", name: "Plex", enabled: true },
  { pkg: "org.jellyfin.androidtv", name: "Jellyfin", enabled: true },
  { pkg: "com.tubitv", name: "Tubi", enabled: true },
];

export const DEFAULT_PARENT_SETTINGS = {
  agePreset: "strict_under_10",
  masterEnabled: true,
  categories: {
    language: { enabled: true, minSeverity: "mild", action: "mute" },
    immodesty: { enabled: true, minSeverity: "mild", action: "blackout" },
    violence: { enabled: true, minSeverity: "mild", action: "both" },
    scary: { enabled: true, minSeverity: "moderate", action: "both" },
    substance: { enabled: true, minSeverity: "moderate", action: "blackout" },
    custom: { enabled: true, minSeverity: "mild", action: "both" },
  },
  customBlockedWords: [],
  timing: {
    muteLeadMs: 250,
    muteTrailMs: 220,
    blackoutLeadMs: 400,
    blackoutTrailMs: 300,
    captionMuteHoldMs: 1800,
  },
  blackoutStyle: "shield", // "solid_black" | "shield" (shows minimal Clean TV label & countdown)
  autoScan: {
    autoAngelFinLookupEnabled: true,
    autoSubtitleLookupEnabled: true,
    liveCaptionsEnabled: true,
    audioWhisperEnabled: true,
    videoVisionEnabled: false, // Non-DRM apps only (e.g. YouTube/Plex)
    visionIntervalSec: 3,
    pauseUncalibratedWhileScanning: false,
  },
  remoteMarking: {
    enabled: true,
    instantBlackoutWhileMarking: true,
    defaultBlackoutCategory: "immodesty",
    defaultBlackoutAction: "both",
  },
  monitoredApps: DEFAULT_MONITORED_APPS,
};

export function sanitizeParentSettings(input) {
  const src = input && typeof input === "object" ? input : {};
  const preset = ["strict_under_10", "tweens_10_13", "family_teen", "custom"].includes(src.agePreset)
    ? src.agePreset
    : DEFAULT_PARENT_SETTINGS.agePreset;

  const categories = {};
  for (const cat of VALID_CATEGORIES) {
    const def = DEFAULT_PARENT_SETTINGS.categories[cat];
    const inc = src.categories && typeof src.categories[cat] === "object" ? src.categories[cat] : {};
    categories[cat] = {
      enabled: typeof inc.enabled === "boolean" ? inc.enabled : def.enabled,
      minSeverity: VALID_SEVERITIES.has(inc.minSeverity) ? inc.minSeverity : def.minSeverity,
      action: VALID_ACTIONS.has(inc.action) ? inc.action : def.action,
    };
  }

  const rawWords = Array.isArray(src.customBlockedWords) ? src.customBlockedWords : [];
  const customBlockedWords = [...new Set(
    rawWords
      .map((w) => String(w || "").trim().toLowerCase().slice(0, 40))
      .filter((w) => w.length >= 2)
  )].slice(0, 120);

  const incTiming = src.timing && typeof src.timing === "object" ? src.timing : {};
  const clamp = (v, min, max, fallback) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  const timing = {
    muteLeadMs: clamp(incTiming.muteLeadMs, 0, 2000, DEFAULT_PARENT_SETTINGS.timing.muteLeadMs),
    muteTrailMs: clamp(incTiming.muteTrailMs, 0, 2000, DEFAULT_PARENT_SETTINGS.timing.muteTrailMs),
    blackoutLeadMs: clamp(incTiming.blackoutLeadMs, 0, 3000, DEFAULT_PARENT_SETTINGS.timing.blackoutLeadMs),
    blackoutTrailMs: clamp(incTiming.blackoutTrailMs, 0, 3000, DEFAULT_PARENT_SETTINGS.timing.blackoutTrailMs),
    captionMuteHoldMs: clamp(incTiming.captionMuteHoldMs, 600, 6000, DEFAULT_PARENT_SETTINGS.timing.captionMuteHoldMs),
  };

  const incAuto = src.autoScan && typeof src.autoScan === "object" ? src.autoScan : {};
  const autoScan = {
    autoAngelFinLookupEnabled: typeof incAuto.autoAngelFinLookupEnabled === "boolean"
      ? incAuto.autoAngelFinLookupEnabled
      : DEFAULT_PARENT_SETTINGS.autoScan.autoAngelFinLookupEnabled,
    liveCaptionsEnabled: typeof incAuto.liveCaptionsEnabled === "boolean"
      ? incAuto.liveCaptionsEnabled
      : DEFAULT_PARENT_SETTINGS.autoScan.liveCaptionsEnabled,
    audioWhisperEnabled: typeof incAuto.audioWhisperEnabled === "boolean"
      ? incAuto.audioWhisperEnabled
      : DEFAULT_PARENT_SETTINGS.autoScan.audioWhisperEnabled,
    autoSubtitleLookupEnabled: typeof incAuto.autoSubtitleLookupEnabled === "boolean"
      ? incAuto.autoSubtitleLookupEnabled
      : DEFAULT_PARENT_SETTINGS.autoScan.autoSubtitleLookupEnabled,
    videoVisionEnabled: typeof incAuto.videoVisionEnabled === "boolean"
      ? incAuto.videoVisionEnabled
      : DEFAULT_PARENT_SETTINGS.autoScan.videoVisionEnabled,
    visionIntervalSec: clamp(incAuto.visionIntervalSec, 1, 10, DEFAULT_PARENT_SETTINGS.autoScan.visionIntervalSec),
    pauseUncalibratedWhileScanning: Boolean(incAuto.pauseUncalibratedWhileScanning),
  };

  const incRemote = src.remoteMarking && typeof src.remoteMarking === "object" ? src.remoteMarking : {};
  const remoteMarking = {
    enabled: typeof incRemote.enabled === "boolean"
      ? incRemote.enabled
      : DEFAULT_PARENT_SETTINGS.remoteMarking.enabled,
    instantBlackoutWhileMarking: typeof incRemote.instantBlackoutWhileMarking === "boolean"
      ? incRemote.instantBlackoutWhileMarking
      : DEFAULT_PARENT_SETTINGS.remoteMarking.instantBlackoutWhileMarking,
    defaultBlackoutCategory: VALID_CATEGORIES.has(incRemote.defaultBlackoutCategory)
      ? incRemote.defaultBlackoutCategory
      : DEFAULT_PARENT_SETTINGS.remoteMarking.defaultBlackoutCategory,
    defaultBlackoutAction: VALID_ACTIONS.has(incRemote.defaultBlackoutAction)
      ? incRemote.defaultBlackoutAction
      : DEFAULT_PARENT_SETTINGS.remoteMarking.defaultBlackoutAction,
  };

  const blackoutStyle = src.blackoutStyle === "solid_black" ? "solid_black" : "shield";

  const rawApps = Array.isArray(src.monitoredApps) && src.monitoredApps.length > 0
    ? src.monitoredApps
    : DEFAULT_MONITORED_APPS;
  const seenPkgs = new Set();
  const monitoredApps = [];
  for (const app of rawApps) {
    if (!app || typeof app !== "object") continue;
    const pkg = String(app.pkg || "").trim().slice(0, 100);
    if (!pkg || seenPkgs.has(pkg) || !/^[a-zA-Z0-9._-]+$/.test(pkg)) continue;
    seenPkgs.add(pkg);
    monitoredApps.push({
      pkg,
      name: String(app.name || pkg).trim().slice(0, 60),
      enabled: typeof app.enabled === "boolean" ? app.enabled : true,
    });
    if (monitoredApps.length >= 60) break;
  }

  return {
    agePreset: preset,
    masterEnabled: typeof src.masterEnabled === "boolean" ? src.masterEnabled : true,
    categories,
    customBlockedWords,
    timing,
    blackoutStyle,
    autoScan,
    remoteMarking,
    monitoredApps,
  };
}

export function normalizeComparableText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeMediaKey(rawKey, fallbackTitle = "", season = 0, episode = 0, mediaType = "movie") {
  const cleaned = String(rawKey || "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 180);
  if (cleaned && cleaned.length >= 3) return cleaned;

  const normTitle = normalizeComparableText(fallbackTitle);
  if (!normTitle) return "";
  const s = Math.max(0, Math.floor(Number(season) || 0));
  const e = Math.max(0, Math.floor(Number(episode) || 0));
  if (mediaType === "episode" || s > 0 || e > 0) {
    const seTag = `s${String(s).padStart(2, "0")}e${String(e).padStart(2, "0")}`;
    return `episode::${normTitle}::${seTag}`;
  }
  return `movie::${normTitle}`;
}

export function maskWord(word) {
  const s = String(word || "").trim();
  if (!s) return "****";
  if (s.length <= 2) return s[0] + "*";
  return s[0] + "*".repeat(Math.min(5, s.length - 1));
}

export function findBlockedMatches(text, customWords = []) {
  const str = String(text || "");
  const hits = [];

  for (const entry of BLOCKED_WORD_PATTERNS) {
    const gRx = new RegExp(entry.rx.source, "gi");
    let m;
    while ((m = gRx.exec(str)) !== null) {
      hits.push({
        word: m[0],
        index: m.index,
        length: m[0].length,
        severity: entry.severity,
      });
    }
  }

  for (const rawCustom of customWords || []) {
    const clean = String(rawCustom || "").trim();
    if (clean.length < 2) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`\\b${escaped}\\b`, "gi");
    let m;
    while ((m = rx.exec(str)) !== null) {
      hits.push({
        word: m[0],
        index: m.index,
        length: m[0].length,
        severity: "moderate",
      });
    }
  }

  hits.sort((a, b) => a.index - b.index || b.length - a.length);
  const deduped = [];
  for (const h of hits) {
    const prev = deduped[deduped.length - 1];
    if (prev && h.index < prev.index + prev.length) continue;
    deduped.push(h);
  }
  return deduped;
}

export function inferCueSource(cue, hasAiSibling = false) {
  if (cue && VALID_SOURCES.has(cue.source)) return cue.source;
  const id = String(cue?.id || "");
  if (id.startsWith("ai_adj_")) return "ai-adjusted";
  if (id.startsWith("ai_")) return "ai";
  if (id.startsWith("sub_") || id.startsWith("gemini_")) return "subtitle-exact";
  if (id.startsWith("manual_")) return "manual";
  if (id.startsWith("cap_")) return hasAiSibling ? "caption-est" : (cue?.calibrated ? "manual" : "caption-est");
  return cue?.calibrated ? "manual" : "caption-est";
}

export function sanitizeAndDedupeCues(rawCues) {
  if (!Array.isArray(rawCues)) return [];

  const hasAiSibling = rawCues.some(
    (c) => c && (c.source === "ai" || c.source === "ai-adjusted" || String(c.id || "").startsWith("ai_"))
  );

  const valid = [];
  for (let i = 0; i < rawCues.length && valid.length < MAX_CUES_PER_TITLE; i++) {
    const c = rawCues[i];
    if (!c || typeof c !== "object") continue;

    const action = VALID_ACTIONS.has(c.action) ? c.action : "mute";
    const category = VALID_CATEGORIES.has(c.category)
      ? c.category
      : (action === "mute" ? "language" : "immodesty");
    const severity = VALID_SEVERITIES.has(c.severity) ? c.severity : "moderate";

    const startMs = Math.max(0, Math.round(Number(c.startMs)));
    const rawEndMs = Math.round(Number(c.endMs));
    if (!Number.isFinite(startMs) || !Number.isFinite(rawEndMs) || rawEndMs <= startMs) continue;

    const maxSpan = action === "mute" ? MAX_SINGLE_MUTE_MS : MAX_SINGLE_BLACKOUT_MS;
    const endMs = Math.min(startMs + maxSpan, Math.max(startMs + 250, rawEndMs));

    const source = inferCueSource(c, hasAiSibling);
    const calibrated = source !== "caption-est";
    const aiMissCount = isAiLockedSource(source)
      ? 0
      : Math.min(10, Math.max(0, Math.floor(Number(c.aiMissCount) || 0)));

    const label = String(c.label || c.word || category).trim().slice(0, 80) || category;
    const note = String(c.note || c.lineText || "").trim().slice(0, 180);
    const id = String(c.id || `cue_${action}_${startMs}_${endMs}`).slice(0, 64);

    valid.push({
      id,
      action,
      category,
      severity,
      startMs,
      endMs,
      label,
      note,
      source,
      calibrated,
      aiMissCount,
    });
  }

  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  // Merge overlapping cues that share the SAME action & category, respecting Clean Music source priority
  const deduped = [];
  for (const c of valid) {
    const matchIdx = deduped.findIndex(
      (prev) =>
        prev.action === c.action &&
        prev.category === c.category &&
        c.startMs <= prev.endMs + MERGE_OVERLAP_GAP_MS &&
        c.endMs >= prev.startMs - MERGE_OVERLAP_GAP_MS
    );

    if (matchIdx >= 0) {
      const prev = deduped[matchIdx];
      const prevPrio = SOURCE_PRIORITY[prev.source] || 1;
      const curPrio = SOURCE_PRIORITY[c.source] || 1;

      if (curPrio > prevPrio) {
        prev.id = c.id;
        prev.startMs = c.startMs;
        prev.endMs = c.endMs;
        prev.source = c.source;
        prev.calibrated = c.calibrated;
        prev.aiMissCount = isAiLockedSource(c.source) ? 0 : c.aiMissCount;
      } else if (curPrio === prevPrio) {
        const maxSpan = prev.action === "mute" ? MAX_SINGLE_MUTE_MS : MAX_SINGLE_BLACKOUT_MS;
        prev.startMs = Math.min(prev.startMs, c.startMs);
        prev.endMs = Math.min(prev.startMs + maxSpan, Math.max(prev.endMs, c.endMs));
        prev.aiMissCount = Math.max(prev.aiMissCount || 0, c.aiMissCount || 0);
      }

      if ((SEVERITY_RANK[c.severity] || 2) > (SEVERITY_RANK[prev.severity] || 2)) {
        prev.severity = c.severity;
      }
      if (c.label && !prev.label.toLowerCase().includes(c.label.toLowerCase())) {
        prev.label = `${prev.label}, ${c.label}`.slice(0, 80);
      }
      if (!prev.note && c.note) {
        prev.note = c.note;
      }
    } else {
      deduped.push(c);
    }
  }

  deduped.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return deduped;
}

// --- SRT / VTT Subtitle Parser -> Exact Word-Level Mute Cues ---
function parseSubtitleTimeToMs(ts) {
  const m = String(ts || "").trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return null;
  const hrs = Number(m[1] || 0);
  const mins = Number(m[2] || 0);
  const secs = Number(m[3] || 0);
  const fracRaw = m[4] || "0";
  const ms = fracRaw.length === 1
    ? Number(fracRaw) * 100
    : fracRaw.length === 2
      ? Number(fracRaw) * 10
      : Number(fracRaw);
  return hrs * 3600000 + mins * 60000 + secs * 1000 + ms;
}

export function parseSubtitleBlocks(rawSubtitleText) {
  const text = String(rawSubtitleText || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const blocks = text.split(/\n{2,}/);
  const entries = [];

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;

    let timeLineIdx = -1;
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      if (lines[i].includes("-->")) {
        timeLineIdx = i;
        break;
      }
    }
    if (timeLineIdx < 0) continue;

    const parts = lines[timeLineIdx].split("-->");
    if (parts.length < 2) continue;

    const startMs = parseSubtitleTimeToMs(parts[0].trim().split(/\s+/)[0]);
    const endMs = parseSubtitleTimeToMs(parts[1].trim().split(/\s+/)[0]);
    if (startMs === null || endMs === null || endMs <= startMs) continue;

    const dialogue = lines
      .slice(timeLineIdx + 1)
      .join(" ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\{\\[^}]+\}/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!dialogue) continue;
    entries.push({ startMs, endMs, text: dialogue });
  }

  entries.sort((a, b) => a.startMs - b.startMs);
  return entries;
}

export function extractMuteCuesFromSubtitles(rawSubtitleText, customWords = []) {
  const entries = parseSubtitleBlocks(rawSubtitleText);
  const cues = [];

  entries.forEach((entry, idx) => {
    const matches = findBlockedMatches(entry.text, customWords);
    if (!matches.length) return;

    const spanMs = Math.min(7000, Math.max(600, entry.endMs - entry.startMs));
    const totalLen = Math.max(1, entry.text.length);

    matches.forEach((m, hitIdx) => {
      const centerRatio = (m.index + m.length * 0.5) / totalLen;
      const centerMs = entry.startMs + spanMs * centerRatio;
      const startMs = Math.max(0, Math.round(Math.max(entry.startMs - 150, centerMs - 650)));
      const endMs = Math.round(Math.min(entry.endMs + 200, Math.max(startMs + 650, centerMs + 650)));

      cues.push({
        id: `sub_${idx}_${hitIdx}_${startMs}`,
        action: "mute",
        category: "language",
        severity: m.severity || "moderate",
        startMs,
        endMs,
        label: maskWord(m.word),
        note: entry.text.slice(0, 140),
        source: "subtitle-exact",
        calibrated: true,
        aiMissCount: 0,
      });
    });
  });

  return {
    totalBlocks: entries.length,
    cues: sanitizeAndDedupeCues(cues),
  };
}

// --- Extract Millisecond Profanity Cues from Workers AI Whisper Response ---
export function extractBlockedCuesFromWhisper(aiRes, clipStartMs, clipDurationMs, customWords = []) {
  const hits = [];
  const baseMs = Math.max(0, Math.round(Number(clipStartMs) || 0));
  const durMs = Math.max(1000, Math.round(Number(clipDurationMs) || 12000));

  const addWordHit = (wordText, relStartSec, relEndSec, contextLine) => {
    const matches = findBlockedMatches(wordText, customWords);
    if (!matches.length) return;
    const rawStart = Math.max(0, Math.round((Number(relStartSec) || 0) * 1000));
    const parsedEnd = Math.round((Number(relEndSec) || (rawStart / 1000 + 0.45)) * 1000);
    const clampedEnd = Math.min(rawStart + 1100, Math.max(rawStart + 250, parsedEnd));
    const startMs = Math.max(0, baseMs + rawStart - 150);
    const endMs = Math.min(baseMs + durMs + 250, baseMs + clampedEnd + 150);

    hits.push({
      id: `ai_${startMs}_${endMs}`,
      action: "mute",
      category: "language",
      severity: matches[0].severity || "moderate",
      startMs,
      endMs: Math.max(startMs + 450, endMs),
      label: maskWord(matches[0].word),
      note: String(contextLine || wordText || "").trim().slice(0, 140),
      source: "ai",
      calibrated: true,
      aiMissCount: 0,
    });
  };

  if (Array.isArray(aiRes?.words) && aiRes.words.length > 0) {
    for (const w of aiRes.words) {
      if (!w) continue;
      addWordHit(w.word || w.text || "", w.start, w.end, aiRes.text || "");
    }
  }

  if (hits.length === 0 && Array.isArray(aiRes?.segments) && aiRes.segments.length > 0) {
    for (const seg of aiRes.segments) {
      if (!seg) continue;
      const segText = String(seg.text || "").trim();
      if (!segText) continue;

      if (Array.isArray(seg.words) && seg.words.length > 0) {
        for (const w of seg.words) {
          if (!w) continue;
          addWordHit(w.word || w.text || "", w.start, w.end, segText);
        }
        continue;
      }

      const matches = findBlockedMatches(segText, customWords);
      if (!matches.length) continue;
      const segStartSec = Math.max(0, Number(seg.start) || 0);
      const segEndSec = Math.max(segStartSec + 0.4, Number(seg.end) || (segStartSec + 2.5));
      const segDurSec = Math.min(6.0, segEndSec - segStartSec);
      const totalLen = Math.max(1, segText.length);

      for (const m of matches) {
        const startRatio = m.index / totalLen;
        const endRatio = (m.index + m.length) / totalLen;
        const relStart = segStartSec + segDurSec * startRatio;
        const relEnd = Math.max(relStart + 0.32, segStartSec + segDurSec * endRatio);
        addWordHit(m.word, relStart, relEnd, segText);
      }
    }
  }

  if (hits.length === 0 && typeof aiRes?.text === "string" && aiRes.text.trim()) {
    const fullText = aiRes.text.trim();
    const matches = findBlockedMatches(fullText, customWords);
    const totalLen = Math.max(1, fullText.length);
    for (const m of matches) {
      const centerRatio = (m.index + m.length * 0.5) / totalLen;
      const centerSec = (durMs / 1000) * centerRatio;
      addWordHit(m.word, Math.max(0, centerSec - 0.3), centerSec + 0.3, fullText);
    }
  }

  return sanitizeAndDedupeCues(hits);
}

// ============================================================================
// Universal .EDL (Kodi / MPlayer / Plex / Editarr), .MCF (MovieContentFilter),
// and JSON Cut-List Parser
// ============================================================================

function parseFlexibleTimeToMs(token) {
  const s = String(token || "").trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    return Math.round(Number(s) * 1000);
  }
  const m = s.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const hrs = Number(m[1] || 0);
  const mins = Number(m[2] || 0);
  const secs = Number(m[3] || 0);
  const fracRaw = m[4] || "0";
  const ms = fracRaw.length === 1
    ? Number(fracRaw) * 100
    : fracRaw.length === 2
      ? Number(fracRaw) * 10
      : Number(fracRaw);
  return hrs * 3600000 + mins * 60000 + secs * 1000 + ms;
}

function mapCategoryHint(raw) {
  const s = String(raw || "").toLowerCase();
  if (/profan|lang|swear|curse|blasphem|vulgar|crude|audio/.test(s)) return "language";
  if (/nudit|sex|immodest|sensual|kiss|suggestive|naked|lingerie|bath/.test(s)) return "immodesty";
  if (/violen|gore|blood|kill|murder|fight|weapon|gun|death|brutal/.test(s)) return "violence";
  if (/scary|horror|fright|disturb|monster|jump/.test(s)) return "scary";
  if (/drug|alcohol|smok|substance|drink/.test(s)) return "substance";
  return "";
}

function mapSeverityHint(raw) {
  const s = String(raw || "").toLowerCase();
  if (/mild|low|minor|1/.test(s)) return "mild";
  if (/severe|high|strong|extreme|graphic|3/.test(s)) return "severe";
  return "moderate";
}

export function parseEdlText(rawText) {
  const lines = String(rawText || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const cues = [];

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith(";")) return;

    // Separate optional trailing comment (e.g. "120.5 124.2 0 # immodesty scene")
    const hashIdx = trimmed.indexOf("#");
    const codePart = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
    const commentPart = (hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "").trim();

    const parts = codePart.split(/\s+/);
    if (parts.length < 3) return;

    const startMs = parseFlexibleTimeToMs(parts[0]);
    const endMs = parseFlexibleTimeToMs(parts[1]);
    const actionCode = parts[2].toLowerCase();
    if (startMs === null || endMs === null || endMs <= startMs) return;

    // Kodi / MPlayer EDL codes: 0 = Hard Cut (blackout+mute), 1 = Mute, 2 = Scene Marker (ignore), 3 = Soft Cut (blackout)
    if (actionCode === "2") return;

    let action = "both";
    let defaultCat = "immodesty";
    if (actionCode === "1" || actionCode === "mute") {
      action = "mute";
      defaultCat = "language";
    } else if (actionCode === "3" || actionCode === "blackout" || actionCode === "video") {
      action = "blackout";
      defaultCat = "custom";
    } else if (actionCode === "0" || actionCode === "cut" || actionCode === "skip" || actionCode === "both") {
      action = "both";
      defaultCat = "immodesty";
    } else {
      return;
    }

    const extraComment = [commentPart, parts.slice(3).join(" ")].filter(Boolean).join(" ").trim();
    const category = mapCategoryHint(extraComment) || defaultCat;
    const severity = mapSeverityHint(extraComment);

    cues.push({
      id: `sub_edl_${idx}_${startMs}`,
      action,
      category,
      severity,
      startMs,
      endMs,
      label: extraComment ? extraComment.slice(0, 80) : (action === "mute" ? "EDL Mute" : "EDL Scene Filter"),
      note: "Imported from .edl",
      source: "subtitle-exact",
      calibrated: true,
    });
  });

  return sanitizeAndDedupeCues(cues);
}

export function parseMcfText(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (!text) return [];

  // 1. JSON-based MCF / AngelFin / Editarr / Clean TV JSON
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed.cues || parsed.segments || parsed.filters || parsed.cuts || parsed.items || []);
      if (Array.isArray(list)) {
        const mapped = list.map((item, idx) => {
          if (!item || typeof item !== "object") return null;
          const startMs = item.startMs != null
            ? Number(item.startMs)
            : (item.start_ms != null
              ? Number(item.start_ms)
              : parseFlexibleTimeToMs(item.start ?? item.startTime ?? item.from));
          const endMs = item.endMs != null
            ? Number(item.endMs)
            : (item.end_ms != null
              ? Number(item.end_ms)
              : parseFlexibleTimeToMs(item.end ?? item.endTime ?? item.to));
          if (startMs == null || endMs == null || endMs <= startMs) return null;

          const rawAct = String(item.action || item.type || item.channel || "").toLowerCase();
          let action = "both";
          if (rawAct.includes("mute") || rawAct === "audio") action = "mute";
          else if (rawAct.includes("blackout") || rawAct === "video") action = "blackout";
          else if (rawAct.includes("skip") || rawAct.includes("cut") || rawAct.includes("both")) action = "both";

          const catHint = `${item.category || ""} ${item.tag || ""} ${item.label || ""} ${item.description || ""}`;
          const category = mapCategoryHint(catHint) || (action === "mute" ? "language" : "immodesty");
          const severity = mapSeverityHint(item.severity || item.level || catHint);

          return {
            id: `sub_mcf_${idx}_${Math.round(startMs)}`,
            action,
            category,
            severity,
            startMs: Math.round(startMs),
            endMs: Math.round(endMs),
            label: String(item.label || item.description || item.reason || category).slice(0, 80),
            note: String(item.note || "Imported from .mcf/.json").slice(0, 180),
            source: "subtitle-exact",
            calibrated: true,
          };
        }).filter(Boolean);
        return sanitizeAndDedupeCues(mapped);
      }
    } catch {
      // Fall through to text-based MCF parser
    }
  }

  // 2. WebVTT / SRT-style MovieContentFilter (.mcf) blocks
  const blocks = text.split(/\n{2,}/);
  const cues = [];

  blocks.forEach((block, idx) => {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return;

    let timeIdx = -1;
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      if (lines[i].includes("-->")) {
        timeIdx = i;
        break;
      }
    }
    if (timeIdx < 0) return;

    const parts = lines[timeIdx].split("-->");
    const startMs = parseFlexibleTimeToMs(parts[0].trim().split(/\s+/)[0]);
    const endMs = parseFlexibleTimeToMs(parts[1].trim().split(/\s+/)[0]);
    if (startMs === null || endMs === null || endMs <= startMs) return;

    const meta = {};
    const freeLines = [];
    for (const line of lines.slice(timeIdx + 1)) {
      const kv = line.match(/^([a-zA-Z_-]+)\s*:\s*(.+)$/);
      if (kv) {
        meta[kv[1].toLowerCase()] = kv[2].trim();
      } else {
        freeLines.push(line);
      }
    }

    const joined = `${meta.category || ""} ${meta.type || ""} ${meta.description || ""} ${freeLines.join(" ")}`;
    const channel = String(meta.channel || "").toLowerCase();
    const rawAct = String(meta.action || "").toLowerCase();

    let action = "both";
    if (rawAct.includes("mute") || channel === "audio") {
      action = "mute";
    } else if (rawAct.includes("blackout") || channel === "video") {
      action = "blackout";
    } else if (rawAct.includes("skip") || rawAct.includes("cut") || channel === "both") {
      action = "both";
    } else if (mapCategoryHint(joined) === "language") {
      action = "mute";
    }

    const category = mapCategoryHint(joined) || (action === "mute" ? "language" : "immodesty");
    const severity = mapSeverityHint(meta.severity || meta.level || joined);
    const label = (meta.description || meta.label || freeLines[0] || category).slice(0, 80);

    cues.push({
      id: `sub_mcf_${idx}_${startMs}`,
      action,
      category,
      severity,
      startMs,
      endMs,
      label,
      note: "Imported from .mcf",
      source: "subtitle-exact",
      calibrated: true,
    });
  });

  return sanitizeAndDedupeCues(cues);
}

export function parseFilterFileAuto(rawText, filenameHint = "") {
  const hint = String(filenameHint || "").toLowerCase();
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { format: "empty", cues: [] };

  if (hint.endsWith(".edl")) {
    return { format: "edl", cues: parseEdlText(trimmed) };
  }
  if (hint.endsWith(".mcf") || hint.endsWith(".json")) {
    return { format: hint.endsWith(".json") ? "json" : "mcf", cues: parseMcfText(trimmed) };
  }

  // Auto-detect format by content
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return { format: "json", cues: parseMcfText(trimmed) };
  }
  if (trimmed.includes("-->")) {
    // Distinguish WebVTT/MCF (has category:/action:/channel:) vs plain SRT/VTT dialogue
    if (/(?:^|\n)\s*(?:category|action|channel|severity)\s*:/i.test(trimmed)) {
      return { format: "mcf", cues: parseMcfText(trimmed) };
    }
    const parsed = extractMuteCuesFromSubtitles(trimmed);
    return { format: "srt", cues: parsed.cues };
  }
  return { format: "edl", cues: parseEdlText(trimmed) };
}
