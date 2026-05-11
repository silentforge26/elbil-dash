import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyWebsocket from '@fastify/websocket';
import { writeFile, chmod, mkdir, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, scrypt as _scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { spawn } from 'node:child_process';
import pg from 'pg';
import zlib from 'node:zlib';
import { Agent } from 'undici';
const scrypt = promisify(_scrypt);

// Egen dispatcher for tesla-http-proxy som bruker self-signed cert på localhost
const proxyDispatcher = new Agent({ connect: { rejectUnauthorized: false } });

// ────── Konfigurasjonsfil: backendconfig.json ──────
// Inneholder offentlige/miljø-spesifikke verdier (Tesla-URIer, AWS-IDer, paths osv.).
// Reelle hemmeligheter (PIN_HASH, COOKIE_SECRET, ORIGIN_SECRET, TESLA_CLIENT_SECRET,
// DB-passord) er IKKE i denne filen — de lastes via process.env fra
// /etc/tesla-backend/.env (som igjen kommer fra AWS Secrets Manager / SSM).
const CONFIG_PATH = process.env.BACKEND_CONFIG_PATH ?? './backendconfig.json';
let _config;
try {
  _config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
} catch (e) {
  console.error(`FATAL: kan ikke lese ${CONFIG_PATH}: ${e.message}`);
  process.exit(1);
}

const PORT = parseInt(process.env.PORT ?? '443', 10);
const HOST = process.env.HOST ?? '0.0.0.0';
const CLIENT_ID = process.env.TESLA_CLIENT_ID ?? _config.tesla.client_id;
const CLIENT_SECRET = required('TESLA_CLIENT_SECRET');
const ORIGIN_SECRET = required('ORIGIN_SECRET');
const COOKIE_SECRET = required('COOKIE_SECRET');
const PIN_HASH = required('PIN_HASH');
const REDIRECT_URI = process.env.REDIRECT_URI ?? _config.tesla.redirect_uri;
const AUDIENCE = _config.tesla.audience;
const TOKEN_URL = _config.tesla.token_url;
const AUTHORIZE_URL = _config.tesla.authorize_url;
const SCOPES = _config.tesla.scopes;
const TELEMETRY_HOSTNAME = _config.tesla.telemetry_hostname;
const TELEMETRY_PORT = _config.tesla.telemetry_port;
const VEHICLE_COMMAND_PROXY_URL = _config.tesla.vehicle_command_proxy_url;
const FOTOBOKS_CDN = _config.external.fotoboks_cdn;
const TOKEN_FILE = process.env.TOKEN_FILE ?? _config.paths.tokens_file;
const TLS_CA_PATH = _config.paths.tls_ca_path;
const TLS_KEY_PATH = process.env.TLS_KEY_PATH ?? '/opt/tesla-backend/certs/privkey.pem';
const TLS_CERT_PATH = process.env.TLS_CERT_PATH ?? '/opt/tesla-backend/certs/fullchain.pem';
const ENABLE_TLS = process.env.ENABLE_TLS !== 'false';
const COOKIE_OAUTH_PATH = `${_config.cookies.session_path}/oauth-callback`;
const COOKIE_SESSION_PATH = _config.cookies.session_path;
const SESSION_COOKIE = _config.cookies.session_cookie_name;
const DEVICE_COOKIE = _config.cookies.device_cookie_name;
const DEVICE_MAX_AGE_S = _config.cookies.device_max_age_seconds;
const SESSION_MAX_AGE_S = _config.cookies.session_max_age_seconds;
const ENROLL_CODE_TTL_MS = 5 * 60 * 1000; // 5 min

function required(name) {
  const v = process.env[name];
  if (!v) { console.error(`FATAL: ${name} env var missing`); process.exit(1); }
  return v;
}

const httpsOpts = ENABLE_TLS
  ? { key: await readFile(TLS_KEY_PATH), cert: await readFile(TLS_CERT_PATH) }
  : null;

const DB_HOST = required('DB_HOST');
const DB_USER = required('DB_USER');
const DB_PASSWORD = required('DB_PASSWORD');
const DB_NAME = process.env.DB_NAME ?? 'tesla';
const DB_CA_PATH = process.env.DB_CA_PATH ?? '/opt/tesla-backend/aws-rds-ca.pem';

const db = new pg.Pool({
  host: DB_HOST,
  port: 5432,
  user: DB_USER,
  password: DB_PASSWORD,
  database: DB_NAME,
  ssl: {
    ca: await readFile(DB_CA_PATH, 'utf8'),
    rejectUnauthorized: true,
  },
  max: 10,
  idleTimeoutMillis: 30000,
});

db.on('error', err => console.error('pg pool error:', err));

const app = Fastify({
  logger: { level: 'info' },
  trustProxy: true,
  ...(httpsOpts ? { https: httpsOpts } : {}),
});

await app.register(fastifyCookie, { secret: COOKIE_SECRET });
await app.register(fastifyRateLimit, {
  max: 300,
  timeWindow: '1 minute',
  keyGenerator: req => req.ip,
});

// Normaliser Tesla-Gear-enum til kort form (ShiftStateD → D)
function normalizeGear(g) {
  if (typeof g !== 'string') return null;
  if (g === 'ShiftStateInvalid' || g === '<invalid>') return null;
  if (g.startsWith('ShiftState')) return g.slice('ShiftState'.length);
  return g; // allerede kort
}
await app.register(fastifyWebsocket);

const loginAttempts = new Map();

function getLockoutSeconds(ip) {
  const e = loginAttempts.get(ip);
  if (!e?.lockedUntil) return 0;
  const remaining = e.lockedUntil - Date.now();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

function recordAttempt(ip, success) {
  if (success) { loginAttempts.delete(ip); return; }
  const e = loginAttempts.get(ip) ?? { count: 0, lockedUntil: 0 };
  e.count += 1;
  if (e.count >= 10) { e.lockedUntil = Date.now() + 60 * 60 * 1000; e.count = 0; }
  loginAttempts.set(ip, e);
}

async function verifyPin(pin) {
  if (!pin || typeof pin !== 'string' || !/^\d{4,12}$/.test(pin)) return false;
  const [saltHex, keyHex] = PIN_HASH.split(':');
  if (!saltHex || !keyHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(keyHex, 'hex');
  let got;
  try { got = await scrypt(pin, salt, expected.length); } catch { return false; }
  return got.length === expected.length && timingSafeEqual(got, expected);
}

app.get('/health', async () => {
  let dbOk = false;
  try {
    const r = await db.query('SELECT 1 AS ok');
    dbOk = r.rows[0].ok === 1;
  } catch (e) {
    /* ignore — health still 200 if app responds */
  }
  return { ok: true, db: dbOk, ts: Date.now() };
});

app.addHook('preHandler', async (req, reply) => {
  if (req.url === '/health') return;
  const got = req.headers['x-origin-secret'];
  if (!got || got !== ORIGIN_SECRET) {
    reply.code(401);
    return reply.send('unauthorized');
  }
});

// ─── Trusted-device-helpers ───
// Sliding refresh: hvis `reply` sendes inn, re-issues device-cookien med
// fersk expiry hver gang den valideres. Aktiv bruker holder seg pålogget i 90
// dgr fra siste interaksjon, ikke 90 dgr fra første registrering. Mister
// brukeren mobilen blir cookien død etter 90 dgr stillstand.
async function getValidDeviceId(req, reply = null) {
  const c = req.cookies?.[DEVICE_COOKIE];
  if (!c) return null;
  const u = req.unsignCookie(c);
  if (!u.valid) return null;
  const r = await db.query(
    'SELECT device_id, revoked_at FROM enrolled_devices WHERE device_id = $1::uuid',
    [u.value]
  );
  if (!r.rows.length || r.rows[0].revoked_at) return null;
  // Touch last_seen
  db.query('UPDATE enrolled_devices SET last_seen_at = NOW() WHERE device_id = $1::uuid', [u.value])
    .catch(() => {});
  // Sliding refresh av cookie-expiry
  if (reply) setDeviceCookie(reply, u.value);
  return u.value;
}

function setDeviceCookie(reply, deviceId) {
  // Path begrenset til /ELBil — cookien sendes IKKE til andre apper på <your-domain.tld>
  // (CV, SEO, spill, admin osv.). Browser har den i sin store, men kun ELBil-endepunkter
  // mottar den. Reduserer eksponering ved kompromittering av sibling-app.
  reply.setCookie(DEVICE_COOKIE, deviceId, {
    path: COOKIE_SESSION_PATH,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    signed: true,
    maxAge: DEVICE_MAX_AGE_S,
  });
}

async function autoEnrollDevice(req, reply, name = 'Auto-enrolled') {
  const ua = String(req.headers['user-agent'] ?? '').slice(0, 200);
  const r = await db.query(
    'INSERT INTO enrolled_devices (name, user_agent) VALUES ($1, $2) RETURNING device_id',
    [name, ua]
  );
  const id = r.rows[0].device_id;
  // Rydd evt. tidligere device-cookie satt på path='/' fra første versjon
  reply.clearCookie(DEVICE_COOKIE, { path: '/' });
  setDeviceCookie(reply, id);
  return id;
}

app.get('/ELBil/api/me', async (req, reply) => {
  const cookie = req.cookies?.[SESSION_COOKIE];
  const unsigned = cookie ? reply.unsignCookie(cookie) : { valid: false };
  if (!unsigned.valid) { reply.code(401); return { ok: false }; }

  // Grandfather: gyldig session uten device_id → enroll automatisk denne enheten.
  // Kun gyldig under utrullingen — etter alle eksisterende sessions har migrert
  // (~30 dgr ved cookie-utløp), kan denne fjernes for full streng håndhevelse.
  const deviceId = await getValidDeviceId(req);
  if (!deviceId) {
    await autoEnrollDevice(req, reply, 'Auto-enrolled (grandfather)');
  }
  return { ok: true };
});

// Dashboard-HTML serveres KUN bak requireSession. Ukjente klienter får aldri
// se applikasjons-koden — kun login-siden (på S3) er offentlig. Filen ligger
// i /opt/tesla-backend/static/dashboard.html (deployes via scp i deploy-script).
app.get('/ELBil/app', async (req, reply) => {
  const cookie = req.cookies?.[SESSION_COOKIE];
  const unsigned = cookie ? reply.unsignCookie(cookie) : { valid: false };
  if (!unsigned.valid) {
    reply.code(302); reply.header('location', '/ELBil/'); return reply.send();
  }
  try {
    const html = await readFile('/opt/tesla-backend/static/dashboard.html', 'utf8');
    reply.header('content-type', 'text/html; charset=utf-8');
    reply.header('cache-control', 'no-cache, no-store, must-revalidate');
    return reply.send(html);
  } catch (e) {
    app.log.error({ err: e.message }, 'dashboard.html not found');
    reply.code(500); return { ok: false, reason: 'dashboard_missing' };
  }
});

// Auth-status: sjekker både session OG device uten å kreve PIN-input.
// Brukes av PIN-skjermen til å avgjøre OM den skal vises (ekte enhet)
// eller om enrollment-flyten skal aktiveres direkte (ukjent enhet) —
// før PIN-pad eksponeres for potensielt fiendtlig kontekst.
// Rate-limit 30/min per IP for å hindre at endepunktet brukes til å probe
// auth-state masseparallellt (selv om det ikke lekker mer enn nødvendig).
app.get('/ELBil/api/auth-status', {
  config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
}, async (req, reply) => {
  const sessCookie = req.cookies?.[SESSION_COOKIE];
  const sess = sessCookie ? reply.unsignCookie(sessCookie) : { valid: false };
  // Pass reply for sliding-refresh av device-cookie på hver auth-status-call
  const deviceId = await getValidDeviceId(req, reply);
  return {
    ok: true,
    session_valid: !!sess.valid,
    device_known: !!deviceId,
  };
});

app.post('/ELBil/api/login', {
  config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
}, async (req, reply) => {
  const ip = req.ip;
  const lockedFor = getLockoutSeconds(ip);
  if (lockedFor) { reply.code(429); return { ok: false, lockedFor }; }

  // Krev godkjent enhet FØR PIN sjekkes — eliminerer brute-force fra ukjente browsere.
  // Generisk 401 uten reason-kode: frontend bruker /api/auth-status for å avgjøre
  // om enrollment trengs FØR PIN-feltet vises i det hele tatt, så denne stien skal
  // ikke nås i normal flow. Eksterne sondering får bare "no auth" tilbake.
  const deviceId = await getValidDeviceId(req);
  if (!deviceId) {
    reply.code(401);
    return { ok: false };
  }

  const valid = await verifyPin(req.body?.pin);
  recordAttempt(ip, valid);
  if (!valid) {
    // Ved 3+ feilforsøk: signaler frontend at den skal vise Ogar.
    // Eksisterende 10-fail/1t-lockout gjelder fortsatt for harder rate-limit.
    const fails = loginAttempts.get(ip)?.count ?? 0;
    reply.code(401);
    return { ok: false, ogar: fails >= 3 };
  }

  reply.setCookie(SESSION_COOKIE, randomBytes(32).toString('base64url'), {
    path: COOKIE_SESSION_PATH,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    signed: true,
    maxAge: SESSION_MAX_AGE_S,
  });
  return { ok: true };
});

// Enrolment-flyt: ny enhet leverer 6-sifret kode (generert fra eksisterende enhet) + PIN
app.post('/ELBil/api/enroll', {
  config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
}, async (req, reply) => {
  const code = String(req.body?.code ?? '');
  const pin = String(req.body?.pin ?? '');
  const name = String(req.body?.name ?? 'Ukjent enhet').slice(0, 60);

  if (!/^[0-9]{6}$/.test(code)) { reply.code(400); return { ok: false, reason: 'invalid_code_format' }; }

  // PIN først (tregsom scrypt — beskytter mot trivielt forsøk)
  const ip = req.ip;
  const lockedFor = getLockoutSeconds(ip);
  if (lockedFor) { reply.code(429); return { ok: false, lockedFor }; }
  const pinValid = await verifyPin(pin);
  recordAttempt(ip, pinValid);
  if (!pinValid) { reply.code(401); return { ok: false, reason: 'invalid_pin' }; }

  // Kode-validering
  const codeHash = createHash('sha256').update(code).digest('hex');
  const cr = await db.query(
    'SELECT code_hash, expires_at, claimed_at FROM enrollment_codes WHERE code_hash = $1',
    [codeHash]
  );
  if (!cr.rows.length) { reply.code(404); return { ok: false, reason: 'code_not_found' }; }
  if (cr.rows[0].claimed_at) { reply.code(410); return { ok: false, reason: 'code_already_used' }; }
  if (new Date(cr.rows[0].expires_at) < new Date()) { reply.code(410); return { ok: false, reason: 'code_expired' }; }

  // Opprett enhet + marker kode brukt + sett cookies
  const ua = String(req.headers['user-agent'] ?? '').slice(0, 200);
  const ins = await db.query(
    'INSERT INTO enrolled_devices (name, user_agent) VALUES ($1, $2) RETURNING device_id',
    [name, ua]
  );
  const newDeviceId = ins.rows[0].device_id;
  await db.query(
    'UPDATE enrollment_codes SET claimed_at = NOW(), claimed_by = $1::uuid WHERE code_hash = $2',
    [newDeviceId, codeHash]
  );
  setDeviceCookie(reply, newDeviceId);
  reply.setCookie(SESSION_COOKIE, randomBytes(32).toString('base64url'), {
    path: COOKIE_SESSION_PATH,
    httpOnly: true, secure: true, sameSite: 'lax',
    signed: true, maxAge: SESSION_MAX_AGE_S,
  });
  return { ok: true, device_id: newDeviceId };
});

app.post('/ELBil/api/logout', async (req, reply) => {
  reply.clearCookie(SESSION_COOKIE, { path: COOKIE_SESSION_PATH });
  return { ok: true };
});

// ═══════════════════════════════════════════════════════════════
//  Live telemetry pipeline:
//  fleet-telemetry (systemd) → journalctl-tail → in-memory state → WS-broadcast + DB-insert
// ═══════════════════════════════════════════════════════════════

const vehicleState = new Map(); // vin -> latest fields
const vinToVidCache = new Map(); // vin -> our DB vehicles.vid
const wsClients = new Set();
const activeChargeSession = new Map(); // vin -> { started_at, start_soc }
const activeTrip = new Map(); // vin -> trip-state-akkumulator
const PARK_GRACE_MS = 10 * 60 * 1000; // 10 min: tid i Park før trip finaliseres
// Hard accel/brems-terskler i m/s² (asymmetriske — bremsing tåler høyere terskel naturlig).
// Default: 0.45 g accel (= 0-100 på ~6.3 s, sportlig launch) og 0.60 g brems (over normalt).
const HARD_ACCEL_MS2 = parseFloat(process.env.HARD_ACCEL_MS2 ?? '3.92'); // 0.40 g
const HARD_BRAKE_MS2 = parseFloat(process.env.HARD_BRAKE_MS2 ?? '4.91'); // 0.50 g
// Brem-eventet kan ha trigget rett før/etter VehicleSpeed-samplet — utvid søkevinduet
const BRAKE_OVERLAP_MS = 1500;

// Beregner kr-kostnad for AC-hjemmelading basert på norgespris/spot + nettleie.
// Distribuerer energi proporsjonalt over time-slottene sesjonen spenner over.
// Returnerer null hvis vi ikke har grunnlag (f.eks. mangler spot-data og norgespris er av).
// Norge bounding box for kost-beregning (Nord Pool NO-soner dekker kun fastland + Lofoten/Tromsø).
// Hvis bilen lader UTENFOR denne boksen, returnerer vi null cost — vi vil ikke gjette feil pris.
function isInNorway(lat, lon) {
  if (typeof lat !== 'number' || typeof lon !== 'number') return false;
  return lat >= 57 && lat <= 72 && lon >= 4 && lon <= 32;
}

async function calculateChargeCostNok(dbVid, startedAt, endedAt, energyKwh) {
  if (!energyKwh || energyKwh <= 0) return null;

  // GPS-fence: hvis vi har Location-data og bilen lader utenlands, returner null.
  // Mangler Location → anta hjemme-Norge (fallback for korte sesjoner uten location-update).
  const locRow = await db.query(
    `SELECT value_json FROM telemetry_raw
     WHERE vid=$1 AND signal='Location' AND ts BETWEEN $2 AND $3
     ORDER BY ts ASC LIMIT 1`,
    [dbVid, startedAt, endedAt]
  );
  if (locRow.rows.length) {
    const loc = locRow.rows[0].value_json;
    const lat = typeof loc === 'object' ? loc?.latitude : null;
    const lon = typeof loc === 'object' ? loc?.longitude : null;
    if (lat != null && lon != null && !isInNorway(lat, lon)) {
      return null; // utenlands — ingen kostnadsberegning
    }
  }

  const r = await db.query('SELECT norgespris_enabled, norgespris_rate_nok_kwh, grid_fee_day_nok_kwh, grid_fee_night_nok_kwh, price_zone FROM charging_rules WHERE vid=$1', [dbVid]);
  const cfg = r.rows[0] ?? {};
  const norgespris = cfg.norgespris_enabled ?? true;
  const norgesprisRate = parseFloat(cfg.norgespris_rate_nok_kwh ?? 0.50);
  const gridDay   = parseFloat(cfg.grid_fee_day_nok_kwh   ?? 0.50);
  const gridNight = parseFloat(cfg.grid_fee_night_nok_kwh ?? 0.40);
  const zone = cfg.price_zone ?? 'NO1';

  const start = new Date(startedAt);
  const end = new Date(endedAt);
  const totalSec = Math.max(1, (end - start) / 1000);
  if (totalSec < 60) return null; // for kort til realistisk å fordele

  // Splitt sesjonen i time-slotter (lokaltid Oslo for korrekt dag/natt-grense)
  const slots = [];
  let cursor = new Date(start);
  while (cursor < end) {
    const oslo = new Date(cursor.toLocaleString('en-US', { timeZone: 'Europe/Oslo' }));
    const nextHour = new Date(cursor);
    nextHour.setMinutes(0, 0, 0);
    nextHour.setHours(nextHour.getHours() + 1);
    const slotEnd = nextHour < end ? nextHour : end;
    slots.push({ start: new Date(cursor), end: slotEnd, hour_local: oslo.getHours(), dow_local: oslo.getDay() });
    cursor = slotEnd;
  }

  let totalCost = 0;
  for (const s of slots) {
    const sec = (s.end - s.start) / 1000;
    const energyShare = energyKwh * (sec / totalSec);

    // Energi-pris
    let energyPrice;
    if (norgespris) {
      energyPrice = norgesprisRate;
    } else {
      // Hent spot for time-slott — sjekk hour_starts_at i UTC
      const hourStartUtc = new Date(s.start);
      hourStartUtc.setMinutes(0, 0, 0);
      const sp = await db.query(
        `SELECT price_nok_kwh FROM spot_prices WHERE zone=$1 AND hour_starts_at=$2 LIMIT 1`,
        [zone, hourStartUtc.toISOString()]
      );
      energyPrice = sp.rows[0]?.price_nok_kwh != null ? parseFloat(sp.rows[0].price_nok_kwh) : 1.0; // fallback 1 kr
    }

    // Nettleie: dag = mandag-fredag 06-22, ellers natt/helg
    const isWeekday = s.dow_local >= 1 && s.dow_local <= 5;
    const isDayHour = s.hour_local >= 6 && s.hour_local < 22;
    const gridFee = (isWeekday && isDayHour) ? gridDay : gridNight;

    totalCost += energyShare * (energyPrice + gridFee);
  }
  return Math.round(totalCost * 100) / 100;
}

async function finalizeTrip(vin, dbVid) {
  const t = activeTrip.get(vin);
  if (!t) return;
  try {
    const ended_at = new Date().toISOString();
    const duration_min = (Date.now() - new Date(t.started_at).getTime()) / 60000;
    const distance_km = t.distance_m / 1000;
    const avg_speed = t.speed_samples > 0 ? t.speed_sum / t.speed_samples : 0;
    const used_kwh = t.energy_used_wh / 1000;
    const regen_kwh = t.energy_regen_wh / 1000;
    const net_kwh = used_kwh - regen_kwh;
    const wh_per_km = distance_km > 0.1 ? (net_kwh * 1000) / distance_km : null;
    const BASELINE_WH_PER_KM = 205;
    const score_eco = wh_per_km != null
      ? Math.max(0, Math.min(100, Math.round(100 - (Math.max(0, wh_per_km / BASELINE_WH_PER_KM - 1)) * 100)))
      : null;
    const score_safety = Math.max(0, Math.min(100, 100 - 5 * t.hard_accel - 5 * t.hard_brake));
    const regen_ratio_pct = used_kwh > 0 ? Math.min(100, regen_kwh / used_kwh * 100) : null;
    const score_total = score_eco != null ? Math.round((score_eco + score_safety) / 2) : score_safety;
    const merged = vehicleState.get(vin) ?? {};
    await db.query(`
      INSERT INTO trips (
        vid, started_at, ended_at, start_lat, start_lon, end_lat, end_lon,
        distance_km, duration_min, avg_speed_kmh, max_speed_kmh,
        energy_used_kwh, energy_regen_kwh, net_kwh, wh_per_km,
        start_soc, end_soc, score_total, score_eco, score_safety,
        hard_accel, hard_brake, regen_ratio_pct
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
    `, [
      dbVid, t.started_at, ended_at, t.start_lat, t.start_lon,
      t.end_lat ?? merged.Location?.latitude ?? null,
      t.end_lon ?? merged.Location?.longitude ?? null,
      distance_km, duration_min, avg_speed, t.max_speed,
      used_kwh, regen_kwh, net_kwh, wh_per_km,
      t.start_soc, t.end_soc_at_park ?? merged.BatteryLevel ?? null,
      score_total, score_eco, score_safety,
      t.hard_accel, t.hard_brake, regen_ratio_pct,
    ]);
  } catch (e) { console.error('trip insert failed:', e.message); }
  activeTrip.delete(vin);
}

async function vinToVid(vin) {
  if (vinToVidCache.has(vin)) return vinToVidCache.get(vin);
  try {
    const r = await db.query('SELECT vid FROM vehicles WHERE vin = $1 LIMIT 1', [vin]);
    if (r.rows.length) {
      vinToVidCache.set(vin, r.rows[0].vid);
      return r.rows[0].vid;
    }
  } catch {}
  return null;
}

async function handleTelemetry(data, metadata) {
  const vin = metadata?.vin ?? data?.Vin;
  if (!vin) return;

  const txtype = metadata?.txtype ?? 'V';
  const dbVid = await vinToVid(vin);

  // Alerts/Errors → egen tabell + WS-broadcast
  if (txtype === 'alerts' || txtype === 'errors') {
    if (dbVid) {
      try {
        await db.query(
          'INSERT INTO vehicle_alerts (vid, txtype, payload) VALUES ($1, $2, $3)',
          [dbVid, txtype, data]
        );
      } catch {/* swallow */}
    }
    const alertMsg = JSON.stringify({ vin, alert: { txtype, data, ts: Date.now() } });
    for (const ws of wsClients) if (ws.readyState === 1) try { ws.send(alertMsg); } catch {}
    return;
  }

  // Standard telemetry (V records)
  // Tesla protobuf rapporterer alle distance/range/speed-signaler i miles & mph,
  // uansett bilens GUI-innstilling. Konverter til metric på ingest så DB + downstream
  // alltid jobber i km/kmh.
  const KM_PER_MI = 1.609344;
  const IMPERIAL_FIELDS = ['VehicleSpeed', 'Odometer', 'RatedRange', 'IdealBatteryRange'];
  for (const k of IMPERIAL_FIELDS) {
    if (typeof data[k] === 'number') data[k] = data[k] * KM_PER_MI;
  }

  const prevState = vehicleState.get(vin) ?? {};
  const merged = { ...prevState, ...data, _ts: Date.now() };
  vehicleState.set(vin, merged);

  // Live trip-deteksjon (Gear-overganger) — med debounce: kort park tilbake-til-D fortsetter samme tur.
  if (data.Gear !== undefined && dbVid) {
    const newGear = normalizeGear(data.Gear);
    const prevGear = normalizeGear(prevState.Gear);
    const driving = (g) => g === 'D' || g === 'R';

    if (newGear && driving(newGear) && !driving(prevGear)) {
      const existing = activeTrip.get(vin);
      if (existing && existing.park_since) {
        // Tilbake i kjøring innen grace — fjern pending-end og fortsett samme tur
        delete existing.park_since;
        app.log.info({ vin }, 'trip resumed (park grace)');
      } else if (!existing) {
        // Helt ny tur
        activeTrip.set(vin, {
          started_at: new Date(data.CreatedAt ?? Date.now()).toISOString(),
          start_soc: merged.BatteryLevel ?? merged.Soc ?? null,
          start_lat: merged.Location?.latitude ?? null,
          start_lon: merged.Location?.longitude ?? null,
          distance_m: 0,
          energy_used_wh: 0,
          energy_regen_wh: 0,
          max_speed: 0,
          speed_sum: 0,
          speed_samples: 0,
          hard_accel: 0,
          hard_brake: 0,
          last_ts: Date.now(),
          last_sample_ts: null,        // siste VehicleSpeed-sample sin CreatedAt
          brake_press_start: null,     // tid for siste BrakePedal=true (åpen intervall)
          brake_intervals: [],         // [start, end]-par i ms — utvidet med BRAKE_OVERLAP_MS
        });
      }
    } else if (newGear === 'P' && driving(prevGear)) {
      // Marker pending-end men IKKE persister ennå
      const t = activeTrip.get(vin);
      if (t) {
        t.park_since = Date.now();
        t.end_lat = merged.Location?.latitude ?? null;
        t.end_lon = merged.Location?.longitude ?? null;
        t.end_soc_at_park = merged.BatteryLevel ?? merged.Soc ?? null;
        app.log.info({ vin }, 'trip park-pending (debounce 10 min)');
      }
    }
  }

  // Hvis bilen begynner å lade mens i Park → klar avslutning, finalize umiddelbart.
  // Tesla 2017 X 100D rapporterer 'Enable' eller 'Precharge' under aktiv lading, ikke 'Charging'.
  const NON_CHARGING_STATES = new Set(['Standby', 'Disconnected', 'NoPower', 'Idle']);
  const isCharging = (cs) => cs != null && !NON_CHARGING_STATES.has(cs);
  if (data.ChargeState !== undefined && isCharging(data.ChargeState) && !isCharging(prevState.ChargeState) && dbVid) {
    const t = activeTrip.get(vin);
    if (t && t.park_since) {
      app.log.info({ vin }, 'trip finalized via charging-start');
      await finalizeTrip(vin, dbVid);
    }
  }

  // Akkumuler distance + energi mens trip er aktiv
  const t = activeTrip.get(vin);
  if (t) {
    // Håndter BrakePedal-events: bygg intervaller av pedal-trykt-perioder.
    // Brukes til å filtrere ut regen-only retardasjon OG autopilot-fantombrems
    // (begge har BrakePedal=false fordi fysisk pedal ikke beveger seg).
    if (data.BrakePedal !== undefined) {
      const pressed = data.BrakePedal === true || String(data.BrakePedal) === 'true';
      const bts = data.CreatedAt ? new Date(data.CreatedAt).getTime() : Date.now();
      if (pressed && t.brake_press_start == null) {
        t.brake_press_start = bts;
      } else if (!pressed && t.brake_press_start != null) {
        t.brake_intervals.push([t.brake_press_start - BRAKE_OVERLAP_MS, bts + BRAKE_OVERLAP_MS]);
        t.brake_press_start = null;
      }
    }

    // Bruk per-sample CreatedAt fra bilen — IKKE server-veggeklokke. Server.now()
    // gir feil dt når Fleet Telemetry batcher meldinger (60s-vindu i bilen → mange
    // samples ankommer med ~ms-mellomrom server-side selv om de er sekunder fra
    // hverandre i bilen). CreatedAt-basert dt er den eneste pålitelige kilden.
    const sampleTs = data.CreatedAt ? new Date(data.CreatedAt).getTime() : Date.now();
    const dtSec = t.last_sample_ts ? (sampleTs - t.last_sample_ts) / 1000 : 0;
    if (dtSec > 0 && dtSec < 60) { // sanity-cap
      const speedKmh = merged.VehicleSpeed;
      if (typeof speedKmh === 'number' && speedKmh >= 0) {
        t.distance_m += speedKmh * (1000 / 3600) * dtSec;
        if (speedKmh > t.max_speed) t.max_speed = speedKmh;
        if (speedKmh > 0.5) { t.speed_sum += speedKmh; t.speed_samples++; }
        // Hendelses-deteksjon via VehicleSpeed-derivat. Terskler: accel 0.40 g,
        // brems 0.50 g (over typisk regen-only). dt-vindu 0.5-10 s reflekterer
        // faktisk sample-rate (MinDelta 2 km/h + 0.5 Hz gir 2-30 s mellom samples).
        // Hard_brake teller KUN hvis BrakePedal var trykket innenfor deceleration-vinduet.
        if (typeof t.last_speed === 'number' && dtSec > 0.5 && dtSec < 10) {
          const accelMs2 = ((speedKmh - t.last_speed) / 3.6) / dtSec;
          if (accelMs2 > HARD_ACCEL_MS2) t.hard_accel++;
          else if (accelMs2 < -HARD_BRAKE_MS2) {
            const midTs = (t.last_sample_ts + sampleTs) / 2;
            const brakeActive = t.brake_press_start != null ||
                                t.brake_intervals.some(([a, b]) => midTs >= a && midTs <= b);
            if (brakeActive) t.hard_brake++;
          }
        }
        t.last_speed = speedKmh;
      }
      const v = merged.PackVoltage, i = merged.PackCurrent;
      if (typeof v === 'number' && typeof i === 'number') {
        // Bucket-mapping byttet: Tesla rapporterer positivt produkt under regen, negativt under drift
        const wh = v * i * (dtSec / 3600);
        if (wh > 0) t.energy_regen_wh += wh;
        else        t.energy_used_wh += -wh;
      }
    }
    t.last_sample_ts = sampleTs;
    t.last_ts = Date.now();  // beholdt for evt. server-time-bruk andre steder
  }

  // Live charge-session-deteksjon (ChargeState-overganger).
  // Tesla 2017 X 100D bruker 'Enable'/'Precharge' for aktiv lading (ikke 'Charging'-strengen).
  // Vi definerer "lader" = ChargeState er ikke i {Standby, Disconnected, NoPower, Idle}.
  if (data.ChargeState !== undefined && dbVid) {
    const prevCs = prevState.ChargeState;
    const newCs = data.ChargeState;
    const wasCharging = isCharging(prevCs);
    const nowCharging = isCharging(newCs);
    if (nowCharging && !wasCharging) {
      activeChargeSession.set(vin, {
        started_at: new Date(data.CreatedAt ?? Date.now()).toISOString(),
        start_soc: merged.BatteryLevel ?? merged.Soc ?? null,
        // Snapshot kumulative tellere ved sesjons-start — brukes til delta-beregning
        // ved lukking. Sikrer at vi måler energi LEVERT i denne sesjonen, ikke en
        // stale verdi som ligger igjen fra forrige reelle lading.
        start_ac_kwh: typeof merged.ACChargingEnergyIn === 'number' ? merged.ACChargingEnergyIn : null,
        start_dc_kwh: typeof merged.DCChargingEnergyIn === 'number' ? merged.DCChargingEnergyIn : null,
      });
    } else if (wasCharging && !nowCharging) {
      const sess = activeChargeSession.get(vin);
      if (sess) {
        try {
          const acEnd = typeof merged.ACChargingEnergyIn === 'number' ? merged.ACChargingEnergyIn : null;
          const dcEnd = typeof merged.DCChargingEnergyIn === 'number' ? merged.DCChargingEnergyIn : null;
          // Delta-beregning: end - start. Hvis start-snapshot manglet (sesjon åpnet
          // før vi rakk å lese tellere), fall tilbake til kumulativ-verdien.
          const acDelta = (acEnd != null && sess.start_ac_kwh != null) ? Math.max(0, acEnd - sess.start_ac_kwh) : null;
          const dcDelta = (dcEnd != null && sess.start_dc_kwh != null) ? Math.max(0, dcEnd - sess.start_dc_kwh) : null;
          const acKwh = acDelta != null ? acDelta : (acEnd != null && acEnd > 0 ? acEnd : null);
          const dcKwh = dcDelta != null ? dcDelta : (dcEnd != null && dcEnd > 0 ? dcEnd : null);
          const energyKwh = (acKwh != null && acKwh > 0) ? acKwh
                          : (dcKwh != null && dcKwh > 0) ? dcKwh
                          : null;
          const chargerType = (acKwh != null && acKwh > 0) ? 'AC'
                            : (dcKwh != null && dcKwh > 0) ? 'DC' : null;
          const endedAt = new Date(data.CreatedAt ?? Date.now()).toISOString();
          const endSoc = merged.BatteryLevel ?? merged.Soc ?? null;

          // Sanity-gate: forkast ghost-sesjoner (typisk bil-wake-up uten reell
          // energi-overføring). Krav for INSERT: enten ≥1% SoC-økning ELLER ≥0.5 kWh
          // målt overført, OG sesjonen må ha vart minst 60 sek.
          const socDelta = (endSoc != null && sess.start_soc != null) ? endSoc - sess.start_soc : null;
          const durMs = new Date(endedAt) - new Date(sess.started_at);
          const noSocGain = socDelta == null || socDelta < 1;
          const noEnergy = energyKwh == null || energyKwh < 0.5;
          const tooShort = durMs < 60_000;

          if ((noSocGain && noEnergy) || tooShort) {
            app.log.info({ vin, socDelta, energyKwh, durMs, prevCs, newCs },
                         'charge session discarded as ghost');
          } else {
            const costNok = chargerType === 'AC'
              ? await calculateChargeCostNok(dbVid, sess.started_at, endedAt, energyKwh)
              : null;
            await db.query(`
              INSERT INTO charge_sessions (vid, started_at, ended_at, start_soc, end_soc,
                                           energy_added_kwh, cost_nok, charger_type, brand, source, scheduled_by_us)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'live', FALSE)
              ON CONFLICT (vid, started_at) DO NOTHING
            `, [dbVid, sess.started_at, endedAt,
                sess.start_soc, endSoc,
                energyKwh, costNok, chargerType, chargerType === 'AC' ? 'Tesla Wall Connector' : null]);
          }
        } catch (e) { app.log.warn({ err: e.message }, 'live charge session insert failed'); }
        activeChargeSession.delete(vin);
      }
    }
  }

  const message = JSON.stringify({ vin, data: merged });
  for (const ws of wsClients) {
    if (ws.readyState === 1) {
      try { ws.send(message); } catch {}
    }
  }

  if (!dbVid) return;
  const ts = data?.CreatedAt ? new Date(data.CreatedAt).toISOString() : new Date().toISOString();
  for (const [signal, value] of Object.entries(data)) {
    if (['CreatedAt', 'IsResend', 'Vin'].includes(signal)) continue;
    if (value === '<invalid>' || value == null) continue;
    const isNum = typeof value === 'number';
    const isObj = value && typeof value === 'object';
    try {
      await db.query(
        `INSERT INTO telemetry_raw (vid, ts, signal, value_num, value_text, value_json)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (vid, ts, signal) DO NOTHING`,
        [dbVid, ts, signal,
          isNum ? value : null,
          (!isNum && !isObj) ? String(value) : null,
          isObj ? value : null]
      );
    } catch {/* swallow individual insert errors */}
  }
}

function startJournalTail() {
  const proc = spawn('journalctl', [
    '-f', '-u', 'fleet-telemetry', '--output=json', '--since', 'now', '-n', '0',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const msg = entry.MESSAGE;
        if (typeof msg !== 'string') continue;
        const payload = JSON.parse(msg);
        if (payload.msg !== 'record_payload' || !payload.data) continue;
        handleTelemetry(payload.data, payload.metadata).catch(() => {});
      } catch {/* not a JSON message we care about */}
    }
  });
  proc.stderr.on('data', d => app.log.warn({ stderr: d.toString() }, 'journalctl stderr'));
  proc.on('exit', code => {
    app.log.error({ code }, 'journalctl exited, restarting in 5s');
    setTimeout(startJournalTail, 5000);
  });
}

app.register(async (instance) => {
  instance.get('/ELBil/api/data/ws', {
    websocket: true,
    preValidation: async (req, reply) => {
      const cookie = req.cookies?.[SESSION_COOKIE];
      const unsigned = cookie ? req.unsignCookie(cookie) : { valid: false };
      if (!unsigned.valid) {
        reply.code(401).send({ ok: false, reason: 'no_session' });
      }
    },
  }, (socket, req) => {
    wsClients.add(socket);
    for (const [vin, data] of vehicleState.entries()) {
      try { socket.send(JSON.stringify({ vin, data })); } catch {}
    }
    socket.on('close', () => wsClients.delete(socket));
    socket.on('error', () => wsClients.delete(socket));
  });
});

startJournalTail();

// Helper: alle /api/data/* krever gyldig session-cookie
function requireSession(req, reply) {
  const cookie = req.cookies?.[SESSION_COOKIE];
  const unsigned = cookie ? reply.unsignCookie(cookie) : { valid: false };
  if (!unsigned.valid) { reply.code(401); reply.send({ ok: false, reason: 'no_session' }); return false; }
  return true;
}

async function loadTokens() {
  try { return JSON.parse(await readFile(TOKEN_FILE, 'utf8')); }
  catch { return null; }
}

// Wrapper for Tesla-API-kall: logger til api_call_log for kostnads-tracking
async function teslaFetch(url, opts = {}) {
  const start = Date.now();
  let r, err;
  try { r = await fetch(url, opts); } catch (e) { err = e; }
  const dur = Date.now() - start;
  const endpoint = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0];
  const method = opts.method ?? 'GET';
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1').catch(() => ({ rows: [] }));
  const vid = v.rows?.[0]?.vid ?? '';
  // Tesla pricing-snitt: ~€0.0000023 per kall (data point); kommandoer er litt dyrere
  const cost_eur = endpoint.includes('/command/') ? 0.000005 : 0.0000023;
  try {
    if (vid) {
      await db.query(`
        INSERT INTO api_call_log (vid, ts, endpoint, method, status_code, duration_ms, cost_eur, error_code)
        VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7)
      `, [vid, endpoint, method, r?.status ?? 0, dur, cost_eur, err?.code ?? null]);
    }
  } catch {}
  if (err) throw err;
  return r;
}

