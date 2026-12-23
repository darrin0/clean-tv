// ============================================================================
// Clean TV — Removable Audio Auto-Sync Module (src/audio-sync.js)
// To remove this feature in the future:
//   1. Delete src/audio-sync.js and js/audio-sync.js
//   2. Remove the /api/audio-sync route hook in src/worker.js
//   3. Remove the <div id="audioSyncSlot"> + initAudioSyncModule() call
//
// Transcribes a short ~9s room-audio clip via Cloudflare Workers AI Whisper,
// optionally identifies the movie/show via Gemini if title is omitted,
// matches the spoken dialogue against SubDL / OpenSubtitles .srt blocks to
// compute the exact live playback millisecond timestamp, loads AngelFin +
// SubDL filters into D1, and pushes set_manual_media straight to the TV!
// ============================================================================

import { parseSubtitleBlocks } from "./filters.js";
import { autoFetchSubtitleText } from "./subtitles.js";

const MAX_SYNC_AUDIO_BYTES = 2200000;

// In-isolate cache of parsed subtitle blocks so continuous re-syncs don't re-hit SubDL every time
const subtitleBlockCache = new Map(); // cacheKey -> { expiresAt, releaseName, provider, blocks }
const SUB_CACHE_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours

const STOP_WORDS = new Set([
  "the", "and", "that", "this", "with", "for", "you", "your", "have", "are",
  "was", "were", "not", "but", "what", "just", "like", "know", "about", "from",
  "they", "them", "there", "here", "been", "will", "would", "could", "should",
  "yeah", "okay", "right", "well", "into", "over", "out", "all", "can", "get",
]);

function tokenizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function getSubtitleCacheKey(title, season, episode, year) {
  return `${String(title || "").toLowerCase().trim()}::s${season || 0}e${episode || 0}::y${year || 0}`;
}

async function getCachedSubtitleBlocks(env, { title, season = 0, episode = 0, year = 0 }) {
  const key = getSubtitleCacheKey(title, season, episode, year);
  const cached = subtitleBlockCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  const fetched = await autoFetchSubtitleText(env, { title, season, episode, year });
  if (!fetched || !fetched.subtitleText) return null;

  const blocks = parseSubtitleBlocks(fetched.subtitleText);
  if (blocks.length === 0) return null;

  const entry = {
    expiresAt: Date.now() + SUB_CACHE_TTL_MS,
    provider: fetched.provider,
    releaseName: fetched.releaseName,
    blocks,
  };
  subtitleBlockCache.set(key, entry);
  // Keep isolate cache bounded
  if (subtitleBlockCache.size > 15) {
    const oldestKey = subtitleBlockCache.keys().next().value;
    if (oldestKey) subtitleBlockCache.delete(oldestKey);
  }
  return entry;
}

// Match Whisper transcript against sliding windows of 1..4 consecutive subtitle blocks
export function matchTranscriptToSubtitles(transcript, blocks, clipDurationMs = 9000, hintPositionMs = 0) {
  const qWords = tokenizeWords(transcript);
  if (qWords.length < 3 || !Array.isArray(blocks) || blocks.length === 0) {
    return null;
  }

  const qDistinct = qWords.filter((w) => !STOP_WORDS.has(w));
  const qSet = new Set(qWords);
  const qRareSet = new Set(qDistinct.length >= 2 ? qDistinct : qWords);

  // Build ordered bigrams from transcript for sequence-sensitive matching
  const qBigrams = new Set();
  for (let i = 0; i < qWords.length - 1; i++) {
    qBigrams.add(`${qWords[i]} ${qWords[i + 1]}`);
  }

  let best = null;

  for (let i = 0; i < blocks.length; i++) {
    let combinedText = "";
    const winStartMs = blocks[i].startMs;

    for (let span = 0; span < 4 && i + span < blocks.length; span++) {
      const blk = blocks[i + span];
      if (span > 0 && blk.endMs - winStartMs > clipDurationMs + 14000) break;
      combinedText = combinedText ? `${combinedText} ${blk.text}` : blk.text;

      const cWords = tokenizeWords(combinedText);
      if (cWords.length < 3) continue;

      let rareHits = 0;
      const cSet = new Set(cWords);
      for (const rw of qRareSet) {
        if (cSet.has(rw)) rareHits++;
      }
      if (rareHits < 2) continue;

      let allHits = 0;
      for (const w of qSet) {
        if (cSet.has(w)) allHits++;
      }

      let bigramHits = 0;
      if (qBigrams.size > 0) {
        for (let k = 0; k < cWords.length - 1; k++) {
          if (qBigrams.has(`${cWords[k]} ${cWords[k + 1]}`)) bigramHits++;
        }
      }

      const rareRecall = rareHits / Math.max(1, qRareSet.size);
      const wordRecall = allHits / Math.max(1, qSet.size);
      const precision = allHits / Math.max(1, cSet.size);
      const bigramScore = qBigrams.size > 0 ? bigramHits / qBigrams.size : 0;

      // Weighted confidence prioritizing exact phrase order (bigrams) + distinctive words
      let confidence = rareRecall * 0.42 + bigramScore * 0.33 + wordRecall * 0.15 + precision * 0.10;

      // Gentle proximity bonus during drift re-syncs (within ±45s of expected clock)
      if (hintPositionMs > 0 && Math.abs(blk.endMs - hintPositionMs) <= 45000) {
        confidence = Math.min(1.0, confidence + 0.08);
      }

      if (!best || confidence > best.confidence) {
        best = {
          confidence: Number(confidence.toFixed(3)),
          matchedStartMs: winStartMs,
          matchedEndMs: blk.endMs,
          matchedText: combinedText.slice(0, 180),
          rareHits,
          bigramHits,
        };
      }
    }
  }

  return best;
}

