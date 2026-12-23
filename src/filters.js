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
    liveCaptionsEnabled: true,
    audioWhisperEnabled: true,
    autoSubtitleLookupEnabled: true,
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