// In-memory cache med TTL — reduserer DB-treff på data som ikke endrer seg ofte
const apiCache = new Map();
async function cached(key, ttlMs, fn) {
  const now = Date.now();
  const e = apiCache.get(key);
  if (e && e.expiresAt > now) return e.value;
  const v = await fn();
  apiCache.set(key, { value: v, expiresAt: now + ttlMs });
  return v;
}

// ═══════════════════════════════════════════════════════════════
//  Spotpris-fetcher fra hvakosterstrommen.no (gratis, ingen auth)
// ═══════════════════════════════════════════════════════════════
async function fetchSpotPrices(zone = 'NO1', dateStr = null) {
  const d = dateStr ? new Date(dateStr) : new Date();
  const y = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const url = `https://www.hvakosterstrommen.no/api/v1/prices/${y}/${mm}-${dd}_${zone}.json`;
  const r = await fetch(url);
  if (!r.ok) return { ok: false, status: r.status };
  const data = await r.json();
  let inserted = 0;
  for (const row of data) {
    try {
      await db.query(`
        INSERT INTO spot_prices (zone, hour_starts_at, price_nok_kwh, source, fetched_at)
        VALUES ($1, $2, $3, 'hvask', NOW())
        ON CONFLICT (zone, hour_starts_at) DO UPDATE SET
          price_nok_kwh = EXCLUDED.price_nok_kwh,
          fetched_at = NOW()
      `, [zone, row.time_start, row.NOK_per_kWh]);
      inserted++;
    } catch {}
  }
  return { ok: true, count: inserted };
}

