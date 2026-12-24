// ============================================================================
// Clean TV — Parent Dashboard & Live TV Companion Client
// ============================================================================

// Removable Room-Audio Auto-Sync module (delete import + init call to remove)
import { initAudioSyncModule } from "./audio-sync.js";

const CATEGORY_LABELS = {
  language: "Language",
  immodesty: "Immodesty",
  violence: "Violence",
  scary: "Scary / Intense",
  substance: "Substance",
  custom: "Custom",
};

const SOURCE_LABELS = {
  "ai-adjusted": "AI + Adjusted",
  "ai": "AI Exact",
  "subtitle-exact": "Subtitle Exact",
  "manual": "Manual",
  "caption-est": "Caption Est.",
};

const AGE_PRESETS = {
  strict_under_10: {
    language: { enabled: true, minSeverity: "mild", action: "mute" },
    immodesty: { enabled: true, minSeverity: "mild", action: "blackout" },
    violence: { enabled: true, minSeverity: "mild", action: "both" },
    scary: { enabled: true, minSeverity: "mild", action: "both" },
    substance: { enabled: true, minSeverity: "mild", action: "blackout" },
    custom: { enabled: true, minSeverity: "mild", action: "both" },
  },
  tweens_10_13: {
    language: { enabled: true, minSeverity: "mild", action: "mute" },
    immodesty: { enabled: true, minSeverity: "mild", action: "blackout" },
    violence: { enabled: true, minSeverity: "moderate", action: "both" },
    scary: { enabled: true, minSeverity: "moderate", action: "both" },
    substance: { enabled: true, minSeverity: "moderate", action: "blackout" },
    custom: { enabled: true, minSeverity: "mild", action: "both" },
  },
  family_teen: {
    language: { enabled: true, minSeverity: "moderate", action: "mute" },
    immodesty: { enabled: true, minSeverity: "mild", action: "blackout" },
    violence: { enabled: true, minSeverity: "severe", action: "blackout" },
    scary: { enabled: false, minSeverity: "severe", action: "blackout" },
    substance: { enabled: false, minSeverity: "severe", action: "blackout" },
    custom: { enabled: true, minSeverity: "mild", action: "both" },
  },
};

const state = {
  parentToken: sessionStorage.getItem("clean_tv_parent_token") || "",
  pinConfigured: true,
  subtitleProviders: { opensubtitlesConfigured: false, subdlConfigured: false, anyConfigured: false },
  settings: null,
  devices: [],
  titles: [],
  selectedTitle: null,
  editingCues: [],
  builderCues: [],
  liveBlackoutMarks: new Map(), // deviceId -> { mediaKey, title, startMs, category }
  couchCategory: "immodesty",
};

// --- Formatting & Parsing Helpers ---

function formatMs(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = safe / 1000;
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = (totalSec % 60).toFixed(1).padStart(4, "0");
  return `${hrs}:${String(mins).padStart(2, "0")}:${secs}`;
}

function parseTimeStringToMs(raw) {
  const s = String(raw || "").trim();
  const parts = s.split(":").map((p) => p.trim());
  if (parts.length === 1 && /^\d+(?:\.\d+)?$/.test(parts[0])) {
    return Math.round(Number(parts[0]) * 1000);
  }
  if (parts.length === 2) {
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    if (Number.isFinite(mins) && Number.isFinite(secs)) {
      return Math.round((mins * 60 + secs) * 1000);
    }
  }
  if (parts.length === 3) {
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    if (Number.isFinite(hrs) && Number.isFinite(mins) && Number.isFinite(secs)) {
      return Math.round((hrs * 3600 + mins * 60 + secs) * 1000);
    }
  }
  return null;
}

function showBanner(message, isError = false) {
  const el = document.getElementById("statusBanner");
  if (!el) return;
  el.textContent = message;
  el.className = isError ? "status-banner error" : "status-banner";
  clearTimeout(showBanner._timer);
  showBanner._timer = setTimeout(() => {
    el.classList.add("hidden");
  }, 5500);
}

