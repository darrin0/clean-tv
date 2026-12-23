# Clean TV (Part of Clean Suite)

A **family-safe TV content filter & companion system** that monitors whatever streaming app is playing on **Android TV / Google TV / Fire TV** (Netflix, YouTube, Disney+, Prime Video, Hulu, Max, Plex, Jellyfin, and more) and automatically **blacks out the screen** during inappropriate video scenes and **mutes TV audio** during inappropriate language or sounds.

Built as the fourth app in the **Clean Suite** family (`CT`, Burnt Orange `#c2410c`), combining:
1. **Cloudflare Workers + D1 + Workers AI Backend & Parent Dashboard PWA** (`clean-tv`)
2. **Native Android TV / Google TV / Fire TV Guard App** (`android-tv/`)

---

## How Clean TV Determines Blackout & Mute Timing (4 Combined Layers)

1. **Shared Timestamp Filter Database (Cloudflare D1 — Clean Music Pattern):**
   - Stores exact millisecond `mute`, `blackout`, and `both` cues per movie or TV episode (`tv_filters` table).
   - Preserves source priority (`ai-adjusted` > `ai` > `subtitle-exact` > `manual` > `caption-est`) so raw estimates never overwrite calibrated or AI-verified timing.
   - Evaluates active cues on Android TV using a **40ms interpolated playback clock** synced to `MediaSession` + per-session Sync Offset (`±250ms` tuning).
2. **Real-Time Closed-Caption Scanner (Android TV AccessibilityService):**
   - Reads live on-screen closed captions in streaming apps, mutes profanity with zero latency, and learns/saves timestamps back to D1.
3. **Audio Auto-Scan (Cloudflare Workers AI Whisper — Exact Clean Music Architecture):**
   - Captures 16kHz mono PCM audio via Android `AudioPlaybackCapture` (API 29+) or Microphone fallback, sends 12-second overlapping WAV clips to `/api/scan-audio-clip` (`@cf/openai/whisper-large-v3-turbo`), locks exact word timestamps, and shares them to D1 for every future watch.
4. **Subtitle & Gemini AI Filter Builder + Optional Non-DRM Vision Scanner:**
   - Upload any `.srt` or `.vtt` subtitle file in the Parent Dashboard to instantly generate `subtitle-exact` mute cues, or use Gemini AI with scene notes to generate blackout + mute cues.
   - Optional non-DRM frame scanner (`VideoFrameScanner`) checks frames on YouTube/Plex/local players and automatically detects & skips Widevine DRM black frames (Netflix/Disney+) without wasting API quota.

---

## Deployment Setup

### 1. Publish to GitHub
Open **GitHub Desktop** → **File → Add Local Repository...** → choose `C:\Users\tpott\Documents\GitHub\clean-tv` → initialize/commit → **Publish repository**.

### 2. Create Cloudflare D1 Database & Worker
1. In **Cloudflare Dashboard → Storage & Databases → D1 SQL Database**, create **`clean-tv-db`**.
2. Copy its **Database ID** into `wrangler.jsonc` (`database_id`).
3. Run the schema in D1 Console (paste `schema.sql`) or via CLI:
   ```bash
   wrangler d1 execute clean-tv-db --remote --file=schema.sql
   ```
4. Connect the `clean-tv` GitHub repo in **Cloudflare Dashboard → Workers & Pages** (auto-deploy on push).
5. Set Secrets in **Settings → Variables and Secrets**:
   - `PARENT_PIN` — Parent PIN to lock Parent Controls, TV pairing, and remote commands
   - `GEMINI_API_KEY` — *(Optional)* Google AI Studio key for AI scene/dialogue filter generation & non-DRM vision scanning
   - `SUBDL_API_KEY` — *(Recommended, free at subdl.com/panel/api)* Enables automatic LRCLIB-style movie & TV subtitle lookup
   - `OPENSUBTITLES_API_KEY` — *(Optional alternative/primary, free at opensubtitles.com)* Plus optional `OPENSUBTITLES_USERNAME` & `OPENSUBTITLES_PASSWORD` for higher daily quota
   - `SESSION_SECRET` — *(Optional)* Random string for signing parent sessions

### 3. Install the Android TV App (No Android Studio Needed!)
1. After pushing `clean-tv` to GitHub, open the repo's **Actions** tab → **Build Clean TV Android TV APK** → download the **`CleanTV-AndroidTV-APK`** artifact (`app-debug.apk`).
2. Sideload `app-debug.apk` onto your Android TV / Google TV / Fire TV (via Downloader app, USB drive, or `adb install app-debug.apk`).
3. Open **Clean TV** on your TV and enable the 3 permissions shown on screen:
   - **Media Access** (Notification Listener — detects active streaming app, title, and playback clock)
   - **Captions & Overlay** (Accessibility Service — live caption scanning + privileged blackout overlay)
   - **Draw Over Apps** (Fallback overlay permission)
4. Enter the **6-digit Pairing Code** shown on your TV into the **Clean TV Parent Dashboard** (`https://clean-tv.tvstandselect.workers.dev`) to link your TV and sync your family filter profile!

---

## Important Platform Notes

- **Why Android TV / Google TV / Fire TV?** Roku, Apple TV (tvOS), Samsung Tizen, and LG webOS strictly sandbox third-party apps from reading other apps' playback state, overlaying blackout screens, or muting audio. Android TV / Google TV / Fire TV are the TV platforms that support system-wide media monitoring, overlay blackouts, and audio muting.
- **DRM & Screen Blackout:** On some Android TV devices with hardware-protected Widevine L1 video surfaces, `TYPE_ACCESSIBILITY_OVERLAY` provides the highest compatibility for covering video; enable **Captions & Overlay** in Accessibility Settings and test with the in-app **Test Blackout (3s)** button while a streaming app plays. Audio muting works across all apps regardless of DRM.