async function refreshSpotPricesAllZones() {
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 86400000);
  for (const zone of ['NO1', 'NO2', 'NO3', 'NO4', 'NO5']) {
    try {
      await fetchSpotPrices(zone, today.toISOString());
      // Tomorrow's prices typically published ~13:00 CET
      if (today.getUTCHours() >= 11) {
        await fetchSpotPrices(zone, tomorrow.toISOString());
      }
    } catch (e) {
      app.log.warn({ zone, err: e.message }, 'spotpris fetch failed');
    }
  }
}

// ═══════════════════════════════════════════════════════════════
//  Smart-lading: send kommandoer til bil via tesla-http-proxy
// ═══════════════════════════════════════════════════════════════
async function callTeslaCommand(endpoint, body) {
  const tokens = await loadTokens();
  if (!tokens?.access_token) return { ok: false, reason: 'no_tokens' };
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const vid = v.rows[0].vid;
  try {
    const r = await teslaFetch(`${VEHICLE_COMMAND_PROXY_URL}/api/1/vehicles/${vid}/command/${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      dispatcher: proxyDispatcher,
    });
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return r.ok ? { ok: true, response: parsed } : { ok: false, status: r.status, response: parsed };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Beregn billigste `durationHr`-timers vindu blant `prices` der vinduet
// avsluttes innen `readyByMs`. Returnerer { startMs, totalCost } eller null.
function computeOptimalWindow(prices, durationHr, readyByMs) {
  const dur = Math.max(1, Math.ceil(durationHr));
  let best = null;
  for (let i = 0; i <= prices.length - dur; i++) {
    const startMs = new Date(prices[i].hour).getTime();
    const endMs = startMs + dur * 3600 * 1000;
    if (startMs < Date.now()) continue;
    if (endMs > readyByMs) continue;
    let cost = 0;
    for (let j = 0; j < dur; j++) cost += prices[i + j].nok_kwh;
    if (!best || cost < best.totalCost) best = { startMs, totalCost: cost, durationHr: dur };
  }
  return best;
}

// Neste forekomst av HH:MM i Europe/Oslo, returnert som UTC-Date
function nextReadyByOslo(timeStr) {
  const [h, m] = String(timeStr).split(':').map(Number);
  const now = new Date();
  // "Europe/Oslo" offset i ms (CET=+1, CEST=+2)
  const osloFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Oslo', timeZoneName: 'shortOffset' });
  const offsetStr = osloFmt.formatToParts(now).find(p => p.type === 'timeZoneName')?.value ?? 'GMT+1';
  const offsetH = parseInt(offsetStr.replace('GMT', '').replace(/[+−]/, m => m === '−' ? '-' : '+'), 10) || 1;
  const utcH = (h - offsetH + 24) % 24;
  const target = new Date(now);
  target.setUTCHours(utcH, m, 0, 0);
  if (target <= now) target.setUTCDate(target.getUTCDate() + 1);
  return target;
}

async function computeAndApplyChargingPlan() {
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const dbVid = v.rows[0].vid;

  const r = await db.query('SELECT * FROM charging_rules WHERE vid=$1', [dbVid]);
  if (!r.rows.length || !r.rows[0].enabled) return { ok: true, reason: 'rules_disabled_or_missing' };
  const rule = r.rows[0];

  // 1) Sett charge_limit til target_soc
  const limitRes = await callTeslaCommand('set_charge_limit', { percent: rule.target_soc });

  // 2) Hent spotpriser for sone
  const pricesQ = await db.query(`
    SELECT hour_starts_at, price_nok_kwh FROM spot_prices
    WHERE zone=$1 AND hour_starts_at >= date_trunc('hour', NOW())
      AND hour_starts_at < NOW() + INTERVAL '36 hours'
    ORDER BY hour_starts_at
  `, [rule.price_zone]);
  const prices = pricesQ.rows.map(row => ({
    hour: row.hour_starts_at,
    nok_kwh: parseFloat(row.price_nok_kwh),
  }));
  if (prices.length < 3) return { ok: false, reason: 'insufficient_spot_prices', limitRes };

  // 3) Estimer ladetid (current SoC → target_soc, 11 kW AC default)
  const PACK_KWH = parseFloat(process.env.PACK_KWH ?? '88');
  const CHARGE_KW = parseFloat(process.env.CHARGE_KW ?? '11');
  const currentSocRow = await db.query(`
    SELECT value_num FROM telemetry_raw WHERE vid=$1 AND signal='BatteryLevel'
    ORDER BY ts DESC LIMIT 1
  `, [dbVid]);
  const currentSoc = parseFloat(currentSocRow.rows[0]?.value_num ?? 50);
  const energyNeeded = Math.max(0, (rule.target_soc - currentSoc) / 100 * PACK_KWH);
  const durationHr = energyNeeded > 0 ? Math.ceil(energyNeeded / CHARGE_KW) : 0;

  if (durationHr === 0) {
    return { ok: true, reason: 'already_at_target', limitRes, current_soc: currentSoc };
  }

  // 4) Finn billigste vindu før ready_by
  const readyBy = nextReadyByOslo(rule.ready_by_local);
  const win = computeOptimalWindow(prices, durationHr, readyBy.getTime());
  if (!win) return { ok: false, reason: 'no_window_found', limitRes, durationHr, readyBy };

  // 5) Send set_scheduled_charging
  // Tesla forventer "time" = minutter fra midnatt (lokal tid på bilen)
  const startDate = new Date(win.startMs);
  const startOslo = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Oslo', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(startDate);
  const [sh, sm] = startOslo.split(':').map(Number);
  const minutesFromMidnight = sh * 60 + sm;

  const schedRes = await callTeslaCommand('set_scheduled_charging', {
    enable: true,
    time: minutesFromMidnight,
  });

  // 6) Lagre plan
  try {
    await db.query(`
      INSERT INTO charging_plans (vid, start_at, end_at, target_soc, est_kwh, est_cost_nok, status)
      VALUES ($1, $2, $3, $4, $5, $6, 'pending')
    `, [dbVid, startDate.toISOString(),
        new Date(win.startMs + durationHr * 3600 * 1000).toISOString(),
        rule.target_soc, energyNeeded, win.totalCost * energyNeeded / durationHr]);
  } catch {}

  return {
    ok: true,
    plan: {
      start_at: startDate.toISOString(),
      duration_hours: durationHr,
      target_soc: rule.target_soc,
      energy_kwh: parseFloat(energyNeeded.toFixed(2)),
      est_cost_nok: parseFloat((win.totalCost * energyNeeded / durationHr).toFixed(2)),
      ready_by: readyBy.toISOString(),
    },
    limitRes,
    schedRes,
  };
}

app.post('/ELBil/api/data/apply-charging-plan', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  return await computeAndApplyChargingPlan();
});

app.get('/ELBil/api/data/ops', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  return await cached('ops', 30_000, () => computeOps());
});

async function computeOps() {
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: true };
  const dbVid = v.rows[0].vid;

  // Spar-modus state (én bruker)
  const userRow = await db.query('SELECT save_mode FROM users LIMIT 1');
  const saveMode = !!userRow.rows[0]?.save_mode;

  // Telemetri-volum siste 24t og siste 30d
  const today = await db.query(`
    SELECT COUNT(*)::int AS samples,
           COUNT(DISTINCT (vid, ts))::int AS messages
    FROM telemetry_raw
    WHERE vid=$1 AND ts > date_trunc('day', NOW())
  `, [dbVid]);

  const month = await db.query(`
    SELECT COUNT(*)::int AS samples,
           COUNT(DISTINCT (vid, ts))::int AS messages
    FROM telemetry_raw
    WHERE vid=$1 AND ts > NOW() - INTERVAL '30 days'
  `, [dbVid]);

  // Daglig msg-count siste 30 dager (for bar-chart)
  const daily = await db.query(`
    SELECT date_trunc('day', ts)::date AS day, COUNT(DISTINCT (vid, ts))::int AS messages
    FROM telemetry_raw WHERE vid=$1 AND ts > NOW() - INTERVAL '30 days'
    GROUP BY day ORDER BY day
  `, [dbVid]);

  // Aktive signaler siste 24t
  const signals = await db.query(`
    SELECT signal, COUNT(*)::int AS samples, MAX(ts) AS last_seen
    FROM telemetry_raw
    WHERE vid=$1 AND ts > NOW() - INTERVAL '24 hours'
    GROUP BY signal ORDER BY samples DESC
  `, [dbVid]);

  // API-kall-statistikk fra api_call_log
  const apiCalls = await db.query(`
    SELECT
      COUNT(*) FILTER (WHERE endpoint LIKE '%/command/%') AS commands,
      COUNT(*) FILTER (WHERE endpoint LIKE '%/vehicles%' AND endpoint NOT LIKE '%/command/%') AS rest_calls,
      COUNT(*) FILTER (WHERE endpoint LIKE '%/wake_up%') AS wakeups,
      COUNT(*)::int AS total_calls,
      COALESCE(SUM(cost_eur), 0)::float AS total_cost_eur
    FROM api_call_log
    WHERE vid=$1 AND ts > NOW() - INTERVAL '30 days'
  `, [dbVid]);

  // Tesla Fleet Telemetry har gratis-tier ~5M datapunkter/mnd
  const FREE_TIER_DATAPOINTS = 5_000_000;
  const monthSamples = month.rows[0]?.samples ?? 0;
  const freeTierUsedPct = monthSamples / FREE_TIER_DATAPOINTS * 100;

  // Estimer kost: gratis-tier = €0; over: €0.0000023/datapunkt
  const overTier = Math.max(0, monthSamples - FREE_TIER_DATAPOINTS);
  const estimatedCostEur = overTier * 0.0000023;

  return {
    ok: true,
    telemetry_today: {
      messages: today.rows[0]?.messages ?? 0,
      samples: today.rows[0]?.samples ?? 0,
    },
    telemetry_30d: {
      messages: month.rows[0]?.messages ?? 0,
      samples: monthSamples,
      free_tier_used_pct: parseFloat(freeTierUsedPct.toFixed(2)),
    },
    daily_messages: daily.rows.map(r => ({
      day: r.day, messages: r.messages,
    })),
    active_signals: signals.rows.map(r => ({
      name: r.signal, samples_24h: r.samples, last_seen: r.last_seen,
    })),
    estimated_cost: {
      this_month_eur: parseFloat((estimatedCostEur + parseFloat(apiCalls.rows[0]?.total_cost_eur ?? 0)).toFixed(5)),
      free_tier_remaining_pct: parseFloat(Math.max(0, 100 - freeTierUsedPct).toFixed(2)),
    },
    api_calls_30d: {
      total: parseInt(apiCalls.rows[0]?.total_calls ?? 0, 10),
      commands: parseInt(apiCalls.rows[0]?.commands ?? 0, 10),
      rest_calls: parseInt(apiCalls.rows[0]?.rest_calls ?? 0, 10),
      wakeups: parseInt(apiCalls.rows[0]?.wakeups ?? 0, 10),
      total_cost_eur: parseFloat(apiCalls.rows[0]?.total_cost_eur ?? 0),
    },
    save_mode: saveMode,
  };
}

// Fotoboks-cache fra FotoboksVarsler-prosjektet (CloudFront-distribuert bundle).
// CDN-URL settes fra backendconfig.json under external.fotoboks_cdn.
const camerasCache = { data: null, fetchedAt: 0 };
async function refreshCameras() {
  const latest = await fetch(`${FOTOBOKS_CDN}/cameras/latest.json`).then(r => r.json());
  const r = await fetch(`${FOTOBOKS_CDN}${latest.url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  // Node fetch dekomprimerer ofte gzip automatisk; prøv klartekst først, så gzip fallback
  let data;
  try { data = JSON.parse(buf.toString('utf8')); }
  catch { data = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); }
  camerasCache.data = {
    version: data.version,
    generated_at: data.generated_at,
    camera_count: data.camera_count,
    cameras: data.cameras,
  };
  camerasCache.fetchedAt = Date.now();
  return camerasCache.data;
}

app.get('/ELBil/api/data/cameras', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const now = Date.now();
  if (!camerasCache.data || now - camerasCache.fetchedAt > 24 * 3600 * 1000) {
    try { await refreshCameras(); }
    catch (e) {
      if (!camerasCache.data) { reply.code(503); return { ok: false, reason: 'fetch_failed', error: e.message }; }
      // Bruk stale data ved feil
    }
  }
  return camerasCache.data;
});

// Bootstrap fotoboks-cache ved oppstart
setTimeout(() => refreshCameras().catch(e => app.log.warn({ err: e.message }, 'cameras init failed')), 12_000);
// Daglig refresh
setInterval(() => refreshCameras().catch(e => app.log.warn({ err: e.message }, 'cameras refresh failed')), 24 * 3600 * 1000);

app.get('/ELBil/api/data/trips/:id/route', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const id = req.params.id;
  const trip = await db.query('SELECT vid, started_at, ended_at, distance_km FROM trips WHERE id=$1', [id]);
  if (!trip.rows.length) { reply.code(404); return { ok: false, reason: 'trip_not_found' }; }
  const t = trip.rows[0];
  const samples = await db.query(`
    SELECT ts, value_json FROM telemetry_raw
    WHERE vid=$1 AND signal='Location' AND ts BETWEEN $2 AND $3
    ORDER BY ts
  `, [t.vid, t.started_at, t.ended_at]);
  return {
    ok: true,
    distance_km: parseFloat(t.distance_km ?? 0),
    points: samples.rows
      .map(r => r.value_json && typeof r.value_json === 'object'
        ? { ts: r.ts, lat: r.value_json.latitude, lon: r.value_json.longitude }
        : null)
      .filter(p => p && typeof p.lat === 'number' && typeof p.lon === 'number'),
  };
});

// ─── Device-management — list, generere enrollment-kode, revoke ───
app.get('/ELBil/api/data/devices', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const currentDeviceId = await getValidDeviceId(req);
  const r = await db.query(
    `SELECT device_id, name, user_agent, created_at, last_seen_at, revoked_at
     FROM enrolled_devices
     ORDER BY (revoked_at IS NULL) DESC, last_seen_at DESC`
  );
  return {
    ok: true,
    devices: r.rows.map(d => ({
      device_id: d.device_id,
      name: d.name,
      user_agent: d.user_agent,
      created_at: d.created_at,
      last_seen_at: d.last_seen_at,
      revoked_at: d.revoked_at,
      is_current: d.device_id === currentDeviceId,
    })),
  };
});

// Generering av enroll-code KREVER fersk PIN-verifisering (step-up-auth).
// Aktiv session er ikke nok — beskytter mot at en med fysisk tilgang til en
// allerede-innlogget enhet (lånt bil, etterlatt skjerm) kan legge til egen klient.
// Rate-limit: samme som /api/login (5/min) for å forhindre PIN-gjetting via dette endepunktet.
app.post('/ELBil/api/data/devices/enroll-code', {
  config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
}, async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const ip = req.ip;
  const lockedFor = getLockoutSeconds(ip);
  if (lockedFor) { reply.code(429); return { ok: false, lockedFor }; }

  const pin = req.body?.pin;
  const valid = await verifyPin(pin);
  recordAttempt(ip, valid);
  if (!valid) {
    // Feil PIN på step-up = nuller session umiddelbart.
    // En person med fysisk tilgang til innlogget enhet kan ikke prøve å gjette
    // PIN — første feil tvinger ny full innlogging.
    reply.clearCookie(SESSION_COOKIE, { path: COOKIE_SESSION_PATH });
    reply.code(401);
    return { ok: false, ogar: true };
  }

  // Generer 6-sifret kode, lagre kun hash + utløp
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const codeHash = createHash('sha256').update(code).digest('hex');
  const expiresAt = new Date(Date.now() + ENROLL_CODE_TTL_MS);
  await db.query(
    'INSERT INTO enrollment_codes (code_hash, expires_at) VALUES ($1, $2)',
    [codeHash, expiresAt]
  );
  // Klart opp gamle koder samtidig (hold tabellen liten)
  db.query(`DELETE FROM enrollment_codes WHERE expires_at < NOW() - INTERVAL '24 hours'`).catch(() => {});
  return { ok: true, code, expires_at: expiresAt.toISOString(), ttl_minutes: ENROLL_CODE_TTL_MS / 60000 };
});

app.post('/ELBil/api/data/devices/:id/revoke', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const id = String(req.params.id);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    reply.code(400); return { ok: false, reason: 'invalid_uuid' };
  }
  const r = await db.query(
    'UPDATE enrolled_devices SET revoked_at = NOW() WHERE device_id = $1::uuid AND revoked_at IS NULL RETURNING device_id',
    [id]
  );
  return { ok: true, revoked: r.rowCount > 0 };
});

app.post('/ELBil/api/data/save-mode', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const enabled = !!req.body?.enabled;
  // Lagre preferanse i users-tabellen (vi har én bruker)
  await db.query('UPDATE users SET save_mode = $1', [enabled]);
  // Send oppdatert telemetri-config til Tesla (halverte intervaller hvis save-mode på)
  const result = await applyTelemetryConfig(enabled);
  return { ok: true, save_mode: enabled, telemetry_update: result };
});