async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (state.parentToken) {
    headers.set("Authorization", `Bearer ${state.parentToken}`);
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// --- Tabs & Parent PIN Lock ---

function initTabs() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${target}`));
      if (target === "parent" && state.parentToken) {
        loadAuditLog();
      }
    });
  });
}

function updateParentLockUi() {
  const unlocked = Boolean(state.parentToken);
  const lockBtn = document.getElementById("parentLockBtn");
  if (lockBtn) {
    lockBtn.textContent = unlocked ? "Lock Parent Mode" : "Unlock Parent PIN";
  }
  document.getElementById("parentLockedNotice")?.classList.toggle("hidden", unlocked);
  document.getElementById("parentControlsContent")?.classList.toggle("hidden", !unlocked);
  document.getElementById("deleteTitleBtn")?.classList.toggle("hidden", !unlocked || !state.selectedTitle?.mediaKey);
}

function openPinModal() {
  const modal = document.getElementById("pinModal");
  const input = document.getElementById("pinInput");
  if (!modal || !input) return;
  input.value = "";
  modal.classList.remove("hidden");
  input.focus();
}

function closePinModal() {
  document.getElementById("pinModal")?.classList.add("hidden");
}

async function handleUnlockSubmit(ev) {
  ev.preventDefault();
  const pin = document.getElementById("pinInput").value.trim();
  try {
    const data = await apiFetch("/api/parent/unlock", {
      method: "POST",
      body: JSON.stringify({ pin }),
    });
    state.parentToken = data.token;
    sessionStorage.setItem("clean_tv_parent_token", data.token);
    closePinModal();
    updateParentLockUi();
    showBanner(data.devMode ? "Unlocked in setup mode (set PARENT_PIN secret in Cloudflare)." : "Parent Controls unlocked.");
    renderDevices();
    await loadParentSettings();
    await loadAuditLog();
  } catch (err) {
    showBanner(err.message || "Incorrect PIN", true);
  }
}

// --- Library Stats ---

async function loadStats() {
  try {
    const data = await apiFetch("/api/filters/stats");
    const pill = document.getElementById("statsPill");
    if (pill) {
      pill.textContent = `${data.totalTitles} Titles · ${data.calibratedTitles} Calibrated`;
    }
  } catch {
    const pill = document.getElementById("statsPill");
    if (pill) pill.textContent = "DB Pending Setup";
  }
}

// --- Tab 1: Live TV Companion ---

let audioSyncController = null;

async function loadDevices() {
  try {
    const data = await apiFetch("/api/devices");
    state.devices = Array.isArray(data.devices) ? data.devices : [];
    renderDevices();
    audioSyncController?.onDevicesUpdated();
  } catch {
    renderDevices();
  }
}

async function deletePairedDevice(device) {
  if (!state.parentToken) {
    openPinModal();
    return;
  }
  try {
    await apiFetch(`/api/devices?deviceId=${encodeURIComponent(device.deviceId)}`, {
      method: "DELETE",
    });
    showBanner(`Removed "${device.deviceName}" (${device.deviceId.slice(0, 6)}).`);
    await loadDevices();
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function sendRemoteCommand(deviceId, payload) {
  if (!state.parentToken) {
    openPinModal();
    return;
  }
  try {
    const data = await apiFetch("/api/devices/remote", {
      method: "POST",
      body: JSON.stringify({ deviceId, ...payload }),
    });
    showBanner(`Sent command to TV (Sync Offset: ${data.syncOffsetMs >= 0 ? "+" : ""}${data.syncOffsetMs}ms).`);
    await loadDevices();
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function quickRecordMuteNow(device) {
  const np = device.nowPlaying || {};
  if (!np.title) {
    showBanner("No active movie/show title detected on this TV yet.", true);
    return;
  }
  const posMs = Math.max(0, Number(np.positionMs) || 0);
  const cue = {
    id: `manual_live_${Date.now()}`,
    action: "mute",
    category: "language",
    severity: "moderate",
    startMs: Math.max(0, posMs - 1200),
    endMs: posMs + 500,
    label: "Marked live",
    note: `Marked live from ${device.deviceName}`,
    source: "manual",
    calibrated: true,
  };
  try {
    await apiFetch("/api/filters", {
      method: "POST",
      body: JSON.stringify({
        mediaKey: np.mediaKey || "",
        title: np.title,
        merge: true,
        cues: [cue],
      }),
    });
    if (state.parentToken) {
      await sendRemoteCommand(device.deviceId, { type: "reload_filters" });
    }
    showBanner(`Saved live mute cue at ${formatMs(cue.startMs)} for "${np.title}".`);
    await loadLibrary();
    await loadStats();
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function toggleLiveBlackoutMark(device) {
  const np = device.nowPlaying || {};
  if (!np.title) {
    showBanner("No active movie/show title detected on this TV yet.", true);
    return;
  }
  const existing = state.liveBlackoutMarks.get(device.deviceId);
  const posMs = Math.max(0, Number(np.positionMs) || 0);

  if (!existing) {
    const category = state.couchCategory || "immodesty";
    state.liveBlackoutMarks.set(device.deviceId, {
      mediaKey: np.mediaKey || "",
      title: np.title,
      startMs: Math.max(0, posMs - 300),
      category,
    });
    // Shield TV screen immediately while marking if Parent PIN is unlocked
    if (state.parentToken) {
      apiFetch("/api/devices/remote", {
        method: "POST",
        body: JSON.stringify({ deviceId: device.deviceId, type: "force_blackout", durationMs: 120000 }),
      }).catch(() => {});
    }
    showBanner(`TV shielded & blackout START marked at ${formatMs(posMs)}. Tap "End & Save Blackout" when scene finishes.`);
    renderDevices();
    return;
  }

  state.liveBlackoutMarks.delete(device.deviceId);
  const endMs = Math.max(existing.startMs + 1000, posMs + 300);
  const cue = {
    id: `manual_blk_${Date.now()}`,
    action: "both",
    category: existing.category || "immodesty",
    severity: "moderate",
    startMs: existing.startMs,
    endMs,
    label: `${CATEGORY_LABELS[existing.category] || "Scene"} filtered`,
    note: `Recorded live on ${device.deviceName}`,
    source: "manual",
    calibrated: true,
  };

  try {
    await apiFetch("/api/filters", {
      method: "POST",
      body: JSON.stringify({
        mediaKey: existing.mediaKey,
        title: existing.title,
        merge: true,
        cues: [cue],
      }),
    });
    if (state.parentToken) {
      await apiFetch("/api/devices/remote", {
        method: "POST",
        body: JSON.stringify({ deviceId: device.deviceId, type: "clear_force" }),
      }).catch(() => {});
      await sendRemoteCommand(device.deviceId, { type: "reload_filters" });
    }
    showBanner(`Saved blackout+mute cue (${formatMs(cue.startMs)} – ${formatMs(cue.endMs)}) for "${existing.title}".`);
    renderDevices();
    await loadLibrary();
    await loadStats();
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function autoLoadSubtitlesForDevice(device) {
  const np = device.nowPlaying || {};
  if (!np.title) {
    showBanner("Start playing a movie or show on the TV first.", true);
    return;
  }
  showBanner(`Searching AngelFin & subtitles for "${np.title}"...`);
  try {
    const data = await apiFetch("/api/auto-fetch-subtitles", {
      method: "POST",
      body: JSON.stringify({
        mediaKey: np.mediaKey || "",
        title: np.title,
        durationMs: Number(np.durationMs) || 0,
        saveToDb: true,
        mode: "all",
      }),
    });
    if (state.parentToken) {
      await sendRemoteCommand(device.deviceId, { type: "reload_filters" });
    }
    showBanner(`Auto-loaded ${data.cueCount} cues via ${data.provider} for "${np.title}"!`);
    await loadLibrary();
    await loadStats();
  } catch (err) {
    showBanner(err.message, true);
  }
}

function renderDevices() {
  const container = document.getElementById("devicesList");
  if (!container) return;
  container.textContent = "";

  if (state.devices.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No TVs paired yet. Open Clean TV on your Android TV or Fire TV and enter its 6-digit pairing code.";
    container.appendChild(empty);
    return;
  }

  for (const dev of state.devices) {
    const np = dev.nowPlaying || {};
    const card = document.createElement("div");
    card.className = "device-card";

    const top = document.createElement("div");
    top.className = "device-top";

    const name = document.createElement("div");
    name.className = "device-name";
    name.textContent = `${dev.deviceName}`;

    const rightControls = document.createElement("div");
    rightControls.className = "row-actions";

    const status = document.createElement("span");
    status.className = `pill ${dev.online ? "pill-online" : "pill-offline"}`;
    status.textContent = dev.online ? "Online" : "Offline";

    const delDevBtn = document.createElement("button");
    delDevBtn.type = "button";
    delDevBtn.className = "btn btn-danger btn-sm";
    delDevBtn.textContent = "Delete";
    delDevBtn.title = `Remove device ${dev.deviceId}`;
    delDevBtn.addEventListener("click", () => deletePairedDevice(dev));

    rightControls.append(status, delDevBtn);
    top.append(name, rightControls);
    card.appendChild(top);

    const box = document.createElement("div");
    box.className = "now-playing-box";

    const line1 = document.createElement("div");
    const appLabel = np.appName || np.appPackage || "Idle";
    line1.textContent = np.title
      ? `Playing: ${np.title} (${appLabel})`
      : `App: ${appLabel} · Waiting for playback`;

    const line2 = document.createElement("div");
    line2.className = "muted-note";
    const flags = [];
    if (np.blackoutActive) flags.push("BLACKOUT ON");
    if (np.muteActive) flags.push("MUTED");
    const flagStr = flags.length ? ` · ${flags.join(" + ")}` : "";
    line2.textContent = `Time: ${formatMs(np.positionMs)} · Cues: ${np.activeCueCount || 0} · Sync: ${dev.syncOffsetMs >= 0 ? "+" : ""}${dev.syncOffsetMs}ms · ${np.filterStatus || "Armed"}${flagStr}`;

    box.append(line1, line2);
    card.appendChild(box);

    const makeBtn = (label, cls, handler) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn btn-sm ${cls}`;
      b.textContent = label;
      b.addEventListener("click", handler);
      return b;
    };

    const isMarkingBlackout = state.liveBlackoutMarks.has(dev.deviceId);

    // Couch One-Tap Marking Bar
    const couchBar = document.createElement("div");
    couchBar.className = "couch-bar";
    const catSelect = document.createElement("select");
    [["immodesty", "Immodesty"], ["violence", "Violence"], ["scary", "Scary"], ["substance", "Substance"]].forEach(([v, t]) => {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      o.selected = state.couchCategory === v;
      catSelect.appendChild(o);
    });
    catSelect.addEventListener("change", (ev) => { state.couchCategory = ev.target.value; });

    couchBar.append(
      catSelect,
      makeBtn("Mark Swear (-1.2s)", "btn-secondary", () => quickRecordMuteNow(dev)),
      makeBtn(
        isMarkingBlackout ? "End & Save Blackout" : "Shield & Start Blackout",
        isMarkingBlackout ? "btn-danger" : "btn-primary",
        () => toggleLiveBlackoutMark(dev)
      )
    );
    card.appendChild(couchBar);

    const strip = document.createElement("div");
    strip.className = "remote-strip";
    strip.append(
      makeBtn("-250ms", "btn-secondary", () => sendRemoteCommand(dev.deviceId, { type: "nudge_sync_offset", deltaMs: -250 })),
      makeBtn("+250ms", "btn-secondary", () => sendRemoteCommand(dev.deviceId, { type: "nudge_sync_offset", deltaMs: 250 })),
      makeBtn("Auto-Load Filters", "btn-secondary", () => autoLoadSubtitlesForDevice(dev)),
      makeBtn("Blackout 5s", "btn-secondary", () => sendRemoteCommand(dev.deviceId, { type: "force_blackout", durationMs: 5000 })),
      makeBtn("Mute 5s", "btn-secondary", () => sendRemoteCommand(dev.deviceId, { type: "force_mute", durationMs: 5000 })),
      makeBtn("Clear", "btn-secondary", () => sendRemoteCommand(dev.deviceId, { type: "clear_force" }))
    );

    card.appendChild(strip);

    // Manual "Set Now Watching" Sync Row (for apps like Amazon Prime Video that hide MediaSession)
    const syncForm = document.createElement("form");
    syncForm.className = "couch-bar";
    syncForm.style.marginTop = "8px";
    syncForm.style.marginBottom = "0";

    const titleIn = document.createElement("input");
    titleIn.type = "text";
    titleIn.placeholder = "Movie/Show title (for Prime Video)";
    titleIn.style.flex = "2";
    titleIn.style.minWidth = "160px";

    const timeIn = document.createElement("input");
    timeIn.type = "text";
    timeIn.placeholder = "Time (e.g. 0:00:00)";
    timeIn.value = "0:00:00";
    timeIn.style.width = "105px";

    const syncBtn = document.createElement("button");
    syncBtn.type = "submit";
    syncBtn.className = "btn btn-sm btn-secondary";
    syncBtn.textContent = "Sync Movie";

    syncForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const title = titleIn.value.trim();
      const posMs = parseTimeStringToMs(timeIn.value) ?? 0;
      sendRemoteCommand(dev.deviceId, {
        type: "set_manual_media",
        title,
        positionMs: posMs,
      });
    });

    syncForm.append(titleIn, timeIn, syncBtn);
    card.appendChild(syncForm);
    container.appendChild(card);
  }
}