// Optional: Identify movie/show from spoken dialogue via Gemini when user didn't type a title
async function identifyTitleFromTranscript(env, transcript) {
  if (!env.GEMINI_API_KEY) return null;
  const clean = String(transcript || "").trim();
  if (tokenizeWords(clean).length < 5) return null;

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  const resp = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{
        role: "user",
        parts: [{
          text: `Identify the movie or TV show from this brief spoken dialogue excerpt if it is recognizable. Return ONLY JSON: {"identified": boolean, "title": "movie or show title", "season": 0, "episode": 0, "year": 0, "confidence": 0.0-1.0}. Only set identified=true if confidence >= 0.75.\n\nDialogue:\n"${clean.slice(0, 500)}"`,
        }],
      }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.0 },
    }),
  });
  if (!resp.ok) return null;

  const data = await resp.json();
  try {
    const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
    if (parsed.identified && parsed.title && Number(parsed.confidence) >= 0.72) {
      return {
        title: String(parsed.title).trim().slice(0, 140),
        season: Math.max(0, Math.floor(Number(parsed.season) || 0)),
        episode: Math.max(0, Math.floor(Number(parsed.episode) || 0)),
        year: Math.max(0, Math.floor(Number(parsed.year) || 0)),
        confidence: Number(parsed.confidence),
      };
    }
  } catch {
    // Ignore parse failure
  }
  return null;
}