async function applyTelemetryConfig(saveMode) {
  const tokens = await loadTokens();
  if (!tokens?.access_token) return { ok: false, reason: 'no_tokens' };
  const v = await db.query('SELECT vin FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const vin = v.rows[0].vin;

  const ca = await readFile(TLS_CA_PATH, 'utf8');
  const exp = Math.floor(Date.now()/1000) + 330 * 86400;
  const m = saveMode ? 2 : 1; // halvert frekvens = doblet interval

  const fields = {
    "VehicleSpeed":              { "interval_seconds": 2*m, "minimum_delta": 2 },
    "Location":                  { "interval_seconds": 5*m, "minimum_delta": 25 },
    // Akselerometer-data direkte (gjeninnført 2026-05-11) — eliminerer
    // timing-artifacts ved hard-event-deteksjon og gir cornering-data.
    // MinDelta 0.5 m/s² (≈ 0.05 g) filtrerer ut støy under cruise.
    "LongitudinalAcceleration":  { "interval_seconds": 1*m, "minimum_delta": 0.5 },
    "LateralAcceleration":       { "interval_seconds": 1*m, "minimum_delta": 0.5 },
    // CruiseSetSpeed > 0 = TACC eller AP aktiv (Autosteer krever TACC på).
    // Brukes til å ekskludere maskin-induserte hard_accel-events fra safety-score.
    // Hard_brake-events er allerede dekket av BrakePedal-filteret (AP bruker
    // hydraulisk brems uten å bevege fysisk pedal → BrakePedal=false).
    "CruiseSetSpeed":            { "interval_seconds": 5*m, "minimum_delta": 1 },
    "PackVoltage":               { "interval_seconds": 1*m, "minimum_delta": 2 },
    "PackCurrent":               { "interval_seconds": 1*m, "minimum_delta": 10 },
    "BatteryLevel":              { "interval_seconds": 5*m },
    "RatedRange":                { "interval_seconds": 60 },
    "IdealBatteryRange":         { "interval_seconds": 60 },
    "ModuleTempMin":             { "interval_seconds": 30, "minimum_delta": 0.5 },
    "ModuleTempMax":             { "interval_seconds": 30, "minimum_delta": 0.5 },
    "OutsideTemp":               { "interval_seconds": 60, "minimum_delta": 0.5 },
    "ChargeState":               { "interval_seconds": 1 },
    "BrakePedal":                { "interval_seconds": 1*m },
    // Årsaks-attribusjon for phantom drain: vi vil vite hvilke prosesser som
    // var aktive under parkering. Alle event-driven, lavt volum.
    "SentryMode":                { "interval_seconds": 1 },
    "HvacACEnabled":             { "interval_seconds": 1 },
    "PreconditioningEnabled":    { "interval_seconds": 1 },
    // Pakke-kjøling: Tesla har ikke eget "battery-cooling"-signal, men hvis
    // viftene kjører mens bilen er parkert (uten lading), er det aktiv termisk
    // pakke-mgmt. Bekreftes ved at ModuleTempMax synker raskt samtidig.
    "HvacFanStatus":             { "interval_seconds": 1 },
    "HvacPower":                 { "interval_seconds": 1 },
    // Vedlikeholds-signaler — motor-drivelinje, HVAC-helse, brems, TPMS-sensor-batteri
    "DiStatorTempF":             { "interval_seconds": 30, "minimum_delta": 2 },
    "DiStatorTempR":             { "interval_seconds": 30, "minimum_delta": 2 },
    "HvacFanSpeed":              { "interval_seconds": 5, "minimum_delta": 1 },
    "InsideTemp":                { "interval_seconds": 60, "minimum_delta": 1 },
    "BrakePedalPos":             { "interval_seconds": 1, "minimum_delta": 5 },
    "TpmsLastSeenPressureTimeFl":{ "interval_seconds": 3600 },
    "TpmsLastSeenPressureTimeFr":{ "interval_seconds": 3600 },
    "TpmsLastSeenPressureTimeRl":{ "interval_seconds": 3600 },
    "TpmsLastSeenPressureTimeRr":{ "interval_seconds": 3600 },
    "ServiceMode":               { "interval_seconds": 60 },
    "Gear":                      { "interval_seconds": 1 },
    "GpsHeading":                { "interval_seconds": 5*m },
    // Cell-balance + isolation: høy MinDelta + lang intervall — fyrer kun ved reell drift, ~0-1 sample per kjøretur
    "BrickVoltageMin":           { "interval_seconds": 600, "minimum_delta": 0.05 },
    "BrickVoltageMax":           { "interval_seconds": 600, "minimum_delta": 0.05 },
    "NumBrickVoltageMin":        { "interval_seconds": 600 },
    "NumBrickVoltageMax":        { "interval_seconds": 600 },
    "IsolationResistance":       { "interval_seconds": 1800 },
    "BatteryHeaterOn":           { "interval_seconds": 30 },
    "Soc":                       { "interval_seconds": 5*m, "minimum_delta": 0.1 },
    "EnergyRemaining":           { "interval_seconds": 5*m, "minimum_delta": 0.2 },
    "Odometer":                  { "interval_seconds": 60 },
    "TpmsPressureFl":            { "interval_seconds": 300, "minimum_delta": 0.05 },
    "TpmsPressureFr":            { "interval_seconds": 300, "minimum_delta": 0.05 },
    "TpmsPressureRl":            { "interval_seconds": 300, "minimum_delta": 0.05 },
    "TpmsPressureRr":            { "interval_seconds": 300, "minimum_delta": 0.05 },
    "TpmsHardWarnings":          { "interval_seconds": 60 },
    "TpmsSoftWarnings":          { "interval_seconds": 60 },
    "DCChargingPower":           { "interval_seconds": 5, "minimum_delta": 0.5 },
    "ACChargingPower":           { "interval_seconds": 5, "minimum_delta": 0.5 },
    "ACChargingEnergyIn":        { "interval_seconds": 60, "minimum_delta": 0.1 },
    "DCChargingEnergyIn":        { "interval_seconds": 60, "minimum_delta": 0.1 },
    "ChargerVoltage":            { "interval_seconds": 30, "minimum_delta": 1 },
    "ChargingCableType":         { "interval_seconds": 60 },
    "ScheduledChargingPending":  { "interval_seconds": 60 },
    "ScheduledChargingStartTime":{ "interval_seconds": 60 },
  };
  const body = JSON.stringify({ vins: [vin], config: { hostname: TELEMETRY_HOSTNAME, port: TELEMETRY_PORT, ca, exp, fields } });
  const r = await teslaFetch(`${VEHICLE_COMMAND_PROXY_URL}/api/1/vehicles/fleet_telemetry_config`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' },
    body,
    dispatcher: proxyDispatcher,
  });
  let respBody = null;
  try { respBody = await r.text(); } catch {}
  return { ok: r.ok, status: r.status, save_mode: saveMode, body: respBody };
}

// Aktiv tur — gir frontend nåværende trip-akkumulator slik at en browser
// som åpnes 30 min inn i en tur kan hydrate state.trip og vise riktige tall.
app.get('/ELBil/api/data/active-trip', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const v = await db.query('SELECT vin FROM vehicles LIMIT 1');
  const vin = v.rows[0]?.vin;
  if (!vin) return { ok: true, active: false };
  const t = activeTrip.get(vin);
  if (!t) return { ok: true, active: false };
  return {
    ok: true,
    active: true,
    started_at: t.started_at,
    duration_min: (Date.now() - new Date(t.started_at).getTime()) / 60000,
    distance_km: t.distance_m / 1000,
    energy_used_kwh: t.energy_used_wh / 1000,
    energy_regen_kwh: t.energy_regen_wh / 1000,
    max_speed_kmh: t.max_speed,
    avg_speed_kmh: t.speed_samples > 0 ? t.speed_sum / t.speed_samples : 0,
    hard_accel: t.hard_accel,
    hard_brake: t.hard_brake,
    start_soc: t.start_soc,
    park_pending: !!t.park_since,
    park_pending_min: t.park_since ? (Date.now() - t.park_since) / 60000 : 0,
  };
});

// Rekonstruer turer fra telemetry_raw — for backfill av historie før trip-detektoren var aktiv,
// eller for å fange turer som ble misset fordi backend var nede.
// Idempotent via UNIQUE INDEX (vid, started_at).
async function backfillTripsFromTelemetry(daysBack = 30) {
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const dbVid = v.rows[0].vid;

  // Hent alle Gear-overganger
  const gear = await db.query(`
    SELECT ts, value_text FROM telemetry_raw
    WHERE vid=$1 AND signal='Gear' AND ts > NOW() - ($2 || ' days')::interval
    ORDER BY ts ASC
  `, [dbVid, String(daysBack)]);

  // Identifiser tur-perioder: P→D/R = start, D/R→P = end
  const trips = [];
  let tripStart = null;
  let prevGear = null;
  for (const row of gear.rows) {
    const g = (row.value_text || '').replace('ShiftState', '');
    const driving = g === 'D' || g === 'R';
    const wasDriving = prevGear === 'D' || prevGear === 'R';
    if (driving && !wasDriving && !tripStart) tripStart = row.ts;
    if (g === 'P' && wasDriving && tripStart) {
      trips.push({ start: tripStart, end: row.ts });
      tripStart = null;
    }
    prevGear = g;
  }

  let inserted = 0, skipped = 0;
  for (const trip of trips) {
    // Aggreger metrics innen tur-perioden
    const samples = await db.query(`
      SELECT ts, signal, value_num, value_text, value_json
      FROM telemetry_raw
      WHERE vid=$1 AND ts BETWEEN $2 AND $3
        AND signal IN ('VehicleSpeed','PackVoltage','PackCurrent','BatteryLevel','Location','BrakePedal')
      ORDER BY ts
    `, [dbVid, trip.start, trip.end]);

    let distance_m = 0, energy_used_wh = 0, energy_regen_wh = 0;
    let max_speed = 0, speed_sum = 0, speed_samples = 0;
    let hard_accel = 0, hard_brake = 0;
    let last_speed = null, last_v = null, last_i = null, last_ts = null;
    let last_speed_ts = null;
    let brake_press_start = null;
    const brake_intervals = [];
    let start_soc = null, end_soc = null;
    let start_lat = null, start_lon = null, end_lat = null, end_lon = null;

    for (const row of samples.rows) {
      const ts = new Date(row.ts).getTime();
      if (last_ts) {
        const dtSec = (ts - last_ts) / 1000;
        if (dtSec > 0 && dtSec < 60) {
          if (typeof last_speed === 'number') {
            distance_m += last_speed * (1000 / 3600) * dtSec;
          }
          if (typeof last_v === 'number' && typeof last_i === 'number') {
            // Bucket-mapping byttet: Tesla rapporterer positivt produkt under regen, negativt under drift
            const wh = last_v * last_i * (dtSec / 3600);
            if (wh > 0) energy_regen_wh += wh;
            else        energy_used_wh += -wh;
          }
        }
      }
      last_ts = ts;
      if (row.signal === 'BrakePedal') {
        const pressed = row.value_text === 'true';
        if (pressed && brake_press_start == null) brake_press_start = ts;
        else if (!pressed && brake_press_start != null) {
          brake_intervals.push([brake_press_start - BRAKE_OVERLAP_MS, ts + BRAKE_OVERLAP_MS]);
          brake_press_start = null;
        }
      }
      if (row.signal === 'VehicleSpeed' && typeof row.value_num === 'number') {
        const speed = parseFloat(row.value_num);
        if (typeof last_speed === 'number' && last_speed_ts != null) {
          const dtSec = (ts - last_speed_ts) / 1000;
          // Terskler: accel 0.40 g, brems 0.50 g. dt-vindu 0.5-10 s.
          // Hard_brake teller KUN hvis BrakePedal var trykket innenfor decel-vinduet.
          if (dtSec > 0.5 && dtSec < 10) {
            const accel = ((speed - last_speed) / 3.6) / dtSec;
            if (accel > HARD_ACCEL_MS2) hard_accel++;
            else if (accel < -HARD_BRAKE_MS2) {
              const midTs = (last_speed_ts + ts) / 2;
              const brakeActive = brake_press_start != null ||
                                  brake_intervals.some(([a, b]) => midTs >= a && midTs <= b);
              if (brakeActive) hard_brake++;
            }
          }
        }
        last_speed = speed;
        last_speed_ts = ts;
        if (speed > max_speed) max_speed = speed;
        if (speed > 0.5) { speed_sum += speed; speed_samples++; }
      }
      if (row.signal === 'PackVoltage' && typeof row.value_num === 'number') last_v = parseFloat(row.value_num);
      if (row.signal === 'PackCurrent' && typeof row.value_num === 'number') last_i = parseFloat(row.value_num);
      if (row.signal === 'BatteryLevel' && typeof row.value_num === 'number') {
        const soc = parseFloat(row.value_num);
        if (start_soc == null) start_soc = soc;
        end_soc = soc;
      }
      if (row.signal === 'Location' && row.value_json && typeof row.value_json === 'object') {
        const lat = row.value_json.latitude, lon = row.value_json.longitude;
        if (typeof lat === 'number' && typeof lon === 'number') {
          if (start_lat == null) { start_lat = lat; start_lon = lon; }
          end_lat = lat; end_lon = lon;
        }
      }
    }

    const distance_km = distance_m / 1000;
    const duration_min = (new Date(trip.end) - new Date(trip.start)) / 60000;
    if (distance_km < 0.05 || duration_min < 0.5) { skipped++; continue; } // skip mikro-bevegelser

    const avg_speed = speed_samples > 0 ? speed_sum / speed_samples : 0;
    const used_kwh = energy_used_wh / 1000;
    const regen_kwh = energy_regen_wh / 1000;
    const net_kwh = used_kwh - regen_kwh;
    const wh_per_km = distance_km > 0.1 ? (net_kwh * 1000) / distance_km : null;
    const BASELINE_WH_PER_KM = 205;
    const score_eco = wh_per_km != null
      ? Math.max(0, Math.min(100, Math.round(100 - (Math.max(0, wh_per_km / BASELINE_WH_PER_KM - 1)) * 100)))
      : null;
    const score_safety = Math.max(0, Math.min(100, 100 - 5 * hard_accel - 5 * hard_brake));
    const regen_ratio_pct = used_kwh > 0 ? Math.min(100, regen_kwh / used_kwh * 100) : null;
    const score_total = score_eco != null ? Math.round((score_eco + score_safety) / 2) : score_safety;

    try {
      const r = await db.query(`
        INSERT INTO trips (
          vid, started_at, ended_at, start_lat, start_lon, end_lat, end_lon,
          distance_km, duration_min, avg_speed_kmh, max_speed_kmh,
          energy_used_kwh, energy_regen_kwh, net_kwh, wh_per_km,
          start_soc, end_soc, score_total, score_eco, score_safety,
          hard_accel, hard_brake, regen_ratio_pct
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
        ON CONFLICT (vid, started_at) DO NOTHING
        RETURNING id
      `, [
        dbVid, trip.start, trip.end, start_lat, start_lon, end_lat, end_lon,
        distance_km, duration_min, avg_speed, max_speed,
        used_kwh, regen_kwh, net_kwh, wh_per_km,
        start_soc, end_soc, score_total, score_eco, score_safety,
        hard_accel, hard_brake, regen_ratio_pct,
      ]);
      if (r.rows.length) inserted++; else skipped++;
    } catch (e) {
      console.warn('backfill trip insert failed:', e.message);
    }
  }

  return { ok: true, candidates: trips.length, inserted, skipped, days_back: daysBack };
}

app.post('/ELBil/api/data/backfill-trips', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const days = Math.min(90, Math.max(1, parseInt(req.body?.days_back ?? '30', 10)));
  const r = await backfillTripsFromTelemetry(days);
  return r;
});

// Soft-delete tur fra historikk-visning. Beholder rad i DB + statistikk-aggregat.
app.post('/ELBil/api/data/trips/:id/hide', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) { reply.code(400); return { ok: false, reason: 'invalid_id' }; }
  const r = await db.query(
    'UPDATE trips SET hidden_at = NOW() WHERE id = $1::uuid AND hidden_at IS NULL RETURNING id',
    [id]
  );
  return { ok: true, hidden: r.rowCount > 0 };
});

app.get('/ELBil/api/data/trips', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: true, trips: [], summary: null };
  const dbVid = v.rows[0].vid;

  // Liste-data: filtrer ut soft-deleted turer (skjult fra historikk-visning)
  const trips = await db.query(`
    SELECT id, started_at, ended_at, distance_km, duration_min,
           avg_speed_kmh, max_speed_kmh, energy_used_kwh, energy_regen_kwh,
           net_kwh, wh_per_km, start_soc, end_soc, start_lat, start_lon, end_lat, end_lon,
           score_total, score_eco, score_safety, hard_accel, hard_brake, regen_ratio_pct
    FROM trips WHERE vid=$1 AND hidden_at IS NULL
    ORDER BY started_at DESC LIMIT 50
  `, [dbVid]);

  // Summary: TAS MED ALLE turer (også skjulte) — statistikk skal aldri tape data
  const summary = await db.query(`
    SELECT COUNT(*)::int AS total_trips,
           COALESCE(SUM(distance_km), 0)::float AS total_km,
           COALESCE(SUM(net_kwh), 0)::float AS total_kwh,
           COALESCE(AVG(wh_per_km) FILTER (WHERE wh_per_km IS NOT NULL), 0)::float AS avg_wh_per_km
    FROM trips WHERE vid=$1
  `, [dbVid]);

  return {
    ok: true,
    summary: summary.rows[0],
    trips: trips.rows.map(r => ({
      id: r.id,
      started_at: r.started_at,
      ended_at: r.ended_at,
      distance_km: parseFloat(r.distance_km ?? 0),
      duration_min: parseFloat(r.duration_min ?? 0),
      avg_speed: parseFloat(r.avg_speed_kmh ?? 0),
      max_speed: parseFloat(r.max_speed_kmh ?? 0),
      energy_used: parseFloat(r.energy_used_kwh ?? 0),
      energy_regen: parseFloat(r.energy_regen_kwh ?? 0),
      net_kwh: parseFloat(r.net_kwh ?? 0),
      wh_per_km: r.wh_per_km != null ? parseFloat(r.wh_per_km) : null,
      start_soc: r.start_soc != null ? parseFloat(r.start_soc) : null,
      end_soc: r.end_soc != null ? parseFloat(r.end_soc) : null,
      score_total: r.score_total,
      score_eco: r.score_eco,
      score_safety: r.score_safety,
      hard_accel: r.hard_accel ?? 0,
      hard_brake: r.hard_brake ?? 0,
      regen_ratio_pct: r.regen_ratio_pct != null ? parseFloat(r.regen_ratio_pct) : null,
    })),
  };
});

app.get('/ELBil/api/data/spotprices', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const zone = String(req.query?.zone ?? 'NO1');
  if (!/^NO[1-5]$/.test(zone)) { reply.code(400); return { ok: false }; }
  const r = await db.query(`
    SELECT hour_starts_at, price_nok_kwh
    FROM spot_prices
    WHERE zone=$1 AND hour_starts_at >= NOW() - INTERVAL '24 hours' AND hour_starts_at < NOW() + INTERVAL '36 hours'
    ORDER BY hour_starts_at
  `, [zone]);
  return {
    ok: true,
    zone,
    prices: r.rows.map(row => ({
      hour: row.hour_starts_at,
      nok_kwh: parseFloat(row.price_nok_kwh),
    })),
  };
});

app.get('/ELBil/api/data/charging', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  return await cached('charging', 60_000, () => computeCharging());
});

