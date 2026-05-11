-- ═══════════════════════════════════════════════════════════════════════════
--  Tesla Dashboard — backend schema (RDS-adapted, plain PostgreSQL)
--
--  Identisk med schema.sql, men TimescaleDB-spesifikke kommandoer er fjernet
--  fordi AWS RDS ikke støtter TimescaleDB-extension. For vårt volum
--  (~365 MB/år for 1 bil) er hypertables uansett unødvendige.
--
--  Forskjeller fra schema.sql:
--   - Ingen CREATE EXTENSION timescaledb
--   - Ingen create_hypertable() kall
--   - Ingen add_retention_policy() — retensjon implementeres som cron-DELETE
--   - Ingen compress_segmentby / add_compression_policy
--
--  Retensjon-cron (kjøres f.eks. nattlig fra backend):
--    DELETE FROM telemetry_raw WHERE ts < NOW() - INTERVAL '30 days';
--    DELETE FROM telemetry_derived WHERE ts < NOW() - INTERVAL '1 year';
--    DELETE FROM api_call_log WHERE ts < NOW() - INTERVAL '90 days';
-- ═══════════════════════════════════════════════════════════════════════════

-- ─────────────── Brukere og kjøretøy ───────────────

CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tesla_user_id   TEXT UNIQUE,                                -- Tesla `sub` fra id_token; Tesla returnerer ikke email
  email           TEXT UNIQUE,                                -- valgfritt; Tesla eksponerer det ikke
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  budget_eur_mo   NUMERIC(8,4) NOT NULL DEFAULT 0.20,
  save_mode       BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE vehicles (
  vid             TEXT PRIMARY KEY,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vin             TEXT NOT NULL,
  display_name    TEXT,
  model           TEXT,
  hardware        TEXT,
  firmware        TEXT,
  pack_kwh        NUMERIC(6,2),
  capabilities    JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ
);

CREATE INDEX idx_vehicles_user ON vehicles(user_id);

-- ─────────────── LAG 1 — Raw telemetry (hot, 30 dgr via cron-cleanup) ───────────────

CREATE TABLE telemetry_raw (
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  ts              TIMESTAMPTZ NOT NULL,
  signal          TEXT NOT NULL,
  value_num       DOUBLE PRECISION,
  value_text      TEXT,
  value_json      JSONB,
  PRIMARY KEY (vid, ts, signal)
);
CREATE INDEX idx_telemetry_raw_ts ON telemetry_raw(ts);

-- ─────────────── LAG 2 — Derived metrics (warm, 1 år via cron-cleanup) ───────────────

CREATE TABLE telemetry_derived (
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  ts              TIMESTAMPTZ NOT NULL,
  speed_kmh       REAL,
  power_kw        REAL,
  accel_ms2       REAL,
  jerk_ms3        REAL,
  heading_deg     REAL,
  lat             DOUBLE PRECISION,
  lon             DOUBLE PRECISION,
  elevation_m     REAL,
  soc_pct         REAL,
  pack_temp_min   REAL,
  pack_temp_max   REAL,
  outside_temp    REAL,
  brake_pedal     BOOLEAN,
  gear            TEXT,
  charging_state  TEXT,
  autopilot       BOOLEAN,
  PRIMARY KEY (vid, ts)
);
CREATE INDEX idx_telemetry_derived_ts ON telemetry_derived(ts);

-- ─────────────── LAG 3 — Scored insights (cold, evig) ───────────────

CREATE TABLE trips (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  driver_id       UUID,
  started_at      TIMESTAMPTZ NOT NULL,
  ended_at        TIMESTAMPTZ NOT NULL,
  start_lat       DOUBLE PRECISION,
  start_lon       DOUBLE PRECISION,
  end_lat         DOUBLE PRECISION,
  end_lon         DOUBLE PRECISION,
  distance_km     NUMERIC(8,3),
  duration_min    NUMERIC(8,1),
  avg_speed_kmh   NUMERIC(5,1),
  max_speed_kmh   NUMERIC(5,1),
  energy_used_kwh NUMERIC(7,3),
  energy_regen_kwh NUMERIC(7,3),
  net_kwh         NUMERIC(7,3),
  wh_per_km       NUMERIC(7,1),
  vs_epa_pct      NUMERIC(5,1),
  elev_gain_m     INTEGER,
  elev_loss_m     INTEGER,
  start_soc       NUMERIC(5,2),
  end_soc         NUMERIC(5,2),
  cost_nok        NUMERIC(8,2),
  co2_saved_kg    NUMERIC(7,2),
  score_total     SMALLINT,
  score_eco       SMALLINT,
  score_safety    SMALLINT,
  hard_accel      SMALLINT NOT NULL DEFAULT 0,
  hard_brake      SMALLINT NOT NULL DEFAULT 0,
  speed_viol      SMALLINT NOT NULL DEFAULT 0,
  cam_passed      SMALLINT NOT NULL DEFAULT 0,
  cam_violations  SMALLINT NOT NULL DEFAULT 0,
  regen_ratio_pct NUMERIC(5,2)
);
CREATE INDEX idx_trips_vid_started ON trips(vid, started_at DESC);
CREATE INDEX idx_trips_driver ON trips(driver_id, started_at DESC);