async function handlePairSubmit(ev) {
  ev.preventDefault();
  if (!state.parentToken) {
    openPinModal();
    return;
  }
  const pairingCode = document.getElementById("pairCodeInput").value.trim();
  const deviceName = document.getElementById("pairNameInput").value.trim() || "Living Room TV";
  try {
    const data = await apiFetch("/api/devices/pair", {
      method: "POST",
      body: JSON.stringify({ pairingCode, deviceName }),
    });
    document.getElementById("pairCodeInput").value = "";
    showBanner(`Paired "${data.device.deviceName}" successfully!`);
    await loadDevices();
  } catch (err) {
    showBanner(err.message, true);
  }
}

// --- Tab 2: Filter Library & Cue Editor ---

async function loadLibrary(query = "") {
  try {
    const data = await apiFetch(`/api/filters/search?q=${encodeURIComponent(query)}`);
    state.titles = Array.isArray(data.items) ? data.items : [];
    renderLibraryList();
  } catch {
    renderLibraryList();
  }
}

function renderLibraryList() {
  const list = document.getElementById("libraryList");
  if (!list) return;
  list.textContent = "";

  if (state.titles.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No saved titles yet. Click '+ New Title' or scan a subtitle file.";
    list.appendChild(empty);
    return;
  }

  for (const item of state.titles) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "title-item" + (state.selectedTitle?.mediaKey === item.mediaKey ? " selected" : "");

    const name = document.createElement("div");
    name.className = "title-item-name";
    const se = item.mediaType === "episode" && (item.season || item.episode)
      ? ` (S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")})`
      : "";
    name.textContent = `${item.title}${se}`;

    const meta = document.createElement("div");
    meta.className = "title-item-meta";
    const mutes = item.cues.filter((c) => c.action === "mute" || c.action === "both").length;
    const blackouts = item.cues.filter((c) => c.action === "blackout" || c.action === "both").length;
    meta.textContent = `${blackouts} blackouts · ${mutes} mutes · ${item.allAiVerified ? "AI Verified" : item.calibrated ? "Calibrated" : "Draft"}`;

    btn.append(name, meta);
    btn.addEventListener("click", () => selectTitleForEditing(item));
    list.appendChild(btn);
  }
}