async function computeCharging() {
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: true };
  const dbVid = v.rows[0].vid;

  const last7d = await db.query(`
    SELECT COUNT(*)::int AS sessions,
           COALESCE(SUM(energy_added_kwh), 0) AS total_kwh,
           COALESCE(SUM(cost_nok), 0) AS total_cost
    FROM charge_sessions
    WHERE vid=$1 AND started_at > NOW() - INTERVAL '7 days'
  `, [dbVid]);

  const eff = await db.query(`
    SELECT charger_type,
           AVG(efficiency_pct) AS avg_eff,
           COUNT(*)::int AS n
    FROM charge_sessions
    WHERE vid=$1 AND efficiency_pct IS NOT NULL
    GROUP BY charger_type
  `, [dbVid]);
  const effMap = Object.fromEntries(eff.rows.map(r => [r.charger_type, parseFloat(r.avg_eff)]));

  const cost30d = await db.query(`
    SELECT
      CASE WHEN SUM(energy_added_kwh) > 0 THEN SUM(cost_nok) / SUM(energy_added_kwh) ELSE NULL END AS avg_kr_per_kwh,
      COUNT(*)::int AS sessions_with_cost
    FROM charge_sessions
    WHERE vid=$1 AND started_at > NOW() - INTERVAL '30 days'
      AND cost_nok IS NOT NULL AND cost_nok > 0
      AND energy_added_kwh IS NOT NULL AND energy_added_kwh > 0
  `, [dbVid]);

  // Hjemme-lading per kalendermåned: inneværende vs forrige måned (Oslo-tid).
  // Filter: AC-type med faktisk kostnad — utelukker DC-supercharger (gratis) og
  // ghost-sesjoner (cost_nok=NULL).
  const monthly = await db.query(`
    SELECT
      to_char(date_trunc('month', started_at AT TIME ZONE 'Europe/Oslo'), 'YYYY-MM') AS month,
      SUM(cost_nok)::float AS total_cost,
      SUM(energy_added_kwh)::float AS total_kwh,
      COUNT(*)::int AS sessions
    FROM charge_sessions
    WHERE vid=$1 AND charger_type='AC'
      AND cost_nok IS NOT NULL AND energy_added_kwh IS NOT NULL
      AND started_at >= date_trunc('month', NOW() - INTERVAL '1 month') AT TIME ZONE 'Europe/Oslo'
    GROUP BY month ORDER BY month
  `, [dbVid]);
  const monthsMap = Object.fromEntries(monthly.rows.map(r => [r.month, r]));
  const thisMonth = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' }).slice(0, 7);
  const lastMonthDate = new Date(); lastMonthDate.setMonth(lastMonthDate.getMonth() - 1);
  const lastMonth = lastMonthDate.toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' }).slice(0, 7);

  const recent = await db.query(`
    SELECT started_at, ended_at, location_name, charger_type,
           start_soc, end_soc, energy_added_kwh, avg_kw, peak_kw, cost_nok, source
    FROM charge_sessions
    WHERE vid=$1
    ORDER BY started_at DESC LIMIT 10
  `, [dbVid]);

  return {
    ok: true,
    last_7_days: {
      sessions: last7d.rows[0].sessions,
      total_kwh: parseFloat(last7d.rows[0].total_kwh),
      total_cost_nok: parseFloat(last7d.rows[0].total_cost),
    },
    efficiency: {
      ac_pct: effMap.AC ? Math.round(effMap.AC) : 88, // bransje-typisk Tesla onboard-charger
      dc_pct: effMap.DC ? Math.round(effMap.DC) : 95, // bransje-typisk SC direkte-til-pakke
      source: (effMap.AC || effMap.DC) ? 'measured' : 'estimate',
    },
    avg_kr_per_kwh_30d: cost30d.rows[0]?.avg_kr_per_kwh != null ? parseFloat(cost30d.rows[0].avg_kr_per_kwh) : null,
    sessions_with_cost_30d: cost30d.rows[0]?.sessions_with_cost ?? 0,
    home_monthly: {
      this_month: {
        month: thisMonth,
        cost_nok: monthsMap[thisMonth] ? parseFloat(monthsMap[thisMonth].total_cost) : 0,
        kwh: monthsMap[thisMonth] ? parseFloat(monthsMap[thisMonth].total_kwh) : 0,
        sessions: monthsMap[thisMonth]?.sessions ?? 0,
      },
      last_month: {
        month: lastMonth,
        cost_nok: monthsMap[lastMonth] ? parseFloat(monthsMap[lastMonth].total_cost) : 0,
        kwh: monthsMap[lastMonth] ? parseFloat(monthsMap[lastMonth].total_kwh) : 0,
        sessions: monthsMap[lastMonth]?.sessions ?? 0,
      },
    },
    recent_sessions: recent.rows.map(r => ({
      started_at: r.started_at,
      ended_at: r.ended_at,
      location: r.location_name,
      type: r.charger_type ?? 'AC',
      start_soc: r.start_soc != null ? parseFloat(r.start_soc) : null,
      end_soc: r.end_soc != null ? parseFloat(r.end_soc) : null,
      kwh: r.energy_added_kwh != null ? parseFloat(r.energy_added_kwh) : null,
      avg_kw: r.avg_kw != null ? parseFloat(r.avg_kw) : null,
      cost_nok: r.cost_nok != null ? parseFloat(r.cost_nok) : null,
      source: r.source,
    })),
  };
}

async function syncTeslaChargeHistory(req) {
  const tokens = await loadTokens();
  if (!tokens?.access_token) return { ok: false, reason: 'no_tokens' };
  const v = await db.query('SELECT vid, vin FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const { vid: dbVid, vin } = v.rows[0];

  let pageNo = 1, imported = 0, fetched = 0;
  while (pageNo <= 100) {
    const url = `${AUDIENCE}/api/1/dx/charging/history?vin=${vin}&pageNo=${pageNo}&pageSize=50`;
    const r = await teslaFetch(url, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    if (!r.ok) {
      const body = await r.text();
      return { ok: false, status: r.status, body: body.slice(0, 300), imported };
    }
    const data = await r.json();
    const sessions = data.data ?? data.response?.data ?? [];
    if (!sessions.length) break;
    fetched += sessions.length;

    for (const s of sessions) {
      const energyKwh = (s.fees ?? [])
        .filter(f => f.feeType === 'CHARGING')
        .reduce((sum, f) => sum + (f.usageBase ?? 0) + (f.usageTier1 ?? 0) + (f.usageTier2 ?? 0) + (f.usageTier3 ?? 0) + (f.usageTier4 ?? 0), 0);
      const costNok = (s.fees ?? [])
        .reduce((sum, f) => sum + (f.totalBase ?? 0) + (f.totalTier1 ?? 0) + (f.totalTier2 ?? 0) + (f.totalTier3 ?? 0) + (f.totalTier4 ?? 0), 0);
      try {
        const result = await db.query(`
          INSERT INTO charge_sessions (
            vid, started_at, ended_at, location_name, charger_type, brand,
            energy_added_kwh, cost_nok, source, scheduled_by_us
          ) VALUES ($1, $2, $3, $4, 'DC', 'Tesla', $5, $6, 'tesla_history', FALSE)
          ON CONFLICT (vid, started_at) DO NOTHING
        `, [dbVid, s.chargeStartDateTime, s.chargeStopDateTime, s.siteLocationName ?? null,
            energyKwh > 0 ? energyKwh : null, costNok > 0 ? costNok : null]);
        if (result.rowCount > 0) imported++;
      } catch (e) {
        req?.log?.warn({ err: e.message, sessionId: s.sessionId }, 'history insert failed');
      }
    }
    if (sessions.length < 50) break;
    pageNo++;
  }
  return { ok: true, fetched, imported, pages: pageNo };
}

app.post('/ELBil/api/data/sync-charge-history', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  return await syncTeslaChargeHistory(req);
});

app.post('/ELBil/api/data/lv-battery', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) { reply.code(503); return { ok: false, reason: 'no_vehicle' }; }
  const dbVid = v.rows[0].vid;
  const lastReplaced = req.body?.last_replaced ?? null; // ISO date string eller null
  const notes = req.body?.notes ?? null;
  if (lastReplaced && !/^\d{4}-\d{2}-\d{2}$/.test(lastReplaced)) {
    reply.code(400); return { ok: false, reason: 'invalid_date_format' };
  }
  await db.query(
    'UPDATE vehicles SET lv_battery_last_replaced = $1, lv_battery_notes = $2 WHERE vid = $3',
    [lastReplaced, notes, dbVid]
  );
  // Invalider cache så neste GET /api/data/battery ser den nye datoen umiddelbart
  apiCache.delete('battery');
  return { ok: true, last_replaced: lastReplaced, notes };
});

app.get('/ELBil/api/data/charging-rules', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: true, rules: null };
  const r = await db.query('SELECT * FROM charging_rules WHERE vid=$1', [v.rows[0].vid]);
  return { ok: true, rules: r.rows[0] || null };
});

app.post('/ELBil/api/data/charging-rules', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) { reply.code(503); return { ok: false, reason: 'no_vehicle' }; }
  const dbVid = v.rows[0].vid;
  const b = req.body ?? {};

  const enabled = !!b.enabled;
  const maxPrice = parseFloat(b.max_price_nok);
  const targetSoc = parseInt(b.target_soc, 10);
  const minSoc = parseInt(b.min_soc ?? 30, 10);
  const readyBy = String(b.ready_by_local ?? '07:00');
  const weekdayOnly = !!b.weekday_only;
  const priceZone = String(b.price_zone ?? 'NO1');
  const norgespris = b.norgespris_enabled !== undefined ? !!b.norgespris_enabled : true;
  const norgesprisRate = b.norgespris_rate_nok_kwh != null ? parseFloat(b.norgespris_rate_nok_kwh) : 0.50;
  const gridDay   = b.grid_fee_day_nok_kwh   != null ? parseFloat(b.grid_fee_day_nok_kwh)   : 0.50;
  const gridNight = b.grid_fee_night_nok_kwh != null ? parseFloat(b.grid_fee_night_nok_kwh) : 0.40;

  if (isNaN(maxPrice) || maxPrice < 0 || maxPrice > 10) { reply.code(400); return { ok: false, reason: 'invalid_max_price' }; }
  if (isNaN(targetSoc) || targetSoc < 50 || targetSoc > 100) { reply.code(400); return { ok: false, reason: 'invalid_target_soc' }; }
  if (isNaN(minSoc) || minSoc < 10 || minSoc > 90) { reply.code(400); return { ok: false, reason: 'invalid_min_soc' }; }
  if (!/^[0-2]\d:[0-5]\d(:[0-5]\d)?$/.test(readyBy)) { reply.code(400); return { ok: false, reason: 'invalid_ready_by' }; }
  if (!/^NO[1-5]$/.test(priceZone)) { reply.code(400); return { ok: false, reason: 'invalid_price_zone' }; }
  if (isNaN(norgesprisRate) || norgesprisRate < 0 || norgesprisRate > 5) { reply.code(400); return { ok: false, reason: 'invalid_norgespris_rate' }; }
  if (isNaN(gridDay) || gridDay < 0 || gridDay > 5) { reply.code(400); return { ok: false, reason: 'invalid_grid_day' }; }
  if (isNaN(gridNight) || gridNight < 0 || gridNight > 5) { reply.code(400); return { ok: false, reason: 'invalid_grid_night' }; }

  await db.query(`
    INSERT INTO charging_rules (vid, enabled, max_price_nok, target_soc, min_soc, ready_by_local, weekday_only, price_zone, norgespris_enabled, norgespris_rate_nok_kwh, grid_fee_day_nok_kwh, grid_fee_night_nok_kwh, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
    ON CONFLICT (vid) DO UPDATE SET
      enabled = EXCLUDED.enabled,
      max_price_nok = EXCLUDED.max_price_nok,
      target_soc = EXCLUDED.target_soc,
      min_soc = EXCLUDED.min_soc,
      ready_by_local = EXCLUDED.ready_by_local,
      weekday_only = EXCLUDED.weekday_only,
      price_zone = EXCLUDED.price_zone,
      norgespris_enabled = EXCLUDED.norgespris_enabled,
      norgespris_rate_nok_kwh = EXCLUDED.norgespris_rate_nok_kwh,
      grid_fee_day_nok_kwh = EXCLUDED.grid_fee_day_nok_kwh,
      grid_fee_night_nok_kwh = EXCLUDED.grid_fee_night_nok_kwh,
      updated_at = NOW()
  `, [dbVid, enabled, maxPrice, targetSoc, minSoc, readyBy, weekdayOnly, priceZone, norgespris, norgesprisRate, gridDay, gridNight]);

  // Anvend planen umiddelbart hvis aktivert
  let plan = null;
  if (enabled) {
    try { plan = await computeAndApplyChargingPlan(); }
    catch (e) { req.log.warn({ err: e.message }, 'plan apply failed'); }
  }

  return { ok: true, plan };
});

app.get('/ELBil/api/data/alerts', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: true, alerts: [] };
  const r = await db.query(`
    SELECT id, ts, txtype, payload, acknowledged
    FROM vehicle_alerts
    WHERE vid=$1 AND ts > NOW() - INTERVAL '30 days'
    ORDER BY acknowledged ASC, ts DESC LIMIT 50
  `, [v.rows[0].vid]);
  return { ok: true, alerts: r.rows };
});

app.post('/ELBil/api/data/alerts/:id/ack', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const id = parseInt(req.params.id, 10);
  if (!id) { reply.code(400); return { ok: false }; }
  await db.query('UPDATE vehicle_alerts SET acknowledged=true, acknowledged_at=NOW() WHERE id=$1', [id]);
  return { ok: true };
});

app.get('/ELBil/api/data/battery', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  return await cached('battery', 60_000, () => computeBattery());
});

