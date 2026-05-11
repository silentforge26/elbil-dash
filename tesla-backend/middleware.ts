// ════════════════════════════════════════════════════════════════════════
//  Tesla API cost-attribution middleware (skisse)
//
//  Wrapper rundt Tesla Fleet API klienten. Hver kall registreres med:
//    - endpoint, method, status, bytes, duration
//    - estimert kost basert på pristabell
//
//  Skriver til:
//    - Postgres api_call_log (forensics, granular)
//    - Postgres vehicle_api_metrics (daglig aggregat, per bil)
//    - Prometheus-counters (Grafana sanntid)
//    - Redis (siste-kjent budsjett-state per bil)
//
//  Hver kall sjekker også per-bil budsjett-tak FØR utførelse.
// ════════════════════════════════════════════════════════════════════════

import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { Counter, Histogram, Gauge } from 'prom-client';

// ─── Pris-tabell (€ per call/byte). Oppdateres når Tesla endrer pris ───
export const PRICING = {
  rest_call_eur:        0.0002,
  command_eur:          0.0010,
  command_charge_eur:   0.0008,        // ladekommandoer ofte billigere
  wake_eur:             0.0030,
  telemetry_kb_eur:     0.000005,      // ~ €0.005 per MB
  telemetry_signal_eur: 0.0000003,     // per signal-melding
} as const;

// ─── Prometheus-metrikker ───
export const metrics = {
  apiCalls: new Counter({
    name: 'tesla_api_calls_total',
    help: 'Total Tesla Fleet API calls',
    labelNames: ['type', 'vehicle_id', 'status'],
  }),
  apiLatency: new Histogram({
    name: 'tesla_api_latency_seconds',
    help: 'Tesla API call latency',
    labelNames: ['type'],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
  }),
  telemetryMsgs: new Counter({
    name: 'tesla_telemetry_msgs_total',
    help: 'Telemetry messages received',
    labelNames: ['vehicle_id'],
  }),
  commandErrors: new Counter({
    name: 'tesla_command_errors_total',
    help: 'Tesla command errors',
    labelNames: ['type', 'error_code'],
  }),
  wakeEvents: new Counter({
    name: 'tesla_wake_events_total',
    help: 'Vehicle wake events',
    labelNames: ['vehicle_id', 'reason'],
  }),
  estimatedCost: new Counter({
    name: 'tesla_estimated_cost_eur_total',
    help: 'Estimated cumulative cost in EUR',
    labelNames: ['vehicle_id', 'type'],
  }),
  throttleActive: new Gauge({
    name: 'tesla_throttle_active',
    help: 'Whether vehicle is currently throttled (1=yes)',
    labelNames: ['vehicle_id', 'reason'],
  }),
};

// ─── Per-call cost-attribution ───
export type ApiCallType = 'rest' | 'command' | 'command_charge' | 'wake' | 'telemetry';

export function estimateCost(type: ApiCallType, bytes = 0, signalCount = 0): number {
  switch (type) {
    case 'rest':            return PRICING.rest_call_eur;
    case 'command':         return PRICING.command_eur;
    case 'command_charge':  return PRICING.command_charge_eur;
    case 'wake':            return PRICING.wake_eur;
    case 'telemetry':
      return (bytes / 1024) * PRICING.telemetry_kb_eur
           + signalCount * PRICING.telemetry_signal_eur;
  }
}

// ─── Budsjett-sjekk før kall ───
export interface BudgetState {
  vid: string;
  monthSpend: number;
  softCap: number;
  hardCap: number;
  killCap: number;
  throttled: boolean;
  killed: boolean;
}

export async function checkBudget(
  client: PoolClient,
  vid: string
): Promise<BudgetState> {
  const { rows } = await client.query<{
    spend: string;
    soft: string;
    hard: string;
    kill: string;
  }>(
    `SELECT
        COALESCE(SUM(m.cost_total_eur), 0) AS spend,
        u.budget_eur_mo                    AS soft,
        u.budget_eur_mo * 2                AS hard,
        u.budget_eur_mo * 4                AS kill
     FROM vehicles v
     JOIN users u ON u.id = v.user_id
     LEFT JOIN vehicle_api_metrics m
       ON m.vid = v.vid
      AND m.day >= date_trunc('month', CURRENT_DATE)
     WHERE v.vid = $1
     GROUP BY u.budget_eur_mo`,
    [vid]
  );
  if (rows.length === 0) {
    throw new Error(`Vehicle ${vid} not found`);
  }
  const r = rows[0];
  const monthSpend = Number(r.spend);
  const softCap = Number(r.soft);
  const hardCap = Number(r.hard);
  const killCap = Number(r.kill);

  return {
    vid,
    monthSpend,
    softCap,
    hardCap,
    killCap,
    throttled: monthSpend >= hardCap,
    killed:    monthSpend >= killCap,
  };
}

// ─── Wrapper rundt Tesla-kall ───
export interface CallOptions {
  vid: string;
  type: ApiCallType;
  endpoint: string;
  method: string;
  fn: () => Promise<{ status: number; bytes: number; signals?: number }>;
}