function selectTitleForEditing(record) {
  state.selectedTitle = record;
  state.editingCues = record ? record.cues.map((c) => ({ ...c })) : [];

  document.getElementById("editorHeading").textContent = record ? record.title : "New Movie / Episode Filter";
  document.getElementById("editorSub").textContent = record
    ? `Key: ${record.mediaKey} · Revision #${record.revision}`
    : "Enter title details and add exact blackout & mute timestamp cues.";
  document.getElementById("metaTitle").value = record?.title || "";
  document.getElementById("metaType").value = record?.mediaType || "movie";
  document.getElementById("metaSeries").value = record?.seriesName || "";
  document.getElementById("metaSeason").value = record?.season || 0;
  document.getElementById("metaEpisode").value = record?.episode || 0;
  document.getElementById("metaYear").value = record?.year || 0;

  updateParentLockUi();
  renderLibraryList();
  renderCueTable();
}

function renderCueTable() {
  const tbody = document.getElementById("cueTableBody");
  if (!tbody) return;
  tbody.textContent = "";

  state.editingCues.sort((a, b) => a.startMs - b.startMs);

  const summary = document.getElementById("editorCueSummary");
  if (summary) {
    const bCount = state.editingCues.filter((c) => c.action === "blackout" || c.action === "both").length;
    const mCount = state.editingCues.filter((c) => c.action === "mute" || c.action === "both").length;
    summary.textContent = `${state.editingCues.length} total cues (${bCount} video blackouts, ${mCount} audio mutes)`;
  }

  if (state.editingCues.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "empty-cell";
    td.textContent = "No cues yet. Add a timestamp cue above or import subtitles.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  state.editingCues.forEach((cue, idx) => {
    const tr = document.createElement("tr");

    const tdStart = document.createElement("td");
    tdStart.textContent = formatMs(cue.startMs);

    const tdEnd = document.createElement("td");
    tdEnd.textContent = formatMs(cue.endMs);

    const tdAct = document.createElement("td");
    const actPill = document.createElement("span");
    actPill.className = `pill pill-${cue.action}`;
    actPill.textContent = cue.action;
    tdAct.appendChild(actPill);

    const tdCat = document.createElement("td");
    tdCat.textContent = `${CATEGORY_LABELS[cue.category] || cue.category} (${cue.severity})`;

    const tdLbl = document.createElement("td");
    tdLbl.textContent = cue.label || "—";

    const tdSrc = document.createElement("td");
    const srcPill = document.createElement("span");
    srcPill.className = "pill pill-source";
    srcPill.textContent = SOURCE_LABELS[cue.source] || cue.source;
    tdSrc.appendChild(srcPill);

    const tdDel = document.createElement("td");
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger btn-sm";
    delBtn.textContent = "Remove";
    delBtn.addEventListener("click", () => {
      state.editingCues.splice(idx, 1);
      renderCueTable();
    });
    tdDel.appendChild(delBtn);

    tr.append(tdStart, tdEnd, tdAct, tdCat, tdLbl, tdSrc, tdDel);
    tbody.appendChild(tr);
  });
}