async function computeBattery() {
  // Original 100% range (km) — kalibrert mot brukerens observasjon da bilen var ny.
  const ORIGINAL_RANGE_KM = parseFloat(process.env.ORIGINAL_RANGE_KM ?? '455');
  // Range-signaler i DB er allerede konvertert til km ved ingest (handleTelemetry).

  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const dbVid = v.rows[0].vid;

  // Hent siste verdier for relevante signaler
  const latest = await db.query(`
    SELECT DISTINCT ON (signal) signal, value_num, ts
    FROM telemetry_raw
    WHERE vid=$1 AND signal IN (
      'IdealBatteryRange','RatedRange','BatteryLevel','BrickVoltageMin','BrickVoltageMax',
      'NumBrickVoltageMin','NumBrickVoltageMax','IsolationResistance','BatteryHeaterOn','PackVoltage',
      'Odometer'
    )
    ORDER BY signal, ts DESC
  `, [dbVid]);
  const m = Object.fromEntries(latest.rows.map(r => [r.signal, r.value_num]));

  // SoH: bruk IdealBatteryRange (= "Typical"-rekkevidden bilen viser) som projeksjons-grunnlag.
  // RatedRange er EPA-US (fast skalering, ikke koblet til pakke-helse) og brukes ikke.
  let sohPct = null, projectedFullRange = null;
  const rangeKm = m.IdealBatteryRange ?? null;
  if (rangeKm && m.BatteryLevel && m.BatteryLevel > 5) {
    projectedFullRange = rangeKm * 100 / m.BatteryLevel;
    sohPct = Math.min(100, projectedFullRange / ORIGINAL_RANGE_KM * 100);
  }

  // Cell-balance
  const cellDeltaV = (m.BrickVoltageMax != null && m.BrickVoltageMin != null)
    ? m.BrickVoltageMax - m.BrickVoltageMin : null;
  // Last på pakken da SISTE BrickVoltage-sample ble tatt — frontend bruker dette
  // til å annotere kortet hvis verdien er målt under last (IR-drop forklarer høyt delta).
  const brickLoadRow = await db.query(`
    WITH latest_brick AS (
      SELECT MAX(ts) AS ts FROM telemetry_raw
      WHERE vid=$1 AND signal IN ('BrickVoltageMin','BrickVoltageMax')
    )
    SELECT pc.value_num AS amps
    FROM telemetry_raw pc, latest_brick lb
    WHERE pc.vid=$1 AND pc.signal='PackCurrent'
      AND pc.ts BETWEEN lb.ts - INTERVAL '30 seconds' AND lb.ts + INTERVAL '30 seconds'
    ORDER BY ABS(EXTRACT(EPOCH FROM (pc.ts - lb.ts))) LIMIT 1
  `, [dbVid]);
  const cellLoadAmps = brickLoadRow.rows[0]?.amps != null
    ? Math.abs(parseFloat(brickLoadRow.rows[0].amps)) : null;

  // SoH-trend: daily projected_full_range siste 90d (IdealBatteryRange er allerede km i DB)
  const trendRows = await db.query(`
    WITH daily AS (
      SELECT date_trunc('day', ts) AS d,
             AVG(value_num) FILTER (WHERE signal='IdealBatteryRange') AS avg_range,
             AVG(value_num) FILTER (WHERE signal='BatteryLevel')      AS avg_soc
      FROM telemetry_raw
      WHERE vid=$1 AND signal IN ('IdealBatteryRange','BatteryLevel') AND ts > NOW() - INTERVAL '90 days'
      GROUP BY date_trunc('day', ts)
    )
    SELECT d::date AS day,
           CASE WHEN avg_soc > 5 THEN avg_range * 100.0 / avg_soc ELSE NULL END AS proj_range
    FROM daily ORDER BY d
  `, [dbVid]);
  let sohTrend = trendRows.rows
    .filter(r => r.proj_range)
    .map(r => ({ day: r.day, soh_pct: Math.min(100, r.proj_range / ORIGINAL_RANGE_KM * 100) }));
  let sohTrendSource = 'telemetry';

  // Fallback: hvis vi mangler telemetri-historikk, syntetiser 2-punkts trend
  // basert på første lade-sesjons-dato (kjøpsdato-proxy) → 100% baseline → i dag
  // Krev ≥ 7 dgr ekte data før vi forlater synthetic. Med færre punkter gir vanlig
  // dag-til-dag-støy (temp/SoC) misvisende "trender" — synthetic 100→i-dag er mer robust.
  if (sohTrend.length < 7 && sohPct != null) {
    const baselineRow = await db.query(`
      SELECT MIN(started_at)::date AS first_session
      FROM charge_sessions WHERE vid=$1
    `, [dbVid]);
    const firstSession = baselineRow.rows[0]?.first_session;
    if (firstSession) {
      sohTrend = [
        { day: firstSession, soh_pct: 100 },
        { day: new Date().toISOString().slice(0, 10), soh_pct: sohPct },
      ];
      sohTrendSource = 'synthetic_baseline';
    }
  }

  // 24h temp-heatmap (avg per time)
  const heatmapRows = await db.query(`
    SELECT EXTRACT(hour FROM ts AT TIME ZONE 'Europe/Oslo')::int AS hour,
           AVG(value_num)::float AS temp
    FROM telemetry_raw
    WHERE vid=$1 AND signal IN ('ModuleTempMin', 'ModuleTempMax')
      AND ts > NOW() - INTERVAL '24 hours'
    GROUP BY hour ORDER BY hour
  `, [dbVid]);

  // Phantom drain: SoC tapt mens bilen er PARKERT (Gear=P) OG IKKE lader.
  // Segment-basert: gå gjennom alle Gear/ChargeState/BatteryLevel-events i tidsrekkefølge,
  // identifiser kontinuerlige parkert-ikke-ladende segmenter, og summer drain i hvert.
  // Resultatet attribueres til datoen segmentet startet. Dette unngår dagsgrense-feil
  // (f.eks. en lade-sesjon som krysser midnatt, eller en lang parkering over flere dager).
  const drainSamples = await db.query(`
    SELECT ts, signal, value_num, value_text
    FROM telemetry_raw
    WHERE vid=$1 AND signal IN ('BatteryLevel','Gear','ChargeState','BatteryHeaterOn',
                                'SentryMode','HvacACEnabled','PreconditioningEnabled',
                                'HvacFanStatus','HvacPower','ModuleTempMax')
      AND ts > NOW() - INTERVAL '14 days'
    ORDER BY ts
  `, [dbVid]);
  const NON_CHARGING = new Set(['Standby', 'Disconnected', 'NoPower', 'Idle', 'Complete', 'Stopped', 'NoCharge']);
  const SENTRY_ACTIVE = new Set(['Armed', 'Aware', 'Panic', 'SentryModeStateArmed', 'SentryModeStateAware', 'SentryModeStatePanic']);
  // Per dag: { drain: totalt SoC-tap, causes: Set av aktive prosesser i segmenter den dagen }
  const drainByDay = new Map();
  {
    let currentGear = null, currentChargeState = null, currentSoc = null;
    let sentryState = null, hvacOn = false, precondOn = false, heaterOn = false;
    let fanOn = false, hvacPowerOn = false;
    let segStartTs = null, segStartSoc = null;
    let segCauses = null;            // Set som akkumulerer årsaker under aktivt segment
    let segStartTempMax = null;      // pakke-temp ved segment-start for kjøle-deteksjon
    let segMinTempSeenMax = null;    // laveste pakke-temp sett under segmentet
    const isParked = () => currentGear === 'P' && (currentChargeState == null || NON_CHARGING.has(currentChargeState));
    const markCauses = () => {
      if (!segCauses) return;
      if (SENTRY_ACTIVE.has(sentryState)) segCauses.add('sentry');
      if (hvacOn) segCauses.add('klima');
      if (precondOn) segCauses.add('forvarming');
      if (heaterOn) segCauses.add('batt-varmer');
      // Pakke-kjøling: HvacFan kjører mens bilen er parkert (ikke kabin-bruk
      // hvis HvacPower er av) → aktiv pakke-termisk. Eller HvacPower aktiv generelt.
      if (fanOn || hvacPowerOn) segCauses.add('pakke-kjøling');
    };
    const closeSegment = (endSoc, endTs) => {
      if (segStartTs != null && segStartSoc != null && endSoc != null) {
        const drain = segStartSoc - endSoc;
        const durH = (endTs - segStartTs) / 3600_000;
        if (durH >= 0.5 && drain > 0) {
          // Backup-deteksjon for pakke-kjøling: hvis ModuleTempMax falt > 2°C
          // i første halvtime av segmentet, er det aktiv kjøling (passiv drift
          // er ~1-2°C/time). Fanger tilfeller hvor HvacFan-signalet ennå ikke
          // har fyrt eller manglet for ROI.
          if (segStartTempMax != null && segMinTempSeenMax != null) {
            const tempDrop = segStartTempMax - segMinTempSeenMax;
            const earlyMin = Math.min(30, durH * 60);
            if (tempDrop > 2 && earlyMin >= 5) segCauses?.add('pakke-kjøling');
          }
          const dayKey = new Date(segStartTs).toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' });
          const entry = drainByDay.get(dayKey) ?? { drain: 0, causes: new Set() };
          entry.drain += drain;
          if (segCauses) for (const c of segCauses) entry.causes.add(c);
          drainByDay.set(dayKey, entry);
        }
      }
      segStartTs = null; segStartSoc = null; segCauses = null;
      segStartTempMax = null; segMinTempSeenMax = null;
    };
    for (const row of drainSamples.rows) {
      const ts = new Date(row.ts).getTime();
      const wasParked = isParked();
      const t = row.value_text;
      const n = row.value_num;
      if (row.signal === 'BatteryLevel') currentSoc = parseFloat(n);
      else if (row.signal === 'Gear') currentGear = (t || '').replace(/^ShiftState/, '');
      else if (row.signal === 'ChargeState') currentChargeState = t;
      else if (row.signal === 'BatteryHeaterOn') heaterOn = t === 'true' || n === 1;
      else if (row.signal === 'SentryMode') sentryState = t || (n != null ? String(n) : null);
      else if (row.signal === 'HvacACEnabled') hvacOn = t === 'true' || n === 1;
      else if (row.signal === 'PreconditioningEnabled') precondOn = t === 'true' || n === 1;
      else if (row.signal === 'HvacFanStatus') {
        // Fan kan rapporteres som tekst ("On"/"Off") eller numerisk speed > 0
        fanOn = t === 'On' || t === 'true' || (n != null && parseFloat(n) > 0);
      } else if (row.signal === 'HvacPower') {
        hvacPowerOn = t === 'true' || t === 'On' || n === 1;
      } else if (row.signal === 'ModuleTempMax') {
        const tempVal = parseFloat(n);
        if (segCauses) {
          if (segStartTempMax == null) segStartTempMax = tempVal;
          if (segMinTempSeenMax == null || tempVal < segMinTempSeenMax) segMinTempSeenMax = tempVal;
        }
      }
      // Hvis vi er i et aktivt segment, akkumuler årsaker når flagget kommer
      if (segCauses) markCauses();
      const nowParked = isParked();
      if (!wasParked && nowParked && currentSoc != null) {
        segStartTs = ts; segStartSoc = currentSoc;
        segCauses = new Set();
        markCauses();
      } else if (wasParked && !nowParked) {
        closeSegment(currentSoc, ts);
      }
    }
    if (segStartTs != null) closeSegment(currentSoc, Date.now());
  }
  const drainRows = {
    rows: Array.from(drainByDay.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, v]) => ({ day, spread_pct: v.drain, samples: 1, causes: Array.from(v.causes) })),
  };

  // Battery harness — IsolationResistance er den primære indikatoren på HV-kabelhelse.
  // 2017 X 100D har rapportert vedlikeholds-mønster: korrosjon/fukt-inntrenging i HV-cable kan få isolasjonen til å falle.
  // Healthy: > 1000 MΩ. Investigate: 100-500 MΩ. Service umiddelbart: < 100 MΩ.
  const harnessTrend = await db.query(`
    SELECT date_trunc('day', ts)::date AS day,
           AVG(value_num)::numeric(10,1) AS mohm,
           MIN(value_num)::numeric(10,1) AS mohm_min,
           COUNT(*)::int AS samples
    FROM telemetry_raw
    WHERE vid=$1 AND signal='IsolationResistance' AND ts > NOW() - INTERVAL '30 days'
    GROUP BY day ORDER BY day
  `, [dbVid]);
  const trendPoints = harnessTrend.rows.map(r => ({
    day: r.day,
    mohm: parseFloat(r.mohm),
    mohm_min: parseFloat(r.mohm_min),
  }));
  const currentMohm = m.IsolationResistance ?? null;
  let harnessStatus = 'unknown', harnessLabel = 'Mangler data';
  if (currentMohm != null) {
    if (currentMohm > 1000) { harnessStatus = 'excellent'; harnessLabel = 'Utmerket'; }
    else if (currentMohm > 500) { harnessStatus = 'good'; harnessLabel = 'Sunt'; }
    else if (currentMohm > 100) { harnessStatus = 'warning'; harnessLabel = 'Følg med'; }
    else { harnessStatus = 'critical'; harnessLabel = 'Service nå'; }
  }
  // Beregn lineær slope (MΩ/dag) fra trend for å fange gradvis degradering
  let trendSlopeMohmPerDay = null;
  if (trendPoints.length >= 3) {
    const n = trendPoints.length;
    const x = trendPoints.map((_, i) => i);
    const y = trendPoints.map(p => p.mohm);
    const xMean = x.reduce((a,b)=>a+b,0) / n;
    const yMean = y.reduce((a,b)=>a+b,0) / n;
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) { num += (x[i]-xMean)*(y[i]-yMean); den += (x[i]-xMean)**2; }
    trendSlopeMohmPerDay = den > 0 ? num / den : 0;
  }
  // Anomali: dagens lavest verdi er > 30% under 30-dagers snitt = sannsynlig drop
  const trendAvg = trendPoints.length ? trendPoints.reduce((s,p)=>s+p.mohm,0) / trendPoints.length : null;
  const recentAnomaly = currentMohm != null && trendAvg != null && currentMohm < trendAvg * 0.7;

  // ─── Diskriminerings-diagnostikk: harness vs. cellesvikt ───
  // Begrenset av Fleet API: kun pakke-min/max for brick-V og modul-temp (ikke per-modul).
  // Vi beregner 4 proxy-indikatorer + BMS-alert-mapping for å gi mistanke-score.
  //
  // KRITISK: BrickVoltageMin/Max filtreres til samples tatt ved HVILE (|PackCurrent| < 10A).
  // Under last spreier celle-V seg pga. ulik intern motstand (IR-drop), ikke pga. faktisk
  // imbalanse. Uten dette filteret blir kjøretunge dager flagget som cellesvikt feilaktig.
  // ModuleTemp og BatteryLevel trenger ikke load-filter.
  const diag = await db.query(`
    WITH brick_with_load AS (
      SELECT b.ts, b.signal, b.value_num, pc.amps
      FROM telemetry_raw b
      LEFT JOIN LATERAL (
        SELECT value_num AS amps FROM telemetry_raw
        WHERE vid=$1 AND signal='PackCurrent'
          AND ts BETWEEN b.ts - INTERVAL '30 seconds' AND b.ts + INTERVAL '30 seconds'
        ORDER BY ABS(EXTRACT(EPOCH FROM (ts - b.ts))) LIMIT 1
      ) pc ON true
      WHERE b.vid=$1
        AND b.signal IN ('BrickVoltageMin','BrickVoltageMax')
        AND b.ts > NOW() - INTERVAL '30 days'
    ),
    brick_at_rest AS (
      SELECT date_trunc('day', ts)::date AS day,
        AVG(value_num) FILTER (WHERE signal='BrickVoltageMax') AS vmax,
        AVG(value_num) FILTER (WHERE signal='BrickVoltageMin') AS vmin
      FROM brick_with_load
      WHERE amps IS NULL OR ABS(amps) < 10
      GROUP BY day
    ),
    diag_other AS (
      SELECT date_trunc('day', ts)::date AS day,
        AVG(value_num) FILTER (WHERE signal='ModuleTempMax') -
        AVG(value_num) FILTER (WHERE signal='ModuleTempMin') AS temp_spread,
        AVG(value_num) FILTER (WHERE signal='BatteryLevel')   AS soc
      FROM telemetry_raw
      WHERE vid=$1 AND signal IN ('ModuleTempMin','ModuleTempMax','BatteryLevel')
        AND ts > NOW() - INTERVAL '30 days'
      GROUP BY day HAVING COUNT(*) > 5
    )
    SELECT d.day, (b.vmax - b.vmin) AS delta_v, d.temp_spread, d.soc
    FROM diag_other d
    LEFT JOIN brick_at_rest b ON b.day = d.day
    ORDER BY d.day
  `, [dbVid]);
  const dayPts = diag.rows
    .filter(r => r.delta_v != null && r.delta_v > 0)
    .map(r => ({
      day: r.day,
      delta_v_mv: parseFloat(r.delta_v) * 1000, // V → mV
      temp_spread: parseFloat(r.temp_spread || 0),
      soc: parseFloat(r.soc || 0),
    }));

  const stddev = (arr) => {
    if (arr.length < 2) return 0;
    const m = arr.reduce((a,b)=>a+b,0) / arr.length;
    return Math.sqrt(arr.reduce((s,x)=>s+(x-m)**2,0) / arr.length);
  };
  const slope = (ys) => {
    if (ys.length < 3) return null;
    const n = ys.length, xs = ys.map((_,i)=>i);
    const xm = xs.reduce((a,b)=>a+b,0)/n, ym = ys.reduce((a,b)=>a+b,0)/n;
    let num=0, den=0;
    for (let i=0;i<n;i++) { num += (xs[i]-xm)*(ys[i]-ym); den += (xs[i]-xm)**2; }
    return den > 0 ? num / den : 0;
  };
  const pearson = (a, b) => {
    if (a.length < 3 || a.length !== b.length) return null;
    const n = a.length;
    const am = a.reduce((s,x)=>s+x,0)/n, bm = b.reduce((s,x)=>s+x,0)/n;
    let num=0, dA=0, dB=0;
    for (let i=0;i<n;i++) { num += (a[i]-am)*(b[i]-bm); dA += (a[i]-am)**2; dB += (b[i]-bm)**2; }
    return (dA > 0 && dB > 0) ? num / Math.sqrt(dA * dB) : null;
  };

  // FI — Fluctuation Index: std.dev av daglig delta_v (mV)
  const dvs = dayPts.map(p => p.delta_v_mv);
  const fi = dvs.length >= 2 ? stddev(dvs) : null;
  // MD — Monotonic Drift: lineær slope (mV/dag)
  const md = slope(dvs);
  // TCS — Temperature Correlation Score: Pearson(delta_v, temp_spread)
  const tcs = pearson(dvs, dayPts.map(p => p.temp_spread));
  // VNI — Voltage Noise Index innen 5%-SoC-bånd
  const socBands = {};
  for (const p of dayPts) {
    if (p.soc <= 0) continue;
    const band = Math.floor(p.soc / 5) * 5;
    if (!socBands[band]) socBands[band] = [];
    socBands[band].push(p.delta_v_mv);
  }
  const bandStds = Object.values(socBands).filter(a => a.length >= 2).map(stddev);
  const vni = bandStds.length ? bandStds.reduce((a,b)=>a+b,0) / bandStds.length : null;

  // BMS-varsler: filtrer kjente koder relatert til harness/cell
  const bmsAlerts = await db.query(`
    SELECT payload->>'name' AS code,
           MAX(ts)::timestamp(0) AS last_seen,
           COUNT(*)::int AS n
    FROM vehicle_alerts
    WHERE vid=$1 AND ts > NOW() - INTERVAL '30 days'
      AND payload->>'name' ~ '^BMS_(w|u|a)\\d+'
    GROUP BY code ORDER BY MAX(ts) DESC LIMIT 10
  `, [dbVid]);
  // Klassifiser koder: w129/w177/u029 = harness, u018/a058 = cell
  const HARNESS_CODES = new Set(['BMS_w129','BMS_w177','BMS_u029']);
  const CELL_CODES = new Set(['BMS_u018','BMS_a058']);
  const harnessAlerts = bmsAlerts.rows.filter(a => HARNESS_CODES.has(a.code));
  const cellAlerts    = bmsAlerts.rows.filter(a => CELL_CODES.has(a.code));

  // Suspicion-score 0-100
  let harnessScore = 0, cellScore = 0;
  const reasons = { harness: [], cell: [] };
  if (fi != null) {
    if (fi > 5)      { harnessScore += 25; reasons.harness.push(`Høy fluktuasjon (FI=${fi.toFixed(1)} mV)`); }
    else if (fi > 2) { harnessScore += 12; reasons.harness.push(`Moderat fluktuasjon (FI=${fi.toFixed(1)} mV)`); }
  }
  if (tcs != null) {
    if (tcs > 0.65) { harnessScore += 30; reasons.harness.push(`Sterk temp-korrelasjon (TCS=${tcs.toFixed(2)})`); }
    else if (tcs > 0.4) { harnessScore += 15; reasons.harness.push(`Moderat temp-korrelasjon (TCS=${tcs.toFixed(2)})`); }
    else if (tcs < 0.3) { reasons.cell.push(`Lav temp-korrelasjon (TCS=${tcs.toFixed(2)})`); }
  }
  if (vni != null && vni > 3) { harnessScore += 15; reasons.harness.push(`SoC-bånd-støy (VNI=${vni.toFixed(1)} mV)`); }
  if (md != null) {
    if (md > 0.5) {
      cellScore += 40; reasons.cell.push(`Monotont fall (${md.toFixed(2)} mV/dag)`);
      if (fi != null && fi < 2) { cellScore += 15; reasons.cell.push('Fall uten støy'); }
    } else if (md > 0.2) {
      cellScore += 20; reasons.cell.push(`Svakt fall (${md.toFixed(2)} mV/dag)`);
    }
  }
  // BMS-varsler påvirker score direkte
  if (harnessAlerts.length) { harnessScore += 30; reasons.harness.push(`BMS-varsel: ${harnessAlerts.map(a=>a.code).join(', ')}`); }
  if (cellAlerts.length)    { cellScore += 40;   reasons.cell.push(`BMS-varsel: ${cellAlerts.map(a=>a.code).join(', ')}`); }
  // Lavt isolasjons-nivå støtter harness-mistanke
  if (currentMohm != null && currentMohm < 500) {
    harnessScore += currentMohm < 100 ? 30 : 15;
    reasons.harness.push(`Lav HV-isolasjon (${Math.round(currentMohm)} MΩ)`);
  }
  harnessScore = Math.min(100, harnessScore);
  cellScore = Math.min(100, cellScore);

  // ─── 12V-batteri-helse ───
  // Tesla X 100D 2017 har AGM-blybatteri, typisk levetid 24-36 mnd.
  // Vi har ikke direkte 12V-spenning fra Fleet API, så bruker proxy-signaler:
  // alder (brukerinput) + Tesla service-alerts + wake-rate-trend.
  const vRow = await db.query('SELECT lv_battery_last_replaced, lv_battery_notes FROM vehicles WHERE vid=$1', [dbVid]);
  const lastReplaced = vRow.rows[0]?.lv_battery_last_replaced ?? null;
  const ageMonths = lastReplaced
    ? (Date.now() - new Date(lastReplaced).getTime()) / (30 * 24 * 3600 * 1000)
    : null;

  // 12V-relaterte service-alerts siste 30 dgr
  const lvAlerts = await db.query(`
    SELECT payload->>'name' AS code, MAX(ts)::timestamp(0) AS last_seen, COUNT(*)::int AS n
    FROM vehicle_alerts
    WHERE vid=$1 AND ts > NOW() - INTERVAL '30 days'
      AND payload->>'name' IN ('BMS_a058','BMS_w026','BMS_w042','VCFRONT_a402','VCFRONT_w404','VCFRONT_a191')
    GROUP BY code ORDER BY MAX(ts) DESC
  `, [dbVid]);

  // Wake-event-rate fra api_call_log siste 7 dgr
  const wakeRows = await db.query(`
    SELECT COUNT(*)::int AS wakes
    FROM api_call_log
    WHERE vid=$1 AND endpoint LIKE '%wake_up%' AND ts > NOW() - INTERVAL '7 days'
  `, [dbVid]);
  const wakeRate7d = (wakeRows.rows[0]?.wakes ?? 0) / 7;

  // Score-beregning: 100 = ny, 0 = bør byttes
  let lvHealthScore = 100;
  const lvWarnings = [];
  if (ageMonths != null) {
    if (ageMonths > 36)      { lvHealthScore -= 60; lvWarnings.push(`${Math.round(ageMonths)} mnd siden bytte (over forventet 36)`); }
    else if (ageMonths > 24) { lvHealthScore -= 25; lvWarnings.push(`${Math.round(ageMonths)} mnd — nærmer seg forventet levetid`); }
    else if (ageMonths > 12) { lvHealthScore -= 5; }
  } else {
    lvWarnings.push('Bytt-dato ikke registrert — sett dato for presis vurdering');
  }
  if (lvAlerts.rows.length) {
    lvHealthScore -= 50;
    lvWarnings.push(`Aktive Tesla-varsler: ${lvAlerts.rows.map(a => a.code).join(', ')}`);
  }
  if (wakeRate7d > 5) {
    lvHealthScore -= 20;
    lvWarnings.push(`Høy wake-rate (${wakeRate7d.toFixed(1)}/dag siste uke)`);
  }
  lvHealthScore = Math.max(0, Math.min(100, lvHealthScore));
  let lvStatus = 'good', lvLabel = 'Sunt';
  if (lvHealthScore < 30)      { lvStatus = 'critical'; lvLabel = 'Bytt nå'; }
  else if (lvHealthScore < 60) { lvStatus = 'warning';  lvLabel = 'Følg med'; }
  else if (lvHealthScore < 85) { lvStatus = 'aging';    lvLabel = 'Aldring normal'; }

  // Charge cycles — bruker SoC-delta når tilgjengelig, ellers energi/pack-kapasitet
  const PACK_KWH = parseFloat(process.env.PACK_KWH ?? '100'); // 2017 X 100D nominell
  const cyclesRow = await db.query(`
    SELECT COALESCE(SUM(
      CASE
        WHEN end_soc IS NOT NULL AND start_soc IS NOT NULL THEN GREATEST(end_soc - start_soc, 0) / 100.0
        WHEN energy_added_kwh IS NOT NULL THEN energy_added_kwh / $2
        ELSE 0
      END
    ), 0) AS cycles,
    COUNT(*) AS sessions,
    COALESCE(SUM(energy_added_kwh), 0) AS total_kwh
    FROM charge_sessions WHERE vid=$1
  `, [dbVid, PACK_KWH]);

  return {
    ok: true,
    soh: {
      pct: sohPct ? Math.round(sohPct * 10) / 10 : null,
      projected_full_range_km: projectedFullRange ? Math.round(projectedFullRange) : null,
      original_range_km: ORIGINAL_RANGE_KM,
      trend: sohTrend,
      trend_source: sohTrendSource,
      odometer_km: m.Odometer ?? null,
    },
    cell_balance: {
      delta_v: cellDeltaV != null ? Math.round(cellDeltaV * 1000) / 1000 : null,
      vmax: m.BrickVoltageMax ?? null,
      vmin: m.BrickVoltageMin ?? null,
      weak_brick_idx:   m.NumBrickVoltageMin ?? null,
      strong_brick_idx: m.NumBrickVoltageMax ?? null,
      load_amps_at_sample: cellLoadAmps,
      isolation_mohm: m.IsolationResistance ?? null,
    },
    lv_battery: {
      last_replaced: lastReplaced,
      notes: vRow.rows[0]?.lv_battery_notes ?? null,
      age_months: ageMonths != null ? Math.round(ageMonths * 10) / 10 : null,
      expected_lifespan_months: 36,
      health_score: lvHealthScore,
      status: lvStatus,
      label: lvLabel,
      warnings: lvWarnings,
      active_alerts: lvAlerts.rows,
      wake_rate_per_day_7d: parseFloat(wakeRate7d.toFixed(2)),
    },
    harness: {
      current_mohm: currentMohm,
      status: harnessStatus,
      label: harnessLabel,
      trend: trendPoints,
      trend_avg_mohm: trendAvg ? Math.round(trendAvg) : null,
      slope_mohm_per_day: trendSlopeMohmPerDay,
      recent_anomaly: recentAnomaly,
      days_of_history: trendPoints.length,
      diagnostics: {
        days_observed: dayPts.length,
        // 14 dgr er statistisk minimum for MD-slope/Pearson-korrelasjon på daglige aggregater.
        // Under det er trend-signaler dominert av sampling-støy.
        sufficient_data: dayPts.length >= 14,
        harness_suspicion: harnessScore,
        cell_suspicion: cellScore,
        harness_reasons: reasons.harness,
        cell_reasons: reasons.cell,
        metrics: {
          fluctuation_mv: fi != null ? Math.round(fi * 10) / 10 : null,
          drift_mv_per_day: md != null ? Math.round(md * 100) / 100 : null,
          temp_correlation: tcs != null ? Math.round(tcs * 100) / 100 : null,
          soc_band_noise_mv: vni != null ? Math.round(vni * 10) / 10 : null,
        },
        bms_alerts_30d: {
          harness: harnessAlerts.map(a => ({ code: a.code, last_seen: a.last_seen, count: a.n })),
          cell:    cellAlerts.map(a => ({ code: a.code, last_seen: a.last_seen, count: a.n })),
          all:     bmsAlerts.rows.map(a => ({ code: a.code, last_seen: a.last_seen, count: a.n })),
        },
      },
    },
    charge_cycles: parseFloat(cyclesRow.rows[0]?.cycles ?? 0),
    charge_sessions_count: parseInt(cyclesRow.rows[0]?.sessions ?? 0, 10),
    total_charged_kwh: parseFloat(cyclesRow.rows[0]?.total_kwh ?? 0),
    phantom_drain: {
      daily: drainRows.rows.map(r => ({
        day: r.day,
        pct: parseFloat(r.spread_pct ?? 0),
        samples: parseInt(r.samples, 10),
        causes: Array.isArray(r.causes) ? r.causes : [],
      })),
    },
    temp_heatmap_24h: heatmapRows.rows.map(r => ({
      hour: r.hour,
      temp: parseFloat(r.temp ?? 0),
    })),
  };
}

