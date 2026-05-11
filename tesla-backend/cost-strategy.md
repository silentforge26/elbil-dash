# Tesla Dashboard — kostnadsstrategi

Dette dokumentet samler alle prinsippene og tiltakene som styrer enhetsøkonomien.
Oppdatert 2026-04-27.

## Kjerneprinsipp

**Alle frekvenser, signaler og kommandoer skal kunne forsvares mot en kostnadsmodell.**
Default er minimum nødvendig — vi argumenterer *opp* fra en sparsom baseline,
ikke ned fra en maksimal default. Lagt på minne som permanent designprinsipp.

## Per-bil kostnadsmål

| Komponent | Mål €/bil/mnd |
|---|---|
| Tesla Fleet API | 0.05 – 0.15 |
| Vår infrastruktur | 0.10 – 0.30 |
| Map-tiles | 0 (vi bruker SVG-only) |
| **Sum** | **0.15 – 0.45** |

Ved 1 000 brukere: ~€150–450/mnd totalkost. Ved 10 000: ~€1 500–4 500/mnd.
Dette er forretningsmodellens fundament — bruttomargin >95 % på €49/mnd-abonnement.

## Tesla API kostnadsbidrag

| Endpoint-type | Modell | Vår mitigasjon |
|---|---|---|
| Vehicle Data REST | Per-call | Kun ved cold-start, deretter 100 % streaming |
| Fleet Telemetry | Per signal × tid | Tiered freq + adaptive + delta-filter |
| Commands | Per-kall | Coalesce + rate-limit + diff |
| Wake-up | Indirekte | Aldri aktivt; respekter sleep-state |

## Optimaliseringslag (i prioritet)

### Lag 1 — Streaming over polling ✅
- Fleet Telemetry MQTT istedenfor REST polling
- ~10× færre API-kall, lavere latens, batteribesparende for bilen

### Lag 2 — Tiered signal-frekvens ✅
Per-signal `IntervalSeconds`, `MinimumDelta`, `ResendInterval`:

```
Power            1 Hz, delta 0.5 kW
Speed            0.5 Hz
Location         0.2 Hz, delta 25 m
Acceleration     1 Hz
BatteryLevel     on-change
RatedRange       60 s
ModuleTempMin/Max 30 s, delta 0.5 °C
Elevation        10 s, delta 5 m
OutsideTemp      60 s, delta 0.5 °C
ChargeState      event-driven
TpmsPressure*    event-driven
BrakePedal       event-driven
Gear             event-driven
```

### Lag 3 — Bil-side batching ✅
`BatchedTelemetryConfig` med 60 s-vindu. Bilen samler samples lokalt og sender én
MQTT-melding per minutt. Reduserer melding-count 60× og MQTT-handshake-overhead.

### Lag 4 — Adaptiv frekvens (TODO, planlagt)
Backend overvåker bil-state og justerer telemetry-config dynamisk:

```
Highway cruise:   0.2 Hz Power, 0.2 Hz GPS, 0.05 Hz temp  →  ~0.5 msg/s
City driving:     1 Hz Power, 0.5 Hz GPS, 0.05 Hz temp     →  ~1.5 msg/s
Hard accel/brake: 2 Hz Power, 1 Hz GPS                      →  ~3 msg/s (boost)
Idle stopped:     on-change only                            →  ~0
Charging:         on-change + 30 s temp                     →  ~0.05 msg/s
Parked:           on-change                                 →  ~0.01 msg/s
```

Estimert sparing: 40–50 % av telemetry-volum.

### Lag 5 — Command coalescing (TODO)

| Regel | Begrunnelse |
|---|---|
| Min 60 s mellom samme kommandotype til samme bil | Tesla rate-limit + stabilitet |
| Coalesce hvis flere endringer innenfor 10 min | Sender bare nettoendring |
| Bruk Tesla scheduled charging når mulig | Gratis — bilen styrer selv |
| Diff-basert: aldri send `charge_start` hvis allerede `Charging` | Sparer kall |
| Ikke retry samme kommando >3 ganger på 5 min | Beskytter mot retry-storm |

### Lag 6 — Sleep-aware design (TODO)
- Når bilen rapporterer `asleep` → backend lukker WS-tilkobling
- Bruker åpner appen → cached snapshot fra REST (TTL 60 s) — vekker ikke bilen
- Bilen vekker seg selv (lade-start, kjøring) → telemetry resumer