export async function handleAudioSyncRequest(request, env, helpers) {
  const { readBoundedJson, jsonResponse, autoFetchAndStoreFilter } = helpers;

  if (!env.AI) {
    return jsonResponse({ ok: false, error: "Workers AI binding not configured" }, 503, request);
  }

  const body = await readBoundedJson(request, MAX_SYNC_AUDIO_BYTES);
  const audioBase64 = typeof body?.audioBase64 === "string" ? body.audioBase64.trim() : "";
  if (!audioBase64 || audioBase64.length < 200) {
    return jsonResponse({ ok: false, error: "Missing audio clip" }, 400, request);
  }

  const clipDurationMs = Math.min(24000, Math.max(2000, Math.round(Number(body?.clipDurationMs) || 14000)));
  const recordedEndEpochMs = Number(body?.recordedEndEpochMs) || Date.now();
  const deviceId = String(body?.deviceId || "").trim().slice(0, 64);
  const hintPositionMs = Math.max(0, Math.round(Number(body?.hintPositionMs) || 0));
  const autoPushToTv = body?.autoPushToTv !== false;

  let title = String(body?.title || "").trim().slice(0, 160);
  let season = Math.max(0, Math.min(99, Math.floor(Number(body?.season) || 0)));
  let episode = Math.max(0, Math.min(999, Math.floor(Number(body?.episode) || 0)));
  let year = Math.max(0, Math.min(2100, Math.floor(Number(body?.year) || 0)));

  // 1. Transcribe room audio clip with Cloudflare Workers AI Whisper
  let aiRes;
  try {
    aiRes = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
      audio: audioBase64,
      task: "transcribe",
      language: "en",
    });
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: `Whisper transcription failed: ${err instanceof Error ? err.message : String(err)}`,
    }, 502, request);
  }

  const transcript = String(aiRes?.text || "").trim();
  if (tokenizeWords(transcript).length < 3) {
    return jsonResponse({
      ok: true,
      synced: false,
      reason: "Too quiet or not enough speech heard — will listen again.",
      transcript,
    }, 200, request);
  }

  // 2. If user left title blank, try identifying via Gemini
  let autoIdentified = false;
  if (!title) {
    const guess = await identifyTitleFromTranscript(env, transcript);
    if (!guess) {
      return jsonResponse({
        ok: true,
        synced: false,
        reason: "Heard dialogue, but couldn't guess the title automatically. Enter the movie/show title once to lock the exact second.",
        transcript,
      }, 200, request);
    }
    title = guess.title;
    season = guess.season || season;
    episode = guess.episode || episode;
    year = guess.year || year;
    autoIdentified = true;
  }

  // 3. Fetch & cache English subtitles for the movie/episode
  const subData = await getCachedSubtitleBlocks(env, { title, season, episode, year });
  if (!subData) {
    return jsonResponse({
      ok: true,
      synced: false,
      title,
      transcript,
      reason: `Could not find subtitles on SubDL/OpenSubtitles for "${title}" to align the clock.`,
    }, 200, request);
  }

  // 4. Match spoken dialogue to exact subtitle block timestamp
  const match = matchTranscriptToSubtitles(transcript, subData.blocks, clipDurationMs, hintPositionMs);
  if (!match || match.confidence < 0.42) {
    return jsonResponse({
      ok: true,
      synced: false,
      title,
      transcript,
      confidence: match?.confidence || 0,
      reason: "Dialogue didn't match confidently yet — listening for clearer speech...",
    }, 200, request);
  }

  // Measure how many ms of silence/music happened AFTER the last spoken word in this clip
  let lastSpeechEndMs = clipDurationMs;
  if (Array.isArray(aiRes?.segments) && aiRes.segments.length > 0) {
    const segEnd = Number(aiRes.segments[aiRes.segments.length - 1]?.end);
    if (Number.isFinite(segEnd) && segEnd > 0) {
      lastSpeechEndMs = Math.min(clipDurationMs, Math.max(1000, Math.round(segEnd * 1000)));
    }
  } else if (Array.isArray(aiRes?.words) && aiRes.words.length > 0) {
    const wordEnd = Number(aiRes.words[aiRes.words.length - 1]?.end);
    if (Number.isFinite(wordEnd) && wordEnd > 0) {
      lastSpeechEndMs = Math.min(clipDurationMs, Math.max(1000, Math.round(wordEnd * 1000)));
    }
  }
  const tailAfterSpeechMs = Math.max(0, Math.min(clipDurationMs, clipDurationMs - lastSpeechEndMs));

  // Compensate for (a) silence after the last spoken word inside the clip + (b) processing/network latency
  const processingDelayMs = Math.max(0, Math.min(18000, Date.now() - recordedEndEpochMs));
  const livePositionMs = Math.max(0, Math.round(match.matchedEndMs + tailAfterSpeechMs + processingDelayMs));

  // 5. Ensure AngelFin + SubDL filters are loaded in D1 and push live sync command to TV
  let filterInfo = null;
  let pushedToTv = false;
  if (env.DB) {
    try {
      filterInfo = await autoFetchAndStoreFilter(env, {
        mediaKey: "",
        title,
        season,
        episode,
        year,
        saveToDb: true,
        useAngelFin: true,
        useSubtitles: true,
      });
    } catch {
      // Non-fatal
    }

    if (autoPushToTv && deviceId) {
      const command = {
        id: `cmd_sync_${Date.now()}`,
        type: "set_manual_media",
        title,
        season,
        episode,
        positionMs: livePositionMs,
        valueMs: 0,
        durationMs: 5000,
        createdAt: Date.now(),
      };
      await env.DB.prepare("UPDATE tv_devices SET pending_command_json = ? WHERE device_id = ?")
        .bind(JSON.stringify(command), deviceId)
        .run();
      pushedToTv = true;
    }
  }

  console.log(JSON.stringify({
    event: "tv_audio_sync_locked",
    title,
    livePositionMs,
    confidence: match.confidence,
    pushedToTv,
    autoIdentified,
  }));

  return jsonResponse({
    ok: true,
    synced: true,
    autoIdentified,
    title,
    season,
    episode,
    livePositionMs,
    confidence: match.confidence,
    transcript: transcript.slice(0, 220),
    matchedLine: match.matchedText,
    subtitleRelease: subData.releaseName,
    filterCueCount: filterInfo?.record?.cues?.length || 0,
    filterProvider: filterInfo?.provider || "",
    pushedToTv,
  }, 200, request);
}
