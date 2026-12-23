-- Cloudflare D1 schema for Clean TV (Part of Clean Suite)
-- Run with: wrangler d1 execute clean-tv-db --remote --file=schema.sql

-- 1. Shared Movie & Episode Filter Cue Database (Clean Music pattern)
CREATE TABLE IF NOT EXISTS tv_filters (
  media_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'movie',
  series_name TEXT NOT NULL DEFAULT '',
  season INTEGER NOT NULL DEFAULT 0,
  episode INTEGER NOT NULL DEFAULT 0,
  year INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  calibrated INTEGER NOT NULL DEFAULT 0,
  all_ai_verified INTEGER NOT NULL DEFAULT 0,
  cues_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_tv_filters_title ON tv_filters (title);
CREATE INDEX IF NOT EXISTS idx_tv_filters_updated ON tv_filters (updated_at DESC);

-- 2. PIN-Locked Parent Filter Profile & Monitoring Settings
CREATE TABLE IF NOT EXISTS parent_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 3. Paired Android TV / Google TV / Fire TV Devices + Live Companion State
CREATE TABLE IF NOT EXISTS tv_devices (
  device_id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL DEFAULT 'Living Room TV',
  pairing_code TEXT NOT NULL DEFAULT '',
  paired INTEGER NOT NULL DEFAULT 0,
  device_token TEXT NOT NULL DEFAULT '',
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  now_playing_json TEXT NOT NULL DEFAULT '{}',
  pending_command_json TEXT NOT NULL DEFAULT '{}',
  sync_offset_ms INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_tv_devices_code ON tv_devices (pairing_code);
CREATE INDEX IF NOT EXISTS idx_tv_devices_seen ON tv_devices (last_seen_at DESC);

-- 4. Filter Event Audit Log (Recent Blackouts & Mutes)
CREATE TABLE IF NOT EXISTS filter_audit_log (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  device_id TEXT NOT NULL DEFAULT '',
  device_name TEXT NOT NULL DEFAULT '',
  app_package TEXT NOT NULL DEFAULT '',
  media_key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT 'mute',
  category TEXT NOT NULL DEFAULT 'language',
  position_ms INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  detail TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_tv_audit_created ON filter_audit_log (created_at DESC);