### Lag 7 — Caching (TODO)

| Data | Cache TTL | Hvor |
|---|---|---|
| `vehicle_config` (model, options) | 30 dgr | Postgres + Redis |
| `gui_settings` | 1 dgr | Redis |
| `vehicle_state.car_version` | 1 dgr | Redis |
| Brukerens kjøretøy-liste | 1 t | Redis |
| Spotpris (per zone-time) | inntil ny time publisert | Postgres |
| Battery pack capacity (utledet SoH) | 1 dgr | Postgres |

### Lag 8 — Per-bil budsjett-tak (TODO)

```yaml
budget:
  soft_eur:    0.20    # varsle ops + bruker
  hard_eur:    0.40    # auto-throttle: alle freq × 0.5
  kill_eur:    0.80    # streaming pauset, kun event-drevet
```

Beskytter mot bug eller anomali som kunne sendt en bil i kostnads-loop.
Brukeren får varsel og kan klikke "fortsett til full pris" hvis de vil overstyre.

## Metrics-rammeverk

### Backend-tellere
- `vehicle_api_metrics` (per bil, per dag) — se `schema.sql`
- `api_call_log` (per kall, granular) — for forensics og debugging

### Prometheus-metrikker
Eksponert fra backend for Grafana:

```
tesla_api_calls_total{type, vehicle_id, status}
tesla_api_latency_seconds{type, percentile}
tesla_telemetry_msgs_per_sec{vehicle_id}
tesla_command_errors_total{type, error_code}
tesla_wake_events_total{vehicle_id, reason}
tesla_estimated_cost_eur_total
tesla_active_streams
tesla_throttle_active{vehicle_id}
```

### Alerts (Prometheus + Alertmanager)
Se `grafana-dashboard.json` for ferdige paneler.

```yaml
- alert: VehicleCostSpike
  expr: increase(tesla_estimated_cost_eur_total[1h]) > 0.05
  for: 5m
  labels: { severity: warning }

- alert: TelemetryBlackout
  expr: rate(tesla_telemetry_msgs_per_sec[10m]) == 0
  for: 30m
  labels: { severity: critical }

- alert: CommandErrorBurst
  expr: rate(tesla_command_errors_total[5m]) > 0.1
  for: 5m
  labels: { severity: warning }

- alert: BudgetSoftCapApproached
  expr: budget_consumed_pct > 70
  for: 15m
  labels: { severity: notice }
```

## Bruker-transparens (Drift-tab i appen)

Gir brukeren synlighet over:
- Estimert API-kostnad denne måneden (mot budsjett-tak)
- Daglig forbruk siste 30 dgr
- Hvilke kategorier driver kostnad (telemetry/kommandoer/REST/wake)
- Hvilke signaler vi abonnerer på + frekvens
- **Spar-modus toggle** — frivillig 50 % freq-reduksjon for ~40 % besparelse

GDPR-fordel: full innsyn, ingen black-box.

## Implementerings-prioritet

| Fase | Tiltak | Verdi |
|---|---|---|
| MVP (uke 1–2) | `vehicle_api_metrics` tabell + middleware-counter + Grafana | Operasjonell synlighet fra dag én |
| Tidlig (uke 3–4) | Command rate-limit + coalescing | Beskytter mot dyre kommando-storms |
| Skalering (mnd 2) | Adaptiv frekvens-justering | 40–50 % volum-reduksjon |
| Skalering (mnd 2) | Per-bil budsjett-tak + kill-switch | Risiko-styring |
| Forretning (mnd 3) | Drift-tab i bruker-UI | Tillit + premium-tier-support |

## Sjekkliste for nye features

Før noen ny feature merges:

- [ ] Hvilke nye signaler/kall kreves?
- [ ] Hva er forventet volum (msgs/dag/bil)?
- [ ] Kan vi avlede fra eksisterende signaler i stedet?
- [ ] Hvis polling: hva er minimum TTL? Kan event-driven brukes?
- [ ] Hvis kommando: kan vi coalesce? Er state-diff nødvendig?
- [ ] Estimert kost-impact pr. bil pr. mnd?
- [ ] Oppdatert metrics + alerts hvis ny endpoint-type?