function handleAddCueSubmit(ev) {
  ev.preventDefault();
  const startMs = parseTimeStringToMs(document.getElementById("cueStart").value);
  const endMs = parseTimeStringToMs(document.getElementById("cueEnd").value);
  if (startMs === null || endMs === null || endMs <= startMs) {
    showBanner("Enter valid Start and End times (e.g. 0:14:22.5 to 0:14:26.0).", true);
    return;
  }
  const action = document.getElementById("cueAction").value;
  const category = document.getElementById("cueCategory").value;
  const severity = document.getElementById("cueSeverity").value;
  const label = document.getElementById("cueLabel").value.trim() || category;

  state.editingCues.push({
    id: `manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    action,
    category,
    severity,
    startMs,
    endMs,
    label,
    note: "",
    source: "manual",
    calibrated: true,
  });

  document.getElementById("cueStart").value = "";
  document.getElementById("cueEnd").value = "";
  document.getElementById("cueLabel").value = "";
  renderCueTable();
}

async function handleSaveTitle() {
  const title = document.getElementById("metaTitle").value.trim();
  if (!title) {
    showBanner("Enter a Movie or Episode title first.", true);
    return;
  }
  const payload = {
    mediaKey: state.selectedTitle?.mediaKey || "",
    title,
    mediaType: document.getElementById("metaType").value,
    seriesName: document.getElementById("metaSeries").value.trim(),
    season: Number(document.getElementById("metaSeason").value) || 0,
    episode: Number(document.getElementById("metaEpisode").value) || 0,
    year: Number(document.getElementById("metaYear").value) || 0,
    calibrated: true,
    replaceAll: true,
    merge: false,
    cues: state.editingCues,
  };

  try {
    const data = await apiFetch("/api/filters", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    showBanner(`Saved "${data.record.title}" (${data.record.cues.length} cues) to shared Clean TV database.`);
    await loadLibrary();
    await loadStats();
    selectTitleForEditing(data.record);
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function handleDeleteTitle() {
  if (!state.selectedTitle?.mediaKey) return;
  if (!state.parentToken) {
    openPinModal();
    return;
  }
  try {
    await apiFetch(`/api/filters?key=${encodeURIComponent(state.selectedTitle.mediaKey)}`, {
      method: "DELETE",
    });
    showBanner(`Deleted "${state.selectedTitle.title}".`);
    selectTitleForEditing(null);
    await loadLibrary();
    await loadStats();
  } catch (err) {
    showBanner(err.message, true);
  }
}

function handleExportEdl() {
  const title = document.getElementById("metaTitle").value.trim() || "clean-tv-filter";
  const lines = state.editingCues
    .slice()
    .sort((a, b) => a.startMs - b.startMs)
    .map((c) => {
      const startSec = (c.startMs / 1000).toFixed(2);
      const endSec = (c.endMs / 1000).toFixed(2);
      const code = c.action === "mute" ? 1 : (c.action === "blackout" ? 3 : 0);
      const note = `${c.category}${c.label ? `: ${c.label}` : ""}`;
      return `${startSec}\t${endSec}\t${code}\t# ${note}`;
    });
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.edl`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function handleExportJson() {
  const title = document.getElementById("metaTitle").value.trim() || "clean-tv-filter";
  const payload = {
    title,
    mediaType: document.getElementById("metaType").value,
    season: Number(document.getElementById("metaSeason").value) || 0,
    episode: Number(document.getElementById("metaEpisode").value) || 0,
    cues: state.editingCues,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.cleantv.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- Tab 3: Subtitle & AI Builder ---

function renderBuilderPreview() {
  const tbody = document.getElementById("builderPreviewBody");
  const saveBtn = document.getElementById("saveBuilderCuesBtn");
  if (!tbody) return;
  tbody.textContent = "";

  saveBtn?.classList.toggle("hidden", state.builderCues.length === 0);

  if (state.builderCues.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "empty-cell";
    td.textContent = "No generated cues yet.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  state.builderCues.forEach((cue, idx) => {
    const tr = document.createElement("tr");

    const tdTime = document.createElement("td");
    tdTime.textContent = `${formatMs(cue.startMs)} – ${formatMs(cue.endMs)}`;

    const tdAct = document.createElement("td");
    const pill = document.createElement("span");
    pill.className = `pill pill-${cue.action}`;
    pill.textContent = cue.action;
    tdAct.appendChild(pill);

    const tdCat = document.createElement("td");
    tdCat.textContent = CATEGORY_LABELS[cue.category] || cue.category;

    const tdLbl = document.createElement("td");
    tdLbl.textContent = cue.label || "—";

    const tdDel = document.createElement("td");
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger btn-sm";
    delBtn.textContent = "X";
    delBtn.addEventListener("click", () => {
      state.builderCues.splice(idx, 1);
      renderBuilderPreview();
    });
    tdDel.appendChild(delBtn);

    tr.append(tdTime, tdAct, tdCat, tdLbl, tdDel);
    tbody.appendChild(tr);
  });
}

async function handleAutoFetchSubtitles() {
  const title = document.getElementById("builderTitle").value.trim();
  if (!title) {
    showBanner("Enter a Movie or Show Title first.", true);
    return;
  }
  showBanner(`Searching AngelFin Community & Subtitles for "${title}"...`);
  try {
    const data = await apiFetch("/api/auto-fetch-subtitles", {
      method: "POST",
      body: JSON.stringify({
        title,
        season: Number(document.getElementById("builderSeason").value) || 0,
        episode: Number(document.getElementById("builderEpisode").value) || 0,
        year: Number(document.getElementById("builderYear").value) || 0,
        saveToDb: false,
        mode: "all",
      }),
    });
    state.builderCues = data.cues || [];
    const blackouts = state.builderCues.filter((c) => c.action === "blackout" || c.action === "both").length;
    const mutes = state.builderCues.filter((c) => c.action === "mute" || c.action === "both").length;
    document.getElementById("builderSummary").textContent =
      `Fetched via ${data.provider} (${data.releaseName}) → ${blackouts} video blackouts, ${mutes} audio mutes (${state.builderCues.length} total cues).`;
    renderBuilderPreview();
    showBanner(`Found ${state.builderCues.length} cues via ${data.provider}! Click "Save to Library" to store.`);
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function handleImportFilterFile(filenameHint = "") {
  const content = document.getElementById("subtitleTextInput").value.trim();
  if (!content) {
    showBanner("Upload or paste an .edl, .mcf, or .json filter file first.", true);
    return;
  }
  try {
    const data = await apiFetch("/api/import-filter-file", {
      method: "POST",
      body: JSON.stringify({ content, filename: filenameHint }),
    });
    state.builderCues = data.cues || [];
    document.getElementById("builderSummary").textContent =
      `Parsed ${data.format.toUpperCase()} → loaded ${state.builderCues.length} blackout/mute cues.`;
    renderBuilderPreview();
    showBanner(`Imported ${state.builderCues.length} cues from ${data.format.toUpperCase()}! Click "Save to Library" to store.`);
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function handlePullFilterUrl() {
  const url = document.getElementById("filterUrlInput").value.trim();
  if (!url) {
    showBanner("Enter a public https:// URL to an .edl, .mcf, or .json file.", true);
    return;
  }
  showBanner("Pulling filter file from URL...");
  try {
    const data = await apiFetch("/api/import-filter-file", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
    state.builderCues = data.cues || [];
    document.getElementById("builderSummary").textContent =
      `Pulled ${data.format.toUpperCase()} from URL → loaded ${state.builderCues.length} blackout/mute cues.`;
    renderBuilderPreview();
    showBanner(`Pulled ${state.builderCues.length} cues (${data.format.toUpperCase()})! Enter a title and click "Save to Library".`);
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function handleParseSubtitles() {
  const subtitleText = document.getElementById("subtitleTextInput").value.trim();
  if (!subtitleText) {
    showBanner("Upload or paste .srt / .vtt subtitles first.", true);
    return;
  }
  try {
    const data = await apiFetch("/api/parse-subtitles", {
      method: "POST",
      body: JSON.stringify({ subtitleText }),
    });
    state.builderCues = data.cues || [];
    document.getElementById("builderSummary").textContent =
      `Scanned ${data.totalBlocks} subtitle blocks → found ${state.builderCues.length} exact mute cues.`;
    renderBuilderPreview();
    showBanner(`Found ${state.builderCues.length} exact profanity mute cues from subtitles.`);
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function handleAiGenerate() {
  const title = document.getElementById("builderTitle").value.trim();
  const subtitleText = document.getElementById("subtitleTextInput").value.trim();
  const notes = document.getElementById("sceneNotesInput").value.trim();
  if (!title && !subtitleText && !notes) {
    showBanner("Provide subtitles or scene timestamp notes for Gemini AI.", true);
    return;
  }
  showBanner("Analyzing with Gemini AI...");
  try {
    const data = await apiFetch("/api/ai-generate-filters", {
      method: "POST",
      body: JSON.stringify({ title, subtitleText, notes }),
    });
    state.builderCues = data.cues || [];
    document.getElementById("builderSummary").textContent =
      `Generated ${state.builderCues.length} cues via ${data.provider}.`;
    renderBuilderPreview();
    showBanner(data.note || `Gemini AI generated ${state.builderCues.length} filter cues.`);
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function handleSaveBuilderCues() {
  const title = document.getElementById("builderTitle").value.trim();
  if (!title) {
    showBanner("Enter the Movie or Episode Title before saving.", true);
    return;
  }
  try {
    const data = await apiFetch("/api/filters", {
      method: "POST",
      body: JSON.stringify({
        title,
        mediaType: document.getElementById("builderType").value,
        season: Number(document.getElementById("builderSeason").value) || 0,
        episode: Number(document.getElementById("builderEpisode").value) || 0,
        calibrated: true,
        merge: true,
        cues: state.builderCues,
      }),
    });
    showBanner(`Saved ${data.record.cues.length} cues for "${data.record.title}" to shared D1!`);
    await loadLibrary();
    await loadStats();
  } catch (err) {
    showBanner(err.message, true);
  }
}

// --- Tab 4: Parent Controls ---

async function loadParentSettings() {
  try {
    const data = await apiFetch("/api/parent/settings");
    state.pinConfigured = data.pinConfigured;
    state.subtitleProviders = data.subtitleProviders || state.subtitleProviders;
    state.settings = data.settings;
    renderParentSettings();
    updateSubProviderBadge();
  } catch {
    // Wait for DB config
  }
}

function updateSubProviderBadge() {
  const el = document.getElementById("subProviderStatus");
  if (!el) return;
  const p = state.subtitleProviders;
  const names = ["AngelFin Community"];
  if (p.opensubtitlesConfigured) names.push("OpenSubtitles");
  if (p.subdlConfigured) names.push("SubDL");
  el.textContent = `Connected: ${names.join(" + ")}`;
}

function renderParentSettings() {
  const s = state.settings;
  if (!s) return;

  document.getElementById("masterEnabledCheck").checked = Boolean(s.masterEnabled);
  document.getElementById("agePresetSelect").value = s.agePreset || "strict_under_10";
  document.getElementById("customWordsInput").value = (s.customBlockedWords || []).join(", ");
  document.getElementById("muteLeadInput").value = s.timing?.muteLeadMs ?? 250;
  document.getElementById("muteTrailInput").value = s.timing?.muteTrailMs ?? 220;
  document.getElementById("blackoutLeadInput").value = s.timing?.blackoutLeadMs ?? 400;
  document.getElementById("blackoutTrailInput").value = s.timing?.blackoutTrailMs ?? 300;
  document.getElementById("blackoutStyleSelect").value = s.blackoutStyle || "shield";
  document.getElementById("autoAngelFinLookupCheck").checked = s.autoScan?.autoAngelFinLookupEnabled !== false;
  document.getElementById("autoSubtitleLookupCheck").checked = s.autoScan?.autoSubtitleLookupEnabled !== false;
  document.getElementById("autoCaptionsCheck").checked = Boolean(s.autoScan?.liveCaptionsEnabled);
  document.getElementById("autoWhisperCheck").checked = Boolean(s.autoScan?.audioWhisperEnabled);
  document.getElementById("autoVisionCheck").checked = Boolean(s.autoScan?.videoVisionEnabled);
  document.getElementById("remoteMarkingEnabledCheck").checked = s.remoteMarking?.enabled !== false;
  document.getElementById("remoteInstantBlackoutCheck").checked = s.remoteMarking?.instantBlackoutWhileMarking !== false;
  document.getElementById("remoteDefaultCatSelect").value = s.remoteMarking?.defaultBlackoutCategory || "immodesty";

  const matrix = document.getElementById("categoryMatrix");
  matrix.textContent = "";
  for (const [cat, label] of Object.entries(CATEGORY_LABELS)) {
    const rule = s.categories?.[cat] || { enabled: true, minSeverity: "mild", action: "mute" };
    const row = document.createElement("div");
    row.className = "cat-row";
    row.dataset.category = cat;

    const lbl = document.createElement("label");
    lbl.className = "toggle-inline";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.className = "cat-enabled";
    chk.checked = Boolean(rule.enabled);
    const span = document.createElement("span");
    span.textContent = label;
    lbl.append(chk, span);

    const sevSel = document.createElement("select");
    sevSel.className = "cat-severity";
    [["mild", "Mild+"], ["moderate", "Moderate+"], ["severe", "Severe only"]].forEach(([val, txt]) => {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = txt;
      opt.selected = rule.minSeverity === val;
      sevSel.appendChild(opt);
    });

    const actSel = document.createElement("select");
    actSel.className = "cat-action";
    [["mute", "Mute Audio"], ["blackout", "Blackout Video"], ["both", "Blackout + Mute"]].forEach(([val, txt]) => {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = txt;
      opt.selected = rule.action === val;
      actSel.appendChild(opt);
    });

    row.append(lbl, sevSel, actSel);
    matrix.appendChild(row);
  }

  const appsList = document.getElementById("monitoredAppsList");
  appsList.textContent = "";
  for (const app of s.monitoredApps || []) {
    const lbl = document.createElement("label");
    lbl.className = "app-check-item";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = Boolean(app.enabled);
    chk.dataset.pkg = app.pkg;
    chk.dataset.name = app.name;
    const span = document.createElement("span");
    span.textContent = app.name;
    lbl.append(chk, span);
    appsList.appendChild(lbl);
  }
}

function applyAgePresetToUi(presetKey) {
  const preset = AGE_PRESETS[presetKey];
  if (!preset || !state.settings) return;
  state.settings.agePreset = presetKey;
  state.settings.categories = JSON.parse(JSON.stringify(preset));
  renderParentSettings();
}

async function handleSaveParentSettings() {
  if (!state.parentToken) {
    openPinModal();
    return;
  }

  const categories = {};
  document.querySelectorAll(".cat-row").forEach((row) => {
    const cat = row.dataset.category;
    categories[cat] = {
      enabled: row.querySelector(".cat-enabled").checked,
      minSeverity: row.querySelector(".cat-severity").value,
      action: row.querySelector(".cat-action").value,
    };
  });

  const monitoredApps = [];
  document.querySelectorAll("#monitoredAppsList input[type='checkbox']").forEach((chk) => {
    monitoredApps.push({
      pkg: chk.dataset.pkg,
      name: chk.dataset.name,
      enabled: chk.checked,
    });
  });

  const customBlockedWords = document.getElementById("customWordsInput").value
    .split(",")
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length >= 2);

  const settings = {
    agePreset: document.getElementById("agePresetSelect").value,
    masterEnabled: document.getElementById("masterEnabledCheck").checked,
    categories,
    customBlockedWords,
    timing: {
      muteLeadMs: Number(document.getElementById("muteLeadInput").value) || 250,
      muteTrailMs: Number(document.getElementById("muteTrailInput").value) || 220,
      blackoutLeadMs: Number(document.getElementById("blackoutLeadInput").value) || 400,
      blackoutTrailMs: Number(document.getElementById("blackoutTrailInput").value) || 300,
      captionMuteHoldMs: state.settings?.timing?.captionMuteHoldMs || 1800,
    },
    blackoutStyle: document.getElementById("blackoutStyleSelect").value,
    autoScan: {
      autoAngelFinLookupEnabled: document.getElementById("autoAngelFinLookupCheck").checked,
      autoSubtitleLookupEnabled: document.getElementById("autoSubtitleLookupCheck").checked,
      liveCaptionsEnabled: document.getElementById("autoCaptionsCheck").checked,
      audioWhisperEnabled: document.getElementById("autoWhisperCheck").checked,
      videoVisionEnabled: document.getElementById("autoVisionCheck").checked,
      visionIntervalSec: state.settings?.autoScan?.visionIntervalSec || 3,
      pauseUncalibratedWhileScanning: false,
    },
    remoteMarking: {
      enabled: document.getElementById("remoteMarkingEnabledCheck").checked,
      instantBlackoutWhileMarking: document.getElementById("remoteInstantBlackoutCheck").checked,
      defaultBlackoutCategory: document.getElementById("remoteDefaultCatSelect").value,
      defaultBlackoutAction: "both",
    },
    monitoredApps,
  };

  try {
    const data = await apiFetch("/api/parent/settings", {
      method: "POST",
      body: JSON.stringify({ settings }),
    });
    state.settings = data.settings;
    showBanner("Parent Controls saved and synced to all paired TVs!");
  } catch (err) {
    showBanner(err.message, true);
  }
}

async function loadAuditLog() {
  if (!state.parentToken) return;
  try {
    const data = await apiFetch("/api/parent/audit?limit=40");
    const tbody = document.getElementById("auditTableBody");
    tbody.textContent = "";
    const events = data.events || [];
    if (events.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.className = "empty-cell";
      td.textContent = "No filter events recorded yet.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const ev of events) {
      const tr = document.createElement("tr");
      const cells = [
        new Date(ev.created_at).toLocaleString(),
        ev.device_name || "TV",
        ev.title || "—",
        formatMs(ev.position_ms),
        ev.action,
        ev.category,
        ev.detail || ev.source,
      ];
      cells.forEach((val) => {
        const td = document.createElement("td");
        td.textContent = String(val);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
  } catch {
    // Ignore if locked
  }
}

// --- Boot ---

function initEvents() {
  document.getElementById("parentLockBtn")?.addEventListener("click", () => {
    if (state.parentToken) {
      state.parentToken = "";
      sessionStorage.removeItem("clean_tv_parent_token");
      updateParentLockUi();
      showBanner("Parent Controls locked.");
    } else {
      openPinModal();
    }
  });
  document.getElementById("unlockFromTabBtn")?.addEventListener("click", openPinModal);
  document.getElementById("closePinModalBtn")?.addEventListener("click", closePinModal);
  document.getElementById("pinForm")?.addEventListener("submit", handleUnlockSubmit);

  document.getElementById("refreshDevicesBtn")?.addEventListener("click", loadDevices);
  document.getElementById("pairForm")?.addEventListener("submit", handlePairSubmit);

  document.getElementById("newTitleBtn")?.addEventListener("click", () => selectTitleForEditing(null));
  document.getElementById("librarySearchBtn")?.addEventListener("click", () => {
    loadLibrary(document.getElementById("librarySearchInput").value.trim());
  });
  document.getElementById("librarySearchInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      loadLibrary(e.target.value.trim());
    }
  });
  document.getElementById("addCueForm")?.addEventListener("submit", handleAddCueSubmit);
  document.getElementById("saveTitleBtn")?.addEventListener("click", handleSaveTitle);
  document.getElementById("deleteTitleBtn")?.addEventListener("click", handleDeleteTitle);
  document.getElementById("exportEdlBtn")?.addEventListener("click", handleExportEdl);
  document.getElementById("exportJsonBtn")?.addEventListener("click", handleExportJson);

  document.getElementById("subtitleFileInput")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    document.getElementById("subtitleTextInput").value = text;
    if (!document.getElementById("builderTitle").value.trim()) {
      document.getElementById("builderTitle").value = file.name.replace(/\.(?:srt|vtt|edl|mcf|json|txt)$/i, "").replace(/[._]+/g, " ");
    }
    if (/\.(?:edl|mcf|json)$/i.test(file.name)) {
      await handleImportFilterFile(file.name);
    } else {
      showBanner(`Loaded "${file.name}" (${text.length.toLocaleString()} chars). Click "Scan Subtitles".`);
    }
  });
  document.getElementById("autoFetchSubsBtn")?.addEventListener("click", handleAutoFetchSubtitles);
  document.getElementById("pullFilterUrlBtn")?.addEventListener("click", handlePullFilterUrl);
  document.getElementById("importFilterFileBtn")?.addEventListener("click", () => handleImportFilterFile(""));
  document.getElementById("parseSubtitlesBtn")?.addEventListener("click", handleParseSubtitles);
  document.getElementById("aiGenerateBtn")?.addEventListener("click", handleAiGenerate);
  document.getElementById("saveBuilderCuesBtn")?.addEventListener("click", handleSaveBuilderCues);

  document.getElementById("agePresetSelect")?.addEventListener("change", (ev) => {
    applyAgePresetToUi(ev.target.value);
  });
  document.getElementById("saveParentSettingsBtn")?.addEventListener("click", handleSaveParentSettings);
  document.getElementById("refreshAuditBtn")?.addEventListener("click", loadAuditLog);
}

function initPwaInstall() {
  const banner = document.getElementById("installBanner");
  const textEl = document.getElementById("installBannerText");
  const bannerBtn = document.getElementById("installBannerBtn");
  const dismissBtn = document.getElementById("dismissInstallBannerBtn");
  const headerBtn = document.getElementById("installAppBtn");
  if (!banner || !textEl || !bannerBtn || !dismissBtn) return;

  let deferredPrompt = window.__cleanInstallPrompt || null;
  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  const isAndroid = /Android/i.test(navigator.userAgent || "");
  const requestedInstall = new URLSearchParams(window.location.search).get("install") === "1";

  const buildChromeIntentUrl = () => {
    const target = `${window.location.origin}/?install=1`;
    const hostAndPath = `${window.location.host}/?install=1`;
    return `intent://${hostAndPath}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(target)};end`;
  };

  const getInstallHint = () => {
    const ua = navigator.userAgent || "";
    if (/iPhone|iPad|iPod/i.test(ua)) {
      return 'To install Clean TV on iPhone/iPad: tap Share (↑) in Safari, then tap "Add to Home Screen".';
    }
    if (isAndroid) {
      return 'To install Clean TV: tap the menu (⋮) → "Install app". If opened from Clean Studio app, tap "Open in Chrome" first.';
    }
    return 'To install Clean TV: click the Install icon in your browser address bar, or open menu (⋮) → "Install Clean TV".';
  };

  const showInstallBanner = (canPrompt) => {
    if (isStandalone) return;
    if (canPrompt && deferredPrompt) {
      textEl.textContent = "Install Clean TV to your home screen for standalone app mode.";
      bannerBtn.textContent = "Install Now";
      bannerBtn.dataset.mode = "prompt";
      bannerBtn.classList.remove("hidden");
    } else if (isAndroid) {
      textEl.textContent = getInstallHint();
      bannerBtn.textContent = "Open in Chrome";
      bannerBtn.dataset.mode = "chrome";
      bannerBtn.classList.remove("hidden");
    } else {
      textEl.textContent = getInstallHint();
      bannerBtn.classList.add("hidden");
    }
    banner.classList.remove("hidden");
  };

  if (headerBtn && !isStandalone) {
    headerBtn.classList.remove("hidden");
  }

  const handleReady = () => {
    if (window.__cleanInstallPrompt) deferredPrompt = window.__cleanInstallPrompt;
    if (deferredPrompt && (requestedInstall || !banner.classList.contains("hidden"))) {
      showInstallBanner(true);
    }
  };

  window.addEventListener("clean-install-ready", handleReady);
  window.addEventListener("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    deferredPrompt = ev;
    window.__cleanInstallPrompt = ev;
    handleReady();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    window.__cleanInstallPrompt = null;
    banner.classList.add("hidden");
    if (headerBtn) headerBtn.classList.add("hidden");
  });

  const triggerInstall = async () => {
    if (bannerBtn.dataset.mode === "chrome" && !deferredPrompt && isAndroid) {
      window.location.href = buildChromeIntentUrl();
      return;
    }
    if (!deferredPrompt) {
      showInstallBanner(false);
      return;
    }
    const ev = deferredPrompt;
    deferredPrompt = null;
    window.__cleanInstallPrompt = null;
    ev.prompt();
    try {
      const choice = await ev.userChoice;
      if (choice?.outcome === "accepted") {
        banner.classList.add("hidden");
        if (headerBtn) headerBtn.classList.add("hidden");
        return;
      }
    } catch {}
    showInstallBanner(false);
  };

  bannerBtn.addEventListener("click", triggerInstall);
  if (headerBtn) headerBtn.addEventListener("click", triggerInstall);
  dismissBtn.addEventListener("click", () => banner.classList.add("hidden"));

  if (requestedInstall && !isStandalone) {
    if (deferredPrompt) {
      showInstallBanner(true);
    } else {
      setTimeout(() => {
        if (banner.classList.contains("hidden")) {
          showInstallBanner(Boolean(deferredPrompt));
        }
      }, 1500);
    }
  }
}

if ("serviceWorker" in navigator) {
  let swReloading = false;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && !swReloading) {
      swReloading = true;
      window.location.reload();
    }
  });
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

initPwaInstall();
initTabs();
initEvents();
updateParentLockUi();
audioSyncController = initAudioSyncModule({
  getDevices: () => state.devices,
  apiFetch,
  showBanner,
  onSynced: () => {
    loadDevices();
    loadLibrary();
    loadStats();
  },
});
loadStats();
loadDevices();
loadLibrary();
loadParentSettings();

// Refresh paired TV live telemetry every 5s while dashboard is visible
setInterval(() => {
  if (!document.hidden) loadDevices();
}, 5000);