app.get('/ELBil/api/data/status', async (req, reply) => {
  if (!requireSession(req, reply)) return;

  const tokens = await loadTokens();
  if (!tokens?.access_token) {
    reply.code(503);
    return { ok: false, reason: 'no_tokens' };
  }

  let r;
  try {
    r = await teslaFetch(`${AUDIENCE}/api/1/vehicles`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
  } catch (e) {
    reply.code(502);
    return { ok: false, reason: 'fetch_error', message: e.message };
  }

  if (!r.ok) {
    reply.code(r.status === 401 ? 401 : 502);
    return { ok: false, reason: r.status === 401 ? 'token_expired' : 'tesla_error', status: r.status };
  }

  const data = await r.json();
  const list = data.response ?? [];

  // Sørg for at users/vehicles rader finnes (lat-init hvis OAuth-callback ikke gjorde det)
  if (tokens.tesla_user_id) {
    try {
      const ur = await db.query(
        `INSERT INTO users (tesla_user_id) VALUES ($1)
         ON CONFLICT (tesla_user_id) DO UPDATE SET tesla_user_id = EXCLUDED.tesla_user_id
         RETURNING id`,
        [tokens.tesla_user_id]
      );
      const userId = ur.rows[0].id;
      for (const v of list) {
        await db.query(
          `INSERT INTO vehicles (vid, user_id, vin, display_name, last_seen_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (vid) DO UPDATE SET
             display_name = EXCLUDED.display_name,
             vin = EXCLUDED.vin,
             last_seen_at = NOW()`,
          [v.id_s, userId, v.vin ?? '', v.display_name ?? null]
        );
      }
    } catch (e) {
      req.log.warn({ err: e.message }, 'status: db upsert failed');
    }
  }

  return {
    ok: true,
    vehicles: list.map(v => ({
      vid: v.id_s,
      display_name: v.display_name,
      state: v.state,
      vin: v.vin,
    })),
  };
});

app.get('/ELBil/oauth-begin', async (req, reply) => {
  const state = randomBytes(32).toString('base64url');
  reply.setCookie('oauth_state', state, {
    path: COOKIE_OAUTH_PATH,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    signed: true,
    maxAge: 600,
  });
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state,
  });
  return reply.redirect(`${AUTHORIZE_URL}?${params}`);
});

app.get('/ELBil/oauth-callback', async (req, reply) => {
  const { code, state, error, error_description } = req.query ?? {};

  if (error) {
    reply.code(400);
    return reply.type('text/html').send(errorPage(`Tesla OAuth-feil: ${esc(error)} — ${esc(error_description ?? '')}`));
  }
  if (!code) {
    reply.code(400);
    return reply.type('text/html').send(errorPage('Mangler ?code= i URL-en.'));
  }

  const cookie = req.cookies?.oauth_state;
  const unsigned = cookie ? reply.unsignCookie(cookie) : { valid: false };
  if (!unsigned.valid || unsigned.value !== state) {
    reply.code(400);
    return reply.type('text/html').send(errorPage('Ugyldig OAuth state — mulig CSRF eller utløpt session. Start på nytt: <a href="/ELBil/oauth-begin">/ELBil/oauth-begin</a>'));
  }
  reply.clearCookie('oauth_state', { path: COOKIE_OAUTH_PATH });

  const tokenResp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      audience: AUDIENCE,
      redirect_uri: REDIRECT_URI,
    }),
  });

  if (!tokenResp.ok) {
    const body = await tokenResp.text();
    req.log.error({ status: tokenResp.status, body }, 'token exchange failed');
    reply.code(502);
    return reply.type('text/html').send(errorPage(`Token-bytting feilet (${tokenResp.status}).`));
  }

  const tokens = await tokenResp.json();

  // Decode id_token: Tesla returnerer kun `sub` (Tesla user-UUID), ikke email
  const idClaims = decodeJwt(tokens.id_token);
  const teslaUserId = idClaims?.sub;

  await mkdir(dirname(TOKEN_FILE), { recursive: true });
  await writeFile(TOKEN_FILE, JSON.stringify({ ...tokens, obtained_at: Date.now(), tesla_user_id: teslaUserId }, null, 2));
  await chmod(TOKEN_FILE, 0o600);

  // OAuth-success setter også PIN-session-cookie så bruker går rett inn på dashboardet
  reply.setCookie(SESSION_COOKIE, randomBytes(32).toString('base64url'), {
    path: COOKIE_SESSION_PATH,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    signed: true,
    maxAge: SESSION_MAX_AGE_S,
  });

  // Bootstrap users + vehicles i DB
  let userId = null;
  if (teslaUserId) {
    try {
      const r = await db.query(
        `INSERT INTO users (tesla_user_id) VALUES ($1)
         ON CONFLICT (tesla_user_id) DO UPDATE SET tesla_user_id = EXCLUDED.tesla_user_id
         RETURNING id`,
        [teslaUserId]
      );
      userId = r.rows[0].id;
    } catch (e) {
      req.log.error({ err: e.message }, 'users upsert failed');
    }
  }

  let vehicleSummary = '<li>Klarte ikke hente bil-listen.</li>';
  try {
    const vResp = await fetch(`${AUDIENCE}/api/1/vehicles`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (vResp.ok) {
      const data = await vResp.json();
      const list = data.response ?? [];

      if (userId && list.length) {
        for (const v of list) {
          try {
            await db.query(
              `INSERT INTO vehicles (vid, user_id, vin, display_name, last_seen_at)
               VALUES ($1, $2, $3, $4, NOW())
               ON CONFLICT (vid) DO UPDATE SET
                 display_name = EXCLUDED.display_name,
                 vin = EXCLUDED.vin,
                 last_seen_at = NOW()`,
              [v.id_s, userId, v.vin ?? '', v.display_name ?? null]
            );
          } catch (e) {
            req.log.error({ vid: v.id_s, err: e.message }, 'vehicles upsert failed');
          }
        }
      }

      vehicleSummary = list.length
        ? list.map(v => `<li><b>${esc(v.display_name ?? '(uten navn)')}</b><br>vid: ${esc(v.id_s)}<br>state: ${esc(v.state ?? 'unknown')}<br>vin: ${esc(v.vin ?? '—')}</li>`).join('')
        : '<li>Ingen biler funnet — sjekk at du logget inn med Tesla-kontoen som eier bilen.</li>';
    } else {
      const body = await vResp.text();
      vehicleSummary = `<li>Tesla /vehicles svarte ${vResp.status}: ${esc(body.slice(0, 300))}</li>`;
    }
  } catch (e) {
    vehicleSummary = `<li>Feil ved /vehicles-kall: ${esc(e.message)}</li>`;
  }

  return reply.type('text/html').send(`<!doctype html>
<meta charset="utf-8">
<title>OAuth — Tesla Dash</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;max-width:720px;margin:60px auto;padding:20px;line-height:1.5}
h1{color:#2a7}ul{list-style:none;padding:0}
li{padding:16px;background:#f5f5f5;border-radius:8px;margin-bottom:10px;font-family:ui-monospace,Menlo,monospace;font-size:14px}
.meta{color:#888;font-size:13px}
a{color:#2a7}
</style>
<h1>✓ OAuth lyktes</h1>
<p>Tokens lagret trygt i <code>${esc(TOKEN_FILE)}</code> (mode 600). Session-cookie satt — du er logget inn på dashboardet.</p>
<p class="meta">access_token utløper om ~${Math.floor((tokens.expires_in ?? 0) / 60)} min. refresh_token har ~3 mnd levetid.</p>
<h2>Bil(er) på din Tesla-konto</h2>
<ul>${vehicleSummary}</ul>
<p><a href="/ELBil/">→ Til dashboardet</a></p>
`);
});