export async function instrumentedCall(
  client: PoolClient,
  opts: CallOptions
): Promise<void> {
  const budget = await checkBudget(client, opts.vid);

  if (budget.killed && opts.type !== 'rest') {
    metrics.throttleActive.labels(opts.vid, 'killed').set(1);
    throw new Error(`BUDGET_KILLED: vehicle ${opts.vid} reached kill-cap €${budget.killCap}`);
  }
  if (budget.throttled && opts.type === 'telemetry') {
    // Telemetry pauses eller halveres når over hard-cap
    metrics.throttleActive.labels(opts.vid, 'hard_cap').set(1);
    // Caller-side håndterer throttling via budgetState
  }

  const start = Date.now();
  let status = 0, bytes = 0, signals = 0, errorCode: string | null = null;

  try {
    const result = await opts.fn();
    status = result.status;
    bytes = result.bytes;
    signals = result.signals ?? 0;
  } catch (err) {
    errorCode = err instanceof Error ? err.message.slice(0, 64) : 'unknown';
    status = 500;
  }

  const durationMs = Date.now() - start;
  const costEur = estimateCost(opts.type, bytes, signals);

  // Prometheus
  metrics.apiCalls.labels(opts.type, opts.vid, String(status)).inc();
  metrics.apiLatency.labels(opts.type).observe(durationMs / 1000);
  metrics.estimatedCost.labels(opts.vid, opts.type).inc(costEur);
  if (errorCode && opts.type.startsWith('command')) {
    metrics.commandErrors.labels(opts.type, errorCode).inc();
  }
  if (opts.type === 'telemetry') {
    metrics.telemetryMsgs.labels(opts.vid).inc();
  }
  if (opts.type === 'wake') {
    metrics.wakeEvents.labels(opts.vid, 'manual').inc();
  }

  // Persistence (best-effort, non-blocking)
  await Promise.all([
    client.query(
      `INSERT INTO api_call_log
         (vid, ts, endpoint, method, status_code, bytes_in, duration_ms, cost_eur, error_code)
       VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7, $8)`,
      [opts.vid, opts.endpoint, opts.method, status, bytes, durationMs, costEur, errorCode]
    ),
    upsertDailyMetrics(client, opts, costEur, bytes, status >= 400),
  ]);
}

// ─── Aggregert daglig per-bil teller (én rad per bil per dag) ───
async function upsertDailyMetrics(
  client: PoolClient,
  opts: CallOptions,
  costEur: number,
  bytes: number,
  isError: boolean
): Promise<void> {
  // Map type → kolonner
  const cols: Record<string, [string, string]> = {
    rest:           ['rest_calls',     'cost_rest_eur'],
    command:        ['commands_other', 'cost_commands_eur'],
    command_charge: ['commands_charge_start', 'cost_commands_eur'],
    wake:           ['wake_events',    'cost_wake_eur'],
    telemetry:      ['telemetry_msgs', 'cost_telemetry_eur'],
  };
  const [countCol, costCol] = cols[opts.type];

  // PostgreSQL ON CONFLICT INCREMENT pattern
  await client.query(
    `INSERT INTO vehicle_api_metrics (vid, day, ${countCol}, ${costCol},
                                       cost_total_eur, telemetry_bytes,
                                       command_errors)
     VALUES ($1, CURRENT_DATE, 1, $2, $3, $4, $5)
     ON CONFLICT (vid, day) DO UPDATE SET
       ${countCol}      = vehicle_api_metrics.${countCol} + 1,
       ${costCol}       = vehicle_api_metrics.${costCol}  + EXCLUDED.${costCol},
       cost_total_eur   = vehicle_api_metrics.cost_total_eur + EXCLUDED.cost_total_eur,
       telemetry_bytes  = vehicle_api_metrics.telemetry_bytes + EXCLUDED.telemetry_bytes,
       command_errors   = vehicle_api_metrics.command_errors + EXCLUDED.command_errors`,
    [
      opts.vid,
      costEur,
      costEur,
      opts.type === 'telemetry' ? bytes : 0,
      isError && opts.type.startsWith('command') ? 1 : 0,
    ]
  );
}

// ─── Fastify-plugin for å eksponere Prometheus-metrics ───
export async function metricsPlugin(app: FastifyInstance) {
  app.get('/metrics', async (_req, reply) => {
    const { register } = await import('prom-client');
    reply.type(register.contentType);
    return register.metrics();
  });
}

// ─── Eksempel-bruk ───
//
//   await instrumentedCall(pgClient, {
//     vid:      'vehicle_123',
//     type:     'command_charge',
//     endpoint: 'commands/charge_start',
//     method:   'POST',
//     fn: async () => {
//       const res = await teslaClient.commands.chargeStart(vid);
//       return { status: res.status, bytes: res.bodySize };
//     },
//   });
//
// For telemetry (per batch som kommer inn over WS):
//
//   ws.on('message', async (data) => {
//     const batch = decodeBatch(data);
//     await instrumentedCall(pgClient, {
//       vid: batch.vid,
//       type: 'telemetry',
//       endpoint: 'fleet_telemetry/stream',
//       method: 'WS',
//       fn: async () => ({ status: 200, bytes: data.length, signals: batch.samples.length }),
//     });
//     for (const s of batch.samples) processSample(s);
//   });
