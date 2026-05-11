-- ═══════════════════════════════════════════════════════════════════════════
--  Tesla Dashboard — backend schema
--
--  PostgreSQL 16+ med TimescaleDB-utvidelsen.
--  Telemetry og metrics er tidsserier i hypertables.
--  Tur-aggregat og cost-summary er flate Postgres-tabeller.
--
--  Nøkkel-konsept: tre datalag (raw → derived → scored), per Tesla-bil.
--  Alle bruker-eide entiteter har user_id for tenant-isolasjon.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE EXTENSION IF NOT EXISTS timescaledb;

-- ─────────────── Brukere og kjøretøy ───────────────

CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email           TEXT NOT NULL UNIQUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  budget_eur_mo   NUMERIC(8,4) NOT NULL DEFAULT 0.20,        -- soft-budget per bil
  save_mode       BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE vehicles (
  vid             TEXT PRIMARY KEY,                          -- Tesla vehicle_id
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vin             TEXT NOT NULL,
  display_name    TEXT,
  model           TEXT,                                      -- 'modelx', 'models', etc.
  hardware        TEXT,                                      -- 'HW3', 'HW4'
  firmware        TEXT,
  pack_kwh        NUMERIC(6,2),                              -- estimert brukbar kapasitet (oppdateres)
  capabilities    JSONB NOT NULL DEFAULT '{}',               -- runtime-detected signal-evne
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ
);

CREATE INDEX idx_vehicles_user ON vehicles(user_id);

-- ─────────────── LAG 1 — Raw telemetry (hot, 30 dgr) ───────────────

CREATE TABLE telemetry_raw (
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  ts              TIMESTAMPTZ NOT NULL,
  signal          TEXT NOT NULL,                             -- 'Power', 'Location', osv.
  value_num       DOUBLE PRECISION,
  value_text      TEXT,
  value_json      JSONB,
  PRIMARY KEY (vid, ts, signal)
);
SELECT create_hypertable('telemetry_raw', 'ts',
  chunk_time_interval => INTERVAL '1 day');
SELECT add_retention_policy('telemetry_raw', INTERVAL '30 days');

-- Komprimering etter 1 dag (~10× mindre lagring)
ALTER TABLE telemetry_raw SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'vid, signal'
);
SELECT add_compression_policy('telemetry_raw', INTERVAL '1 day');

-- ─────────────── LAG 2 — Derived metrics (warm, 1 år) ───────────────

CREATE TABLE telemetry_derived (
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  ts              TIMESTAMPTZ NOT NULL,
  speed_kmh       REAL,
  power_kw        REAL,
  accel_ms2       REAL,           -- avledet fra dv/dt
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
  autopilot       BOOLEAN,        -- for å skille fra manuell kjøring
  PRIMARY KEY (vid, ts)
);
SELECT create_hypertable('telemetry_derived', 'ts',
  chunk_time_interval => INTERVAL '7 days');
SELECT add_retention_policy('telemetry_derived', INTERVAL '1 year');
ALTER TABLE telemetry_derived SET (timescaledb.compress, timescaledb.compress_segmentby = 'vid');
SELECT add_compression_policy('telemetry_derived', INTERVAL '7 days');

-- ─────────────── LAG 3 — Scored insights (cold, evig) ───────────────

CREATE TABLE trips (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  driver_id       UUID,                                      -- multi-fører støtte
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
  cost_nok        NUMERIC(8,2),                              -- spotpris-basert
  co2_saved_kg    NUMERIC(7,2),

  -- Eco/safety scoring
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

-- Lade-sesjoner
CREATE TABLE charge_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vid             TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  started_at      TIMESTAMPTZ NOT NULL,
  ended_at        TIMESTAMPTZ,
  location_name   TEXT,
  charger_type    TEXT,                                      -- 'AC' | 'DC'
  brand           TEXT,                                      -- 'Tesla', 'Mer', 'Easee', osv.
  start_soc       NUMERIC(5,2),
  end_soc         NUMERIC(5,2),
  energy_added_kwh NUMERIC(7,3),                             -- inn til pakke
  energy_input_kwh NUMERIC(7,3),                             -- fra lader (for tap-beregning)
  efficiency_pct  NUMERIC(5,2),
  avg_kw          NUMERIC(6,2),
  peak_kw         NUMERIC(6,2),
  cost_nok        NUMERIC(8,2),
  spot_avg_nok    NUMERIC(6,4),                              -- spotpris-snitt i ladevinduet
  scheduled_by_us BOOLEAN NOT NULL DEFAULT FALSE             -- for å skille planstyrt vs. manuell
);
CREATE INDEX idx_charge_vid ON charge_sessions(vid, started_at DESC);