function errorPage(msg) {
  return `<!doctype html><meta charset="utf-8"><title>Feil</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:720px;margin:60px auto;padding:20px}h1{color:#c33}</style>
<h1>✗ Feil</h1><p>${msg}</p>`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function decodeJwt(jwt) {
  if (!jwt || typeof jwt !== 'string') return null;
  try {
    const [, payload] = jwt.split('.');
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch { return null; }
}

// API: hent battery-trends for valgt periode (default 90 dgr, max 5 år)
// Funksjonene computeBatteryTrendsForDay / backfillBatteryTrends defineres etter listen
// (de er bare async-funksjoner, ikke route-registreringer — det er trygt).
app.get('/ELBil/api/data/battery-trends', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const days = Math.min(1825, Math.max(7, parseInt(req.query?.days ?? '90', 10)));
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const dbVid = v.rows[0].vid;
  const sinceDate = new Date();
  sinceDate.setUTCDate(sinceDate.getUTCDate() - days);
  const since = sinceDate.toISOString().slice(0, 10);

  const brickAgg = await db.query(`
    SELECT brick_idx, SUM(weakest_minutes)::int AS weak_min, SUM(strongest_minutes)::int AS strong_min
    FROM brick_idx_daily WHERE vid=$1 AND day >= $2
    GROUP BY brick_idx ORDER BY weak_min DESC NULLS LAST LIMIT 10
  `, [dbVid, since]);
  const rint = await db.query(`
    SELECT day::text, events, rint_avg_mohm::float AS rint_avg, rint_min_mohm::float AS rint_min,
           rint_max_mohm::float AS rint_max, pack_temp_avg::float AS temp
    FROM pack_rint_daily WHERE vid=$1 AND day >= $2 ORDER BY day
  `, [dbVid, since]);
  const thermal = await db.query(`
    SELECT day::text, heating_events, heating_c_per_min::float AS heat_rate,
           cooling_events, cooling_c_per_min::float AS cool_rate
    FROM thermal_response_daily WHERE vid=$1 AND day >= $2 ORDER BY day
  `, [dbVid, since]);

  // Siste at-rest celle-Δ (|PackCurrent| < 10A) — brukes til å tolke om
  // brick-idx-dominans er bekymringsverdig eller bare marginalt-svakest.
  const atRestDelta = await db.query(`
    WITH brick_with_load AS (
      SELECT b.ts, b.signal, b.value_num, pc.amps
      FROM telemetry_raw b
      LEFT JOIN LATERAL (
        SELECT value_num AS amps FROM telemetry_raw
        WHERE vid=$1 AND signal='PackCurrent'
          AND ts BETWEEN b.ts - INTERVAL '30 seconds' AND b.ts + INTERVAL '30 seconds'
        ORDER BY ABS(EXTRACT(EPOCH FROM (ts - b.ts))) LIMIT 1
      ) pc ON true
      WHERE b.vid=$1
        AND b.signal IN ('BrickVoltageMin','BrickVoltageMax')
        AND b.ts > NOW() - INTERVAL '7 days'
        AND (pc.amps IS NULL OR ABS(pc.amps) < 10)
    ),
    daily AS (
      SELECT date_trunc('day', ts)::date AS day,
        AVG(value_num) FILTER (WHERE signal='BrickVoltageMax') AS vmax,
        AVG(value_num) FILTER (WHERE signal='BrickVoltageMin') AS vmin
      FROM brick_with_load GROUP BY day
    )
    SELECT ((vmax - vmin) * 1000)::float AS delta_mv FROM daily
    WHERE vmax IS NOT NULL AND vmin IS NOT NULL
    ORDER BY day DESC LIMIT 1
  `, [dbVid]);

  return {
    ok: true, days, since,
    brick_idx_top: brickAgg.rows.map(r => ({
      brick_idx: r.brick_idx, weak_min: r.weak_min, strong_min: r.strong_min,
    })),
    pack_rint: rint.rows, thermal: thermal.rows,
    at_rest_delta_mv: atRestDelta.rows[0]?.delta_mv ?? null,
  };
});

// API: vedlikeholds-data — live tilstand + trender for motor/HVAC/brems/TPMS.
// Leser direkte fra telemetry_raw inntil daglig-aggregat har bygget seg opp.
app.get('/ELBil/api/data/maintenance', async (req, reply) => {
  if (!requireSession(req, reply)) return;
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const dbVid = v.rows[0].vid;
  const days = Math.min(365, Math.max(7, parseInt(req.query?.days ?? '30', 10)));
  const sinceDate = new Date(); sinceDate.setUTCDate(sinceDate.getUTCDate() - days);

  // Motor stator-temp: maks pr. dag for F og R
  const motor = await db.query(`
    SELECT (ts AT TIME ZONE 'Europe/Oslo')::date AS day,
      MAX(value_num) FILTER (WHERE signal='DiStatorTempF')::numeric(5,2) AS temp_max_f,
      MAX(value_num) FILTER (WHERE signal='DiStatorTempR')::numeric(5,2) AS temp_max_r,
      AVG(value_num) FILTER (WHERE signal='DiStatorTempF')::numeric(5,2) AS temp_avg_f,
      AVG(value_num) FILTER (WHERE signal='DiStatorTempR')::numeric(5,2) AS temp_avg_r
    FROM telemetry_raw WHERE vid=$1 AND signal IN ('DiStatorTempF','DiStatorTempR')
      AND ts >= $2
    GROUP BY day HAVING COUNT(*) > 2 ORDER BY day
  `, [dbVid, sinceDate]);

  // HVAC: AC on/off cycles + fan max + cabin cool-down rate
  const hvacACSamples = await db.query(`
    SELECT ts, value_text FROM telemetry_raw
    WHERE vid=$1 AND signal='HvacACEnabled' AND ts >= $2 ORDER BY ts
  `, [dbVid, sinceDate]);
  const cyclesByDay = new Map(); const acMinutesByDay = new Map();
  let acOn = false, acStartTs = null;
  for (const r of hvacACSamples.rows) {
    const ts = new Date(r.ts).getTime();
    const on = r.value_text === 'true';
    const day = new Date(r.ts).toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' });
    if (on && !acOn) {
      acStartTs = ts;
      cyclesByDay.set(day, (cyclesByDay.get(day) ?? 0) + 1);
    } else if (!on && acOn && acStartTs != null) {
      const minutes = (ts - acStartTs) / 60000;
      acMinutesByDay.set(day, (acMinutesByDay.get(day) ?? 0) + minutes);
      acStartTs = null;
    }
    acOn = on;
  }

  // Fan speed max pr. dag
  const fan = await db.query(`
    SELECT (ts AT TIME ZONE 'Europe/Oslo')::date AS day,
      MAX(value_num)::numeric(5,1) AS fan_max
    FROM telemetry_raw WHERE vid=$1 AND signal='HvacFanSpeed' AND ts >= $2
    GROUP BY day ORDER BY day
  `, [dbVid, sinceDate]);

  // Brake-usage: events + max/avg pos
  const brake = await db.query(`
    SELECT (ts AT TIME ZONE 'Europe/Oslo')::date AS day,
      COUNT(*)::int AS events,
      AVG(value_num)::numeric(5,2) AS avg_pos,
      MAX(value_num)::numeric(5,2) AS max_pos,
      COUNT(*) FILTER (WHERE value_num > 50)::int AS hard_events
    FROM telemetry_raw WHERE vid=$1 AND signal='BrakePedalPos' AND ts >= $2
    GROUP BY day ORDER BY day
  `, [dbVid, sinceDate]);

  // TPMS sensor-helse: når ble hver sensor sist sett?
  const tpms = await db.query(`
    SELECT signal, MAX(ts) AS last_seen,
      EXTRACT(EPOCH FROM (NOW() - MAX(ts)))::int AS sec_since
    FROM telemetry_raw
    WHERE vid=$1 AND signal IN ('TpmsLastSeenPressureTimeFl','TpmsLastSeenPressureTimeFr',
                                'TpmsLastSeenPressureTimeRl','TpmsLastSeenPressureTimeRr',
                                'TpmsPressureFl','TpmsPressureFr','TpmsPressureRl','TpmsPressureRr')
    GROUP BY signal
  `, [dbVid]);
  const tpmsByCorner = {};
  for (const r of tpms.rows) {
    const corner = r.signal.replace(/.*([FR][LRrl])$/, '$1').toUpperCase();
    if (!tpmsByCorner[corner] || new Date(r.last_seen) > new Date(tpmsByCorner[corner].last_seen)) {
      tpmsByCorner[corner] = { last_seen: r.last_seen, sec_since: r.sec_since };
    }
  }

  // Service-mode aktiv akkurat nå?
  const sm = await db.query(`
    SELECT value_text FROM telemetry_raw WHERE vid=$1 AND signal='ServiceMode'
    ORDER BY ts DESC LIMIT 1
  `, [dbVid]);
  const serviceMode = sm.rows[0]?.value_text === 'true';

  // Bygg HVAC daily-array fra in-memory maps
  const hvacDays = new Set([...cyclesByDay.keys(), ...acMinutesByDay.keys(), ...fan.rows.map(r => r.day.toISOString().slice(0,10))]);
  const hvacDaily = Array.from(hvacDays).sort().map(day => ({
    day,
    ac_cycles: cyclesByDay.get(day) ?? 0,
    ac_minutes: Math.round(acMinutesByDay.get(day) ?? 0),
    fan_max: fan.rows.find(r => r.day.toISOString().slice(0,10) === day)?.fan_max ?? null,
  }));

  return {
    ok: true, days,
    motor: motor.rows.map(r => ({
      day: r.day, temp_max_f: parseFloat(r.temp_max_f), temp_max_r: parseFloat(r.temp_max_r),
      temp_avg_f: parseFloat(r.temp_avg_f), temp_avg_r: parseFloat(r.temp_avg_r),
    })),
    hvac: hvacDaily,
    brake: brake.rows.map(r => ({
      day: r.day, events: r.events, avg_pos: parseFloat(r.avg_pos),
      max_pos: parseFloat(r.max_pos), hard_events: r.hard_events,
    })),
    tpms: tpmsByCorner,
    service_mode: serviceMode,
  };
});

await app.listen({ port: PORT, host: HOST });
console.log(`tesla-backend on ${HOST}:${PORT} ${ENABLE_TLS ? '(HTTPS)' : '(HTTP)'}`);

// Periodisk: oppdater spotpriser fra hvask.no
setTimeout(() => refreshSpotPricesAllZones().catch(e => app.log.warn({ err: e.message }, 'spot init failed')), 10_000);
setInterval(() => refreshSpotPricesAllZones().catch(e => app.log.warn({ err: e.message }, 'spot refresh failed')), 3600 * 1000);

// Periodisk: re-kalkuler ladeplan hver time hvis regler er aktive
setInterval(() => {
  computeAndApplyChargingPlan()
    .then(r => app.log.info({ result: r }, 'hourly charging plan'))
    .catch(e => app.log.warn({ err: e.message }, 'hourly plan failed'));
}, 3600 * 1000);

// On startup: idempotent schema-bootstrap for nye tabeller (cell_outlier_history)
setTimeout(async () => {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS cell_outlier_history (
        id SERIAL PRIMARY KEY,
        vid BIGINT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('min','max')),
        brick_idx INT NOT NULL,
        voltage_v NUMERIC(6,4),
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_outlier_vid_role_seen ON cell_outlier_history(vid, role, last_seen_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_trips_vid_started ON trips(vid, started_at);

      -- Norgespris + nettleie-konfigurasjon (kostnadsberegning for AC-hjemmelading)
      ALTER TABLE charging_rules ADD COLUMN IF NOT EXISTS norgespris_enabled BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE charging_rules ADD COLUMN IF NOT EXISTS norgespris_rate_nok_kwh NUMERIC(6,4) NOT NULL DEFAULT 0.50;
      ALTER TABLE charging_rules ADD COLUMN IF NOT EXISTS grid_fee_day_nok_kwh NUMERIC(6,4) NOT NULL DEFAULT 0.50;
      ALTER TABLE charging_rules ADD COLUMN IF NOT EXISTS grid_fee_night_nok_kwh NUMERIC(6,4) NOT NULL DEFAULT 0.40;

      -- 12V-batteri: dato for siste bytte (brukerinput) + notater
      ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS lv_battery_last_replaced DATE;
      ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS lv_battery_notes TEXT;

      -- Trusted device-allowlist (eliminerer brute-force ved at PIN-pad ikke eksponeres for nye browsere)
      CREATE TABLE IF NOT EXISTS enrolled_devices (
        device_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name         TEXT,
        user_agent   TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_at   TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS enrollment_codes (
        code_hash    TEXT PRIMARY KEY,
        generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at   TIMESTAMPTZ NOT NULL,
        claimed_at   TIMESTAMPTZ,
        claimed_by   UUID
      );
      CREATE INDEX IF NOT EXISTS idx_enrolled_devices_active ON enrolled_devices(revoked_at) WHERE revoked_at IS NULL;

      -- Soft-delete for trips (gjemmes fra liste, men beholdes i DB + statistikk)
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;

      -- Battery-trend aggregates — daglige rollups fra telemetri for langtids-degraderings-tracking.
      -- Beholdes 5+ år (under 100 KB/år/metrik). For visning > 1 år: bruk smoothing i frontend.
      CREATE TABLE IF NOT EXISTS brick_idx_daily (
        vid BIGINT NOT NULL, day DATE NOT NULL, brick_idx INT NOT NULL,
        weakest_minutes INT NOT NULL DEFAULT 0,
        strongest_minutes INT NOT NULL DEFAULT 0,
        PRIMARY KEY (vid, day, brick_idx)
      );
      CREATE INDEX IF NOT EXISTS idx_brick_idx_daily_vid_day ON brick_idx_daily(vid, day);

      CREATE TABLE IF NOT EXISTS pack_rint_daily (
        vid BIGINT NOT NULL, day DATE NOT NULL,
        events INT NOT NULL,
        rint_avg_mohm NUMERIC(8,2), rint_min_mohm NUMERIC(8,2), rint_max_mohm NUMERIC(8,2),
        pack_temp_avg NUMERIC(5,2),
        PRIMARY KEY (vid, day)
      );

      CREATE TABLE IF NOT EXISTS thermal_response_daily (
        vid BIGINT NOT NULL, day DATE NOT NULL,
        heating_events INT NOT NULL DEFAULT 0,
        heating_c_per_min NUMERIC(6,3),
        cooling_events INT NOT NULL DEFAULT 0,
        cooling_c_per_min NUMERIC(6,3),
        PRIMARY KEY (vid, day)
      );

      -- Vedlikeholds-aggregater — bygger seg opp dag for dag fra rå-telemetri
      CREATE TABLE IF NOT EXISTS motor_thermal_daily (
        vid BIGINT NOT NULL, day DATE NOT NULL,
        stator_temp_max_f NUMERIC(5,2), stator_temp_max_r NUMERIC(5,2),
        stator_temp_avg_f NUMERIC(5,2), stator_temp_avg_r NUMERIC(5,2),
        avg_pack_current NUMERIC(6,2),
        samples INT NOT NULL DEFAULT 0,
        PRIMARY KEY (vid, day)
      );
      CREATE TABLE IF NOT EXISTS hvac_health_daily (
        vid BIGINT NOT NULL, day DATE NOT NULL,
        ac_on_minutes INT NOT NULL DEFAULT 0,
        ac_cycles INT NOT NULL DEFAULT 0,
        cabin_cooldown_c_per_min NUMERIC(5,2),
        fan_speed_max NUMERIC(5,1),
        PRIMARY KEY (vid, day)
      );
      CREATE TABLE IF NOT EXISTS brake_usage_daily (
        vid BIGINT NOT NULL, day DATE NOT NULL,
        press_events INT NOT NULL DEFAULT 0,
        avg_pos NUMERIC(5,2), max_pos NUMERIC(5,2),
        hard_brake_events INT NOT NULL DEFAULT 0,
        PRIMARY KEY (vid, day)
      );
    `);
    app.log.info('cell_outlier_history-tabell verifisert');
  } catch (e) { app.log.warn({ err: e.message }, 'schema bootstrap failed'); }
}, 4000);

// ════ Battery trends — daglig aggregering for langtids-degraderings-tracking ════
//   Tre metrikker:
//     1. brick_idx_daily: hvor lenge hver brick (av 96) var pakke-weakest/strongest
//     2. pack_rint_daily: pakke-impedans fra ΔV/ΔI ved akselerasjons-events
//     3. thermal_response_daily: oppvarmings/avkjølings-rate i °C/min
//
//   Beregnes fra telemetry_raw. Idempotent via ON CONFLICT — kan kjøres flere ganger
//   for samme dag uten duplikater. Ment å kjøres nattlig for gårsdagen, men kan også
//   backfilles for vilkårlig periode.

async function computeBatteryTrendsForDay(dbVid, dayDate) {
  const dayStart = new Date(dayDate);
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
  const dayKey = dayStart.toISOString().slice(0, 10);

  // ─── 1. brick_idx_daily — hvilke bricks var weakest/strongest pr. dag ───
  const carryMin = await db.query(
    `SELECT value_num FROM telemetry_raw WHERE vid=$1 AND signal='NumBrickVoltageMin' AND ts < $2 ORDER BY ts DESC LIMIT 1`,
    [dbVid, dayStart]);
  const carryMax = await db.query(
    `SELECT value_num FROM telemetry_raw WHERE vid=$1 AND signal='NumBrickVoltageMax' AND ts < $2 ORDER BY ts DESC LIMIT 1`,
    [dbVid, dayStart]);
  let curMin = carryMin.rows[0] ? Math.round(parseFloat(carryMin.rows[0].value_num)) : null;
  let curMax = carryMax.rows[0] ? Math.round(parseFloat(carryMax.rows[0].value_num)) : null;
  let lastTs = dayStart.getTime();
  const weakestMs = new Map(), strongestMs = new Map();
  const advance = (newTs) => {
    const dt = Math.max(0, newTs - lastTs);
    if (curMin != null && dt > 0) weakestMs.set(curMin, (weakestMs.get(curMin) ?? 0) + dt);
    if (curMax != null && dt > 0) strongestMs.set(curMax, (strongestMs.get(curMax) ?? 0) + dt);
    lastTs = newTs;
  };
  const brickSamples = await db.query(`
    SELECT ts, signal, value_num FROM telemetry_raw
    WHERE vid=$1 AND signal IN ('NumBrickVoltageMin','NumBrickVoltageMax')
      AND ts >= $2 AND ts < $3 ORDER BY ts
  `, [dbVid, dayStart, dayEnd]);
  for (const row of brickSamples.rows) {
    const ts = new Date(row.ts).getTime();
    advance(ts);
    const idx = Math.round(parseFloat(row.value_num));
    if (row.signal === 'NumBrickVoltageMin') curMin = idx;
    else curMax = idx;
  }
  advance(dayEnd.getTime());

  // Slett gamle rader for dagen (idempotent rewrite)
  await db.query(`DELETE FROM brick_idx_daily WHERE vid=$1 AND day=$2`, [dbVid, dayKey]);
  const allBricks = new Set([...weakestMs.keys(), ...strongestMs.keys()]);
  for (const brick of allBricks) {
    const weakMin = Math.round((weakestMs.get(brick) ?? 0) / 60000);
    const strongMin = Math.round((strongestMs.get(brick) ?? 0) / 60000);
    if (weakMin === 0 && strongMin === 0) continue;
    await db.query(
      `INSERT INTO brick_idx_daily (vid, day, brick_idx, weakest_minutes, strongest_minutes) VALUES ($1,$2,$3,$4,$5)`,
      [dbVid, dayKey, brick, weakMin, strongMin]);
  }

  // ─── 2. pack_rint_daily — impedans fra akselerasjons-events ───
  // Definer event: |ΔI| > 30A over < 3s vindu. R_int = |ΔV/ΔI|.
  // Filter til realistiske verdier 1-1000 mΩ for å droppe støy/sensor-glitch.
  const pvSamples = await db.query(`
    SELECT ts, signal, value_num FROM telemetry_raw
    WHERE vid=$1 AND signal IN ('PackCurrent','PackVoltage','ModuleTempMin','ModuleTempMax')
      AND ts >= $2 AND ts < $3 ORDER BY ts
  `, [dbVid, dayStart, dayEnd]);
  const series = [];
  let lastV = null, lastI = null, lastTmin = null, lastTmax = null;
  for (const row of pvSamples.rows) {
    const ts = new Date(row.ts).getTime();
    const val = parseFloat(row.value_num);
    if (row.signal === 'PackVoltage') lastV = val;
    else if (row.signal === 'PackCurrent') lastI = val;
    else if (row.signal === 'ModuleTempMin') lastTmin = val;
    else if (row.signal === 'ModuleTempMax') lastTmax = val;
    if (lastV != null && lastI != null) {
      const tempAvg = lastTmin != null && lastTmax != null ? (lastTmin + lastTmax) / 2 : null;
      series.push({ ts, v: lastV, i: lastI, temp: tempAvg });
    }
  }
  const rintEvents = [];
  for (let k = 1; k < series.length; k++) {
    for (let j = k - 1; j >= Math.max(0, k - 12); j--) {
      const dt = series[k].ts - series[j].ts;
      if (dt > 3000) break;
      const dI = series[k].i - series[j].i;
      if (Math.abs(dI) > 30) {
        const dV = series[k].v - series[j].v;
        if (dI !== 0) {
          const rintOhm = Math.abs(dV / dI);
          if (rintOhm > 0.001 && rintOhm < 1) {
            rintEvents.push({ rint_mohm: rintOhm * 1000, temp: series[k].temp });
          }
        }
        break; // én event pr. k for å unngå dobbel-telling av samme onset
      }
    }
  }
  if (rintEvents.length > 0) {
    const vals = rintEvents.map(e => e.rint_mohm);
    const temps = rintEvents.map(e => e.temp).filter(t => t != null);
    await db.query(`
      INSERT INTO pack_rint_daily (vid, day, events, rint_avg_mohm, rint_min_mohm, rint_max_mohm, pack_temp_avg)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (vid, day) DO UPDATE SET
        events = EXCLUDED.events, rint_avg_mohm = EXCLUDED.rint_avg_mohm,
        rint_min_mohm = EXCLUDED.rint_min_mohm, rint_max_mohm = EXCLUDED.rint_max_mohm,
        pack_temp_avg = EXCLUDED.pack_temp_avg
    `, [dbVid, dayKey, rintEvents.length,
        vals.reduce((a,b)=>a+b,0) / vals.length,
        Math.min(...vals), Math.max(...vals),
        temps.length ? temps.reduce((a,b)=>a+b,0) / temps.length : null]);
  } else {
    // Ingen events i dag — slett evt. gammel rad
    await db.query(`DELETE FROM pack_rint_daily WHERE vid=$1 AND day=$2`, [dbVid, dayKey]);
  }

  // ─── 3. thermal_response_daily — oppvarmings/avkjølings-rater ───
  const thermalSamples = await db.query(`
    SELECT ts, signal, value_num, value_text FROM telemetry_raw
    WHERE vid=$1 AND signal IN ('BatteryHeaterOn','ModuleTempMin','ModuleTempMax','Gear')
      AND ts >= $2 AND ts < $3 ORDER BY ts
  `, [dbVid, dayStart, dayEnd]);
  let heaterOn = false, tempMin = null, tempMax = null, gear = null;
  let heatStart = null, heatStartTemp = null;
  let coolStart = null, coolStartTemp = null;
  const heatingRates = [], coolingRates = [];
  for (const row of thermalSamples.rows) {
    const ts = new Date(row.ts).getTime();
    if (row.signal === 'BatteryHeaterOn') {
      // BatteryHeaterOn rapporteres som bool — kan være 'true'/'false' text eller 1/0 num
      const on = row.value_text === 'true' || row.value_num === 1 || row.value_num === '1';
      if (on && !heaterOn) { heatStart = ts; heatStartTemp = tempMin; }
      else if (!on && heaterOn && heatStart != null && heatStartTemp != null && tempMin != null) {
        const dtMin = (ts - heatStart) / 60000;
        const dT = tempMin - heatStartTemp;
        if (dtMin > 1 && dT > 0.5) heatingRates.push(dT / dtMin);
      }
      heaterOn = on;
    } else if (row.signal === 'ModuleTempMin') {
      tempMin = parseFloat(row.value_num);
    } else if (row.signal === 'ModuleTempMax') {
      tempMax = parseFloat(row.value_num);
    } else if (row.signal === 'Gear') {
      const g = (row.value_text || '').replace(/^ShiftState/, '');
      const wasDriving = gear === 'D' || gear === 'R';
      if (wasDriving && g === 'P' && tempMax != null) {
        coolStart = ts; coolStartTemp = tempMax;
      } else if (gear === 'P' && (g === 'D' || g === 'R') && coolStart != null && coolStartTemp != null && tempMax != null) {
        const dtMin = (ts - coolStart) / 60000;
        const dT = coolStartTemp - tempMax;
        if (dtMin > 5 && dtMin < 240 && dT > 0.5) coolingRates.push(dT / dtMin);
        coolStart = null;
      }
      gear = g;
    }
  }
  const heatAvg = heatingRates.length ? heatingRates.reduce((a,b)=>a+b,0)/heatingRates.length : null;
  const coolAvg = coolingRates.length ? coolingRates.reduce((a,b)=>a+b,0)/coolingRates.length : null;
  if (heatingRates.length || coolingRates.length) {
    await db.query(`
      INSERT INTO thermal_response_daily (vid, day, heating_events, heating_c_per_min, cooling_events, cooling_c_per_min)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (vid, day) DO UPDATE SET
        heating_events = EXCLUDED.heating_events, heating_c_per_min = EXCLUDED.heating_c_per_min,
        cooling_events = EXCLUDED.cooling_events, cooling_c_per_min = EXCLUDED.cooling_c_per_min
    `, [dbVid, dayKey, heatingRates.length, heatAvg, coolingRates.length, coolAvg]);
  } else {
    await db.query(`DELETE FROM thermal_response_daily WHERE vid=$1 AND day=$2`, [dbVid, dayKey]);
  }
}

async function backfillBatteryTrends(daysBack = 90) {
  const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
  if (!v.rows.length) return { ok: false, reason: 'no_vehicle' };
  const dbVid = v.rows[0].vid;
  let processed = 0;
  for (let i = daysBack; i >= 1; i--) {
    const day = new Date();
    day.setUTCDate(day.getUTCDate() - i);
    try { await computeBatteryTrendsForDay(dbVid, day); processed++; }
    catch (e) { app.log.warn({ err: e.message, day: day.toISOString().slice(0,10) }, 'battery-trend day failed'); }
  }
  return { ok: true, days_processed: processed };
}

// Nattlig (hver time, idempotent): aggregér gårsdagen
setInterval(async () => {
  const now = new Date();
  if (now.getHours() !== 3) return;        // kun kl. 03 lokal
  try {
    const v = await db.query('SELECT vid FROM vehicles LIMIT 1');
    if (!v.rows.length) return;
    const yesterday = new Date();
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    await computeBatteryTrendsForDay(v.rows[0].vid, yesterday);
    app.log.info({ day: yesterday.toISOString().slice(0,10) }, 'battery-trend nightly aggregation done');
  } catch (e) { app.log.warn({ err: e.message }, 'battery-trend nightly failed'); }
}, 3600 * 1000);

// Periodisk: finaliser turer som har stått i Park lenger enn PARK_GRACE_MS
setInterval(async () => {
  const now = Date.now();
  for (const [vin, t] of activeTrip.entries()) {
    if (t.park_since && (now - t.park_since) > PARK_GRACE_MS) {
      try {
        const v = await db.query('SELECT vid FROM vehicles WHERE vin=$1 LIMIT 1', [vin]);
        const dbVid = v.rows[0]?.vid;
        if (dbVid) {
          console.log(`Finaliserer trip for ${vin} etter ${Math.round((now - t.park_since)/60000)} min i Park`);
          await finalizeTrip(vin, dbVid);
        }
      } catch (e) { console.error('park-grace finalize failed:', e.message); }
    }
  }
}, 60_000);

// On startup: re-push gjeldende telemetry-config til bilen så endringer i server.js tas i bruk
setTimeout(async () => {
  try {
    const r = await db.query(`SELECT save_mode FROM users LIMIT 1`);
    const saveMode = r.rows[0]?.save_mode ?? false;
    const result = await applyTelemetryConfig(saveMode);
    app.log.info({ telemetry_push: result, saveMode }, 'telemetry config pushed at startup');
  } catch (e) {
    app.log.warn({ err: e.message }, 'startup telemetry push failed');
  }
}, 8000);


// One-time bootstrap: hent Tesla charge-historikk hvis DB er tom
setTimeout(async () => {
  try {
    const r = await db.query(`SELECT COUNT(*) AS n FROM charge_sessions WHERE source='tesla_history'`);
    if (parseInt(r.rows[0].n) === 0) {
      app.log.info('No Tesla charge history rows — running one-time sync');
      const res = await syncTeslaChargeHistory(null);
      app.log.info({ res }, 'charge history sync done');
    }
  } catch (e) {
    app.log.warn({ err: e.message }, 'history sync bootstrap failed');
  }
}, 5000);