CREATE TABLE charge_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  started_at      TIMESTAMPTZ NOT NULL,
  ended_at        TIMESTAMPTZ,
  location_name   TEXT,
  charger_type    TEXT,
  brand           TEXT,
  start_soc       NUMERIC(5,2),
  end_soc         NUMERIC(5,2),
  energy_added_kwh NUMERIC(7,3),
  energy_input_kwh NUMERIC(7,3),
  efficiency_pct  NUMERIC(5,2),
  avg_kw          NUMERIC(6,2),
  peak_kw         NUMERIC(6,2),
  cost_nok        NUMERIC(8,2),
  spot_avg_nok    NUMERIC(6,4),
  scheduled_by_us BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX idx_charge_vid ON charge_sessions(vid, started_at DESC);

-- ═══════════════════════════════════════════════════════════════════════════
--  Tesla API kostnads- og bruksmetrics (per bil per dag)
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE vehicle_api_metrics (
  vid                     TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  day                     DATE NOT NULL,
  telemetry_msgs          INTEGER NOT NULL DEFAULT 0,
  telemetry_bytes         BIGINT  NOT NULL DEFAULT 0,
  rest_calls              INTEGER NOT NULL DEFAULT 0,
  commands_sent           INTEGER NOT NULL DEFAULT 0,
  commands_charge_start   INTEGER NOT NULL DEFAULT 0,
  commands_charge_stop    INTEGER NOT NULL DEFAULT 0,
  commands_set_amps       INTEGER NOT NULL DEFAULT 0,
  commands_other          INTEGER NOT NULL DEFAULT 0,
  command_errors          INTEGER NOT NULL DEFAULT 0,
  wake_events             INTEGER NOT NULL DEFAULT 0,
  streaming_seconds       INTEGER NOT NULL DEFAULT 0,
  sleep_seconds           INTEGER NOT NULL DEFAULT 0,
  cost_telemetry_eur      NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_commands_eur       NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_rest_eur           NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_wake_eur           NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_total_eur          NUMERIC(8,5) NOT NULL DEFAULT 0,
  budget_consumed_pct     REAL,
  throttle_active         BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (vid, day)
);
CREATE INDEX idx_metrics_day ON vehicle_api_metrics(day);

CREATE TABLE api_call_log (
  id              BIGSERIAL,
  vid             TEXT NOT NULL,
  ts              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  endpoint        TEXT NOT NULL,
  method          TEXT NOT NULL,
  status_code     SMALLINT,
  bytes_in        INTEGER,
  bytes_out       INTEGER,
  duration_ms     INTEGER,
  cost_eur        NUMERIC(10,7),
  error_code      TEXT,
  PRIMARY KEY (ts, id)
);
CREATE INDEX idx_api_call_log_vid ON api_call_log(vid, ts DESC);

-- ─────────────── Lade-orchestrator: regler, planer, hendelser ───────────────

CREATE TABLE charging_rules (
  vid             TEXT PRIMARY KEY REFERENCES vehicles(vid) ON DELETE CASCADE,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  max_price_nok   NUMERIC(6,4) NOT NULL,
  target_soc      SMALLINT NOT NULL,
  min_soc         SMALLINT NOT NULL DEFAULT 30,
  ready_by_local  TIME NOT NULL,
  weekday_only    BOOLEAN NOT NULL DEFAULT FALSE,
  price_zone      TEXT NOT NULL DEFAULT 'NO1',
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE charging_plans (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  generated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  start_at        TIMESTAMPTZ NOT NULL,
  end_at          TIMESTAMPTZ NOT NULL,
  target_soc      SMALLINT NOT NULL,
  est_kwh         NUMERIC(6,2),
  est_cost_nok    NUMERIC(7,2),
  est_savings_nok NUMERIC(7,2),
  status          TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX idx_plans_vid_start ON charging_plans(vid, start_at);

-- ─────────────── Spotpris-cache (NO1–NO5) ───────────────

CREATE TABLE spot_prices (
  zone            TEXT NOT NULL,
  hour_starts_at  TIMESTAMPTZ NOT NULL,
  price_nok_kwh   NUMERIC(6,4) NOT NULL,
  source          TEXT NOT NULL,
  fetched_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (zone, hour_starts_at)
);