-- ═══════════════════════════════════════════════════════════════════════════
--  Tesla API kostnads- og bruksmetrics (per bil per dag)
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE vehicle_api_metrics (
  vid                     TEXT NOT NULL REFERENCES vehicles(vid) ON DELETE CASCADE,
  day                     DATE NOT NULL,

  -- Volum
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

  -- Beregnet kostnad
  cost_telemetry_eur      NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_commands_eur       NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_rest_eur           NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_wake_eur           NUMERIC(8,5) NOT NULL DEFAULT 0,
  cost_total_eur          NUMERIC(8,5) NOT NULL DEFAULT 0,

  -- Budsjett-state
  budget_consumed_pct     REAL,
  throttle_active         BOOLEAN NOT NULL DEFAULT FALSE,    -- true når soft-cap nådd

  PRIMARY KEY (vid, day)
);
CREATE INDEX idx_metrics_day ON vehicle_api_metrics(day);

-- Hver enkelt API-kall logget (for granulær debugging og forensics)
CREATE TABLE api_call_log (
  id              BIGSERIAL,
  vid             TEXT NOT NULL,
  ts              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  endpoint        TEXT NOT NULL,                             -- 'fleet_telemetry/connect', 'commands/charge_start', osv.
  method          TEXT NOT NULL,                             -- 'WS', 'POST', 'GET'
  status_code     SMALLINT,
  bytes_in        INTEGER,
  bytes_out       INTEGER,
  duration_ms     INTEGER,
  cost_eur        NUMERIC(10,7),                             -- denne kallets bidrag
  error_code      TEXT,
  PRIMARY KEY (ts, id)
);
SELECT create_hypertable('api_call_log', 'ts',
  chunk_time_interval => INTERVAL '7 days');
SELECT add_retention_policy('api_call_log', INTERVAL '90 days');

-- ─────────────── Lade-orchestrator: regler, planer, hendelser ───────────────

CREATE TABLE charging_rules (
  vid             TEXT PRIMARY KEY REFERENCES vehicles(vid) ON DELETE CASCADE,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  max_price_nok   NUMERIC(6,4) NOT NULL,
  target_soc      SMALLINT NOT NULL,
  min_soc         SMALLINT NOT NULL DEFAULT 30,
  ready_by_local  TIME NOT NULL,                             -- f.eks. '07:00'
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
  status          TEXT NOT NULL DEFAULT 'pending'            -- pending, executing, complete, cancelled
);
CREATE INDEX idx_plans_vid_start ON charging_plans(vid, start_at);

-- ─────────────── Spotpris-cache (NO1–NO5) ───────────────

CREATE TABLE spot_prices (
  zone            TEXT NOT NULL,                             -- 'NO1'..'NO5'
  hour_starts_at  TIMESTAMPTZ NOT NULL,
  price_nok_kwh   NUMERIC(6,4) NOT NULL,
  source          TEXT NOT NULL,                             -- 'hvask', 'tibber', 'entsoe'
  fetched_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (zone, hour_starts_at)
);

-- ─────────────── Materialized views for raske ops-query ───────────────

CREATE MATERIALIZED VIEW user_cost_summary AS
SELECT
  v.user_id,
  date_trunc('month', m.day) AS month,
  SUM(m.cost_total_eur) AS total_eur,
  COUNT(DISTINCT m.vid) AS vehicle_count,
  AVG(m.cost_total_eur) AS avg_per_day_eur,
  MAX(m.cost_total_eur) AS max_day_eur
FROM vehicle_api_metrics m
JOIN vehicles v ON v.vid = m.vid
GROUP BY v.user_id, date_trunc('month', m.day);

CREATE INDEX idx_user_cost_month ON user_cost_summary(user_id, month);

-- Refresh hver time
-- (i prod: kjør via cron eller TimescaleDB continuous aggregate)

-- ═══════════════════════════════════════════════════════════════════════════
--  Vanlige spørringer for ops-dashboard
-- ═══════════════════════════════════════════════════════════════════════════

-- 1) Topp-10 dyreste biler siste 30 dager
--   SELECT vid, SUM(cost_total_eur) AS spend
--   FROM vehicle_api_metrics
--   WHERE day >= CURRENT_DATE - INTERVAL '30 days'
--   GROUP BY vid ORDER BY spend DESC LIMIT 10;

-- 2) Biler som nærmer seg soft-budget
--   SELECT m.vid, SUM(m.cost_total_eur) AS month_spend, u.budget_eur_mo
--   FROM vehicle_api_metrics m
--   JOIN vehicles v ON v.vid = m.vid
--   JOIN users u ON u.id = v.user_id
--   WHERE m.day >= date_trunc('month', CURRENT_DATE)
--   GROUP BY m.vid, u.budget_eur_mo
--   HAVING SUM(m.cost_total_eur) > 0.7 * u.budget_eur_mo;

-- 3) Anomali-deteksjon (per-bil daglig kost > 2σ over 14-dagers snitt)
--   WITH stats AS (
--     SELECT vid,
--            AVG(cost_total_eur) AS mean,
--            STDDEV(cost_total_eur) AS sd
--     FROM vehicle_api_metrics
--     WHERE day BETWEEN CURRENT_DATE - 14 AND CURRENT_DATE - 1
--     GROUP BY vid
--   )
--   SELECT m.vid, m.day, m.cost_total_eur, s.mean, s.sd
--   FROM vehicle_api_metrics m JOIN stats s ON s.vid = m.vid
--   WHERE m.day = CURRENT_DATE
--     AND m.cost_total_eur > s.mean + 2 * s.sd;
