// ============================================================================
// Clean TV — Removable Room-Audio Auto-Sync Frontend Module (js/audio-sync.js)
// To remove this feature cleanly in the future:
//   1. Delete js/audio-sync.js and src/audio-sync.js
//   2. Remove <div id="audioSyncSlot"></div> from index.html
//   3. Remove the import + initAudioSyncModule(...) call in js/app.js
// ============================================================================

const TARGET_SR = 16000;
const DEFAULT_CLIP_MS = 14000; // 14s default bridges gaps in dialogue
const SILENCE_RMS = 0.004;
const DRIFT_RECHECK_MS = 210000; // Gentle 3.5-min drift check when locked
const RETRY_DELAY_MS = 2500;
const STORAGE_PREFS_KEY = "clean_tv_audio_sync_prefs_v1";

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_PREFS_KEY) || "{}");
  } catch {
    return {};
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota issues
  }
}

function downsampleToInt16(float32Input, inRate, outRate) {
  if (outRate >= inRate) {
    const out = new Int16Array(float32Input.length);
    for (let i = 0; i < float32Input.length; i++) {
      const s = Math.max(-1, Math.min(1, float32Input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.floor(float32Input.length / ratio));
  const out = new Int16Array(outLen);
  let outIdx = 0;
  let inIdx = 0;
  while (outIdx < outLen) {
    const nextIn = Math.min(float32Input.length, Math.round((outIdx + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let i = inIdx; i < nextIn; i++) {
      sum += float32Input[i];
      count++;
    }
    const avg = count > 0 ? sum / count : 0;
    const clamped = Math.max(-1, Math.min(1, avg));
    out[outIdx++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    inIdx = nextIn;
  }
  return out;
}

function encodeWavBase64(samples, sampleRate) {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(off, samples[i], true);
    off += 2;
  }
  const bytes = new Uint8Array(buffer);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function formatMsShort(ms) {
  const s = Math.max(0, Math.round(Number(ms) || 0) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export function initAudioSyncModule({ getDevices, apiFetch, showBanner, onSynced }) {
  const slot = document.getElementById("audioSyncSlot");
  if (!slot) return { onDevicesUpdated: () => {} };

  const prefs = loadPrefs();
  let running = false;
  let locked = false;
  let busy = false;
  let lastSyncAt = 0;
  let lastKnownPositionMs = 0;
  let stream = null;
  let audioCtx = null;
  let sourceNode = null;
  let procNode = null;
  let silentGain = null;
  let pcmChunks = [];
  let pcmSamplesTotal = 0;
  let maxRms = 0;
  let clipCaptureActive = false;
  let loopTimer = null;

  // Build self-contained UI card (no HTML dependencies outside #audioSyncSlot)
  const card = document.createElement("div");
  card.className = "card";
  card.style.marginBottom = "16px";

  const header = document.createElement("div");
  header.className = "card-header";
  const hWrap = document.createElement("div");
  const titleEl = document.createElement("h2");
  titleEl.className = "card-title";
  titleEl.textContent = "Auto-Sync via Room Audio (Prime / DRM Companion)";
  const subEl = document.createElement("p");
  subEl.className = "card-sub";
  subEl.textContent = "Listens to TV audio via your phone/PC mic, matches spoken dialogue to SubDL subtitles with speech-end + transit-time compensation, loads AngelFin blackouts, and locks your TV clock automatically.";
  hWrap.append(titleEl, subEl);

  const badge = document.createElement("span");
  badge.className = "pill pill-offline";
  badge.textContent = "Idle";
  header.append(hWrap, badge);
  card.appendChild(header);

  const row1 = document.createElement("div");
  row1.className = "meta-grid";

  const makeField = (labelText, el) => {
    const f = document.createElement("div");
    f.className = "field";
    const l = document.createElement("label");
    l.textContent = labelText;
    f.append(l, el);
    return f;
  };

  const deviceSel = document.createElement("select");
  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.placeholder = "Movie/Show title (blank = Gemini AI guess)";
  titleInput.value = prefs.lastTitle || "";

  const seWrap = document.createElement("div");
  seWrap.className = "field-mini-row";
  const seasonInput = document.createElement("input");
  seasonInput.type = "number";
  seasonInput.min = "0";
  seasonInput.max = "99";
  seasonInput.value = String(prefs.lastSeason || 0);
  const epInput = document.createElement("input");
  epInput.type = "number";
  epInput.min = "0";
  epInput.max = "999";
  epInput.value = String(prefs.lastEpisode || 0);
  const clipSel = document.createElement("select");
  [[10000, "10s"], [14000, "14s (Best)"], [18000, "18s (Quiet)"]].forEach(([ms, lbl]) => {
    const o = document.createElement("option");
    o.value = String(ms);
    o.textContent = lbl;
    o.selected = (Number(prefs.clipMs) || DEFAULT_CLIP_MS) === ms;
    clipSel.appendChild(o);
  });
  seWrap.append(makeField("Season", seasonInput), makeField("Episode", epInput), makeField("Listen Window", clipSel));

  row1.append(
    makeField("Target TV", deviceSel),
    makeField("Now Watching Title (optional)", titleInput),
    seWrap
  );
  card.appendChild(row1);

  const togglesRow = document.createElement("div");
  togglesRow.className = "row-actions";
  togglesRow.style.marginTop = "10px";

  const makeToggle = (labelTxt, checked) => {
    const lbl = document.createElement("label");
    lbl.className = "toggle-inline";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = checked;
    const sp = document.createElement("span");
    sp.textContent = labelTxt;
    lbl.append(chk, sp);
    return { lbl, chk };
  };

  const smartResync = makeToggle("Continuous Smart Re-Sync (auto re-locks on TV seek/drift)", prefs.smartResync !== false);
  const autoStart = makeToggle("Auto-Start When Dashboard Opens", Boolean(prefs.autoStart));
  togglesRow.append(smartResync.lbl, autoStart.lbl);
  card.appendChild(togglesRow);

  const actionsRow = document.createElement("div");
  actionsRow.className = "row-actions";
  actionsRow.style.marginTop = "12px";

  const startBtn = document.createElement("button");
  startBtn.type = "button";
  startBtn.className = "btn btn-primary btn-sm";
  startBtn.textContent = "Start Auto-Sync";

  const resyncNowBtn = document.createElement("button");
  resyncNowBtn.type = "button";
  resyncNowBtn.className = "btn btn-secondary btn-sm hidden";
  resyncNowBtn.textContent = "Re-Sync Now";

  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.className = "btn btn-danger btn-sm hidden";
  stopBtn.textContent = "Stop";

  actionsRow.append(startBtn, resyncNowBtn, stopBtn);
  card.appendChild(actionsRow);

  const statusLine = document.createElement("div");
  statusLine.className = "muted-note";
  statusLine.style.marginTop = "8px";
  statusLine.textContent = "Ready — ideal for Amazon Prime Video or any app that hides its movie clock.";
  card.appendChild(statusLine);

  slot.textContent = "";
  slot.appendChild(card);

  function getClipMs() {
    const v = Number(clipSel.value);
    return Number.isFinite(v) && v >= 6000 ? v : DEFAULT_CLIP_MS;
  }

  function persistCurrentPrefs() {
    savePrefs({
      autoStart: autoStart.chk.checked,
      smartResync: smartResync.chk.checked,
      lastTitle: titleInput.value.trim(),
      lastSeason: Number(seasonInput.value) || 0,
      lastEpisode: Number(epInput.value) || 0,
      clipMs: getClipMs(),
    });
  }

  autoStart.chk.addEventListener("change", persistCurrentPrefs);
  smartResync.chk.addEventListener("change", persistCurrentPrefs);
  titleInput.addEventListener("change", persistCurrentPrefs);
  clipSel.addEventListener("change", persistCurrentPrefs);

  function setUiState(badgeText, badgeClass, detailText) {
    badge.textContent = badgeText;
    badge.className = `pill ${badgeClass}`;
    if (detailText) statusLine.textContent = detailText;
    startBtn.classList.toggle("hidden", running);
    resyncNowBtn.classList.toggle("hidden", !running);
    stopBtn.classList.toggle("hidden", !running);
  }

  function refreshDeviceOptions() {
    const devices = getDevices() || [];
    const prev = deviceSel.value;
    deviceSel.textContent = "";
    if (devices.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No paired TVs yet";
      deviceSel.appendChild(opt);
      return;
    }
    devices.forEach((d) => {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = `${d.deviceName}${d.online ? " (Online)" : " (Offline)"}`;
      deviceSel.appendChild(opt);
    });
    if (prev && devices.some((d) => d.deviceId === prev)) {
      deviceSel.value = prev;
    } else {
      const firstOnline = devices.find((d) => d.online) || devices[0];
      if (firstOnline) deviceSel.value = firstOnline.deviceId;
    }
  }

  async function openMicPipeline() {
    if (stream && audioCtx) return true;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      setUiState("Unsupported", "pill-offline", "This browser does not support microphone capture.");
      return false;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AudioCtx();
      if (audioCtx.state === "suspended") await audioCtx.resume();
      sourceNode = audioCtx.createMediaStreamSource(stream);
      procNode = audioCtx.createScriptProcessor(4096, 1, 1);
      silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;

      procNode.onaudioprocess = (ev) => {
        if (!clipCaptureActive) return;
        const input = ev.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / Math.max(1, input.length));
        if (rms > maxRms) maxRms = rms;
        const pcm = downsampleToInt16(input, audioCtx.sampleRate, TARGET_SR);
        pcmChunks.push(pcm);
        pcmSamplesTotal += pcm.length;
      };

      sourceNode.connect(procNode);
      procNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      return true;
    } catch (err) {
      setUiState("Mic Needed", "pill-offline", "Allow microphone access to use Room-Audio Auto-Sync.");
      return false;
    }
  }

  function closeMicPipeline() {
    clipCaptureActive = false;
    try { if (procNode) procNode.disconnect(); } catch {}
    try { if (sourceNode) sourceNode.disconnect(); } catch {}
    try { if (silentGain) silentGain.disconnect(); } catch {}
    try { if (audioCtx) audioCtx.close(); } catch {}
    try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch {}
    procNode = null;
    sourceNode = null;
    silentGain = null;
    audioCtx = null;
    stream = null;
  }

  function captureOneClip(durationMs = CLIP_MS) {
    return new Promise((resolve) => {
      pcmChunks = [];
      pcmSamplesTotal = 0;
      maxRms = 0;
      clipCaptureActive = true;
      const startEpoch = Date.now();

      setTimeout(() => {
        clipCaptureActive = false;
        const endEpoch = Date.now();
        if (maxRms < SILENCE_RMS || pcmSamplesTotal < TARGET_SR * 2) {
          resolve({ silent: true, durationMs: endEpoch - startEpoch, endEpoch });
          return;
        }
        const combined = new Int16Array(pcmSamplesTotal);
        let off = 0;
        for (const c of pcmChunks) {
          combined.set(c, off);
          off += c.length;
        }
        resolve({
          silent: false,
          samples: combined,
          durationMs: endEpoch - startEpoch,
          endEpoch,
        });
      }, durationMs);
    });
  }

  async function runSyncCycle(reasonLabel = "Listening") {
    if (!running || busy) return;
    busy = true;
    try {
      const ok = await openMicPipeline();
      if (!ok) {
        stopSync();
        return;
      }

      const activeClipMs = getClipMs();
      setUiState("Listening", "pill-mute", `${reasonLabel} (${Math.round(activeClipMs / 1000)}s)... keep TV audio audible.`);
      const clip = await captureOneClip(activeClipMs);
      if (!running) return;

      if (clip.silent) {
        setUiState(locked ? "Locked (Quiet)" : "Waiting", locked ? "pill-online" : "pill-offline",
          "TV sounds quiet or paused — waiting for dialogue before syncing.");
        scheduleNextCycle(locked ? DRIFT_RECHECK_MS : RETRY_DELAY_MS);
        return;
      }

      setUiState("Matching", "pill-mute", "Transcribing with Whisper & aligning to subtitles...");
      const audioBase64 = encodeWavBase64(clip.samples, TARGET_SR);

      const expectedHint = locked && lastSyncAt > 0
        ? lastKnownPositionMs + (Date.now() - lastSyncAt)
        : 0;

      const data = await apiFetch("/api/audio-sync", {
        method: "POST",
        body: JSON.stringify({
          audioBase64,
          clipDurationMs: clip.durationMs,
          recordedEndEpochMs: clip.endEpoch,
          deviceId: deviceSel.value,
          title: titleInput.value.trim(),
          season: Number(seasonInput.value) || 0,
          episode: Number(epInput.value) || 0,
          hintPositionMs: expectedHint,
          autoPushToTv: true,
        }),
      });

      if (!running) return;

      if (data.synced) {
        locked = true;
        lastSyncAt = Date.now();
        lastKnownPositionMs = Number(data.livePositionMs) || 0;
        if (data.title && !titleInput.value.trim()) {
          titleInput.value = data.title;
          persistCurrentPrefs();
        }
        const pct = Math.round((Number(data.confidence) || 0) * 100);
        const filterMsg = data.filterCueCount > 0
          ? ` · ${data.filterCueCount} cues (${data.filterProvider})`
          : "";
        setUiState(
          "Synced",
          "pill-online",
          `Locked "${data.title}" @ ${formatMsShort(data.livePositionMs)} (${pct}% match)${filterMsg}${smartResync.chk.checked ? " · Smart Re-Sync armed" : ""}`
        );
        if (typeof onSynced === "function") onSynced(data);

        if (smartResync.chk.checked) {
          scheduleNextCycle(DRIFT_RECHECK_MS);
        } else {
          stopSync(true);
        }
      } else {
        setUiState(
          locked ? "Locked" : "Listening",
          locked ? "pill-online" : "pill-mute",
          data.reason || "No confident match yet — trying next clip..."
        );
        if (smartResync.chk.checked || !locked) {
          scheduleNextCycle(RETRY_DELAY_MS);
        }
      }
    } catch (err) {
      if (running) {
        setUiState("Retrying", "pill-offline", err.message || "Audio sync error");
        scheduleNextCycle(8000);
      }
    } finally {
      busy = false;
    }
  }

  function scheduleNextCycle(delayMs) {
    clearTimeout(loopTimer);
    if (!running) return;
    loopTimer = setTimeout(() => {
      if (running) runSyncCycle(locked ? "Drift check" : "Listening");
    }, delayMs);
  }

  function startSync() {
    persistCurrentPrefs();
    running = true;
    locked = false;
    clearTimeout(loopTimer);
    runSyncCycle("Listening");
  }

  function stopSync(keepStatus = false) {
    running = false;
    clearTimeout(loopTimer);
    closeMicPipeline();
    if (!keepStatus) {
      setUiState("Idle", "pill-offline", "Audio Auto-Sync stopped.");
    } else {
      startBtn.classList.remove("hidden");
      resyncNowBtn.classList.add("hidden");
      stopBtn.classList.add("hidden");
    }
  }

  startBtn.addEventListener("click", startSync);
  resyncNowBtn.addEventListener("click", () => {
    clearTimeout(loopTimer);
    runSyncCycle("Re-syncing");
  });
  stopBtn.addEventListener("click", () => stopSync(false));

  refreshDeviceOptions();

  // Auto-start cleanly on open if user enabled "Auto-Start When Dashboard Opens"
  if (autoStart.chk.checked) {
    setTimeout(() => {
      if (!running && autoStart.chk.checked) {
        startSync();
      }
    }, 1200);
  }

  return {
    onDevicesUpdated() {
      refreshDeviceOptions();
      // If TV signaled a seek/rewind (needsResync) while Smart Re-Sync is running, re-sync right away!
      if (!running || busy || !smartResync.chk.checked) return;
      const selected = (getDevices() || []).find((d) => d.deviceId === deviceSel.value);
      if (selected?.nowPlaying?.needsResync && Date.now() - lastSyncAt > 12000) {
        clearTimeout(loopTimer);
        runSyncCycle("TV seek detected — re-syncing");
      }
    },
  };
}
