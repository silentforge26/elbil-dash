# Tesla Dashboard PWA

En selv-hostet, single-file PWA som kjører i Tesla-bilens innebygde nettleser. Henter telemetri fra Tesla Fleet API + Fleet Telemetry, og viser live-data, kjørehistorikk, batterihelse, ladestyring, vedlikehold og driftsstatistikk — uten å duplisere det Tesla selv viser.

Bygget for en personlig 2017 Model X 100D, men arkitekturen er generisk og kan tilpasses andre Tesla-modeller.

![License](https://img.shields.io/badge/license-MIT-green)
![Status](https://img.shields.io/badge/status-personlig%20prosjekt-blue)

## Hva den gjør

- **Live-dashboard** i bilen: effekt, regen, høyde-profil, fart, fotoboks-varsling
- **Historikk**: turer på kart, score per tur, energistatistikk
- **Batterihelse**: SoH (to mål), celle-balanse, pakke-temperatur, phantom drain med årsaks-attribusjon, langtids-degraderings-trender
- **Smart lading**: spotpris-integrert lade-planlegging (Norgespris-støtte), ladekostnad-historikk
- **Vedlikehold**: motor-stator-temp, HVAC-helse, bremse-mønster, TPMS-sensor-batteri
- **Drift**: kost-tracking på Tesla API-kall, signal-frekvens-oversikt

## Arkitektur

```
┌─────────────────────┐         ┌──────────────────┐
│  Tesla in-car PWA   │◀───WS───│  Lightsail nano  │
│  (single HTML file) │         │  Node + Fastify  │
│  served via S3+CF   │◀──HTTPS─│  + Postgres TLS  │
└─────────────────────┘         └──────────────────┘
                                          │
                                          ▼
                          ┌───────────────────────────┐
                          │  Tesla Fleet API/Telemetry│
                          │  AWS RDS PostgreSQL       │
                          │  Vehicle Command Proxy    │
                          └───────────────────────────┘
```

- **Frontend**: én HTML-fil med innebygd CSS + JS (ingen build-step, ingen webfonts, ingen eksterne scripts i kritisk sti). Hostes statisk på AWS S3 via CloudFront.
- **Backend**: Node 22 + Fastify på AWS Lightsail nano (~$5/mnd). Tilkoblet RDS PostgreSQL via VPC peering.
- **Telemetry-pipeline**: Tesla Fleet Telemetry (protobuf push) → backend journaltail → in-memory state → WebSocket-broadcast til klient + DB-skriv.
- **Auth**: Numerisk PIN (scrypt-hash i SSM) + trusted-device-allowlist + HMAC-signerte cookies. Tesla OAuth som backup-vei.
- **Sikkerhets-lag**: To-side-modell — minimal login.html på offentlig URL, full dashboard.html serveres kun av backend bak `requireSession`. CSP via CloudFront Function. Step-up-PIN ved sensitive operasjoner.

## Kjør lokalt (frontend)

Single-file HTML — server fra repo-root med hvilken som helst statisk server:

```bash
python3 -m http.server 8000
# eller: npx --yes serve -l 3000 .
```

Åpne `http://localhost:8000/tesla-dash.html` (eller `tesla-dash-login.html` for login-siden).

Live-funksjonalitet krever backend kjørende mot reell Tesla Fleet API. For demo-modus kan du redigere `MockFeed` i `tesla-dash.html` for å pumpe simulert data.

## Sette opp komplett produksjons-stack

### Forutsetninger

- Tesla-konto med kjøretøy registrert
- Tesla developer-konto + en registrert "Fleet API"-app (gir deg `client_id` + `client_secret`)
- AWS-konto med CLI satt opp (`aws configure`)
- Et eget domene (DNS via Route 53 anbefales)
- macOS/Linux med Node.js 22+, `jq`, `aws` CLI

### Konfigurasjon

1. **Kopier example-konfigfilene og fyll inn dine verdier:**
   ```bash
   cp backendconfig.example.json backendconfig.json
   cp frontendconfig.example.json frontendconfig.json
   ```

2. **Rediger `backendconfig.json`** — verdier som domene, AWS-konto-ID, S3-bucket, CloudFront-distribusjons-ID, Lightsail-IP, Tesla-client-ID osv.

3. **Rediger `frontendconfig.json`** — kjøretøy-navn, original-rekkevidde, original-kWh-kapasitet, locale, evt. eksterne CDN-URLer.

### Reelle hemmeligheter (IKKE i config-filer)

Disse må ligge i AWS Secrets Manager / SSM Parameter Store:

| Secret | Plassering | Format |
|---|---|---|
| Tesla `client_secret` | Secrets Manager `mytesla/client-secret` | Plain string |
| Origin-secret (CloudFront → backend) | SSM `/mytesla/origin-secret` SecureString | Random 32-byte hex |
| Cookie-secret (HMAC) | SSM `/mytesla/cookie-secret` SecureString | Random 32-byte base64 |
| PIN-hash | SSM `/mytesla/pin-hash` SecureString | `scrypt(salt, pin)` som `saltHex:keyHex` |
| RDS-passord | RDS-managed via Secrets Manager | Auto-rotert |

Lightsail-instansen leser disse via `/etc/tesla-backend/.env` (mode 600), enten direkte fra SSM eller via cron-script som synker.

### Infrastruktur-deploy

Detaljert steg-for-steg i `tesla-backend/mvp-setup.md`. Kort versjon:

1. **AWS:**
   - Opprett S3-bucket for statiske filer
   - Konfigurer CloudFront-distribusjon med ACM-cert for ditt domene
   - Lag CloudFront Function `mytesla-security-headers` (kode i `tesla-backend/mvp-setup.md`)
   - Sett opp Lightsail nano-instans, statisk IP, åpne port 22/80/443
   - RDS PostgreSQL 16 i samme region, VPC-peering Lightsail ↔ RDS
   - Route 53 A-record `<backend-host>` → Lightsail static IP

2. **Lightsail (backend):**
   ```bash
   # SSH inn og kjør (oppdater paths/secrets først):
   sudo apt update && sudo apt install -y nodejs npm postgresql-client
   sudo mkdir -p /opt/tesla-backend /var/lib/tesla-backend
   # scp source-files + backendconfig.json + .env (med secrets)
   sudo cp tesla-backend/server/systemd/* /etc/systemd/system/
   sudo systemctl enable --now tesla-backend
   ```

3. **DB-schema:** `psql -h <rds-host> -U <user> -d tesla -f tesla-backend/schema-rds.sql`

4. **Tesla developer-app:** registrer:
   - Allowed origin: `<your-domain.tld>`
   - Redirect URI: `https://<your-domain.tld>/ELBil/oauth-callback`
   - Scopes: `openid offline_access vehicle_device_data vehicle_location vehicle_charging_cmds`
   - Public key path: `https://<your-domain.tld>/.well-known/appspecific/com.tesla.3p.public-key.pem` (last opp PEM før partner_accounts-registrering)

5. **Vehicle Command Proxy** (Go-binary): kjøres lokalt på Lightsail på port 4444, validerer Tesla-virtual-key-signaturer for kommandoer. Se Tesla's offisielle dokumentasjon.

6. **Frontend-deploy:**
   ```bash
   bash scripts/deploy-frontend.sh
   ```

## Sikkerhet

- **PIN-autentisering** med scrypt-hash (constant-time compare), rate-limit 5/min + 10-fail/1t lockout
- **Trusted-device-allowlist**: PIN-pad eksponeres aldri for ukjente browsere
- **Step-up-auth**: sensitive operasjoner (legge til ny enhet) krever fersk PIN-bekreftelse
- **CSP + HSTS + frame-options DENY + permissions-policy** via CloudFront Function
- **HMAC-signerte cookies** (HttpOnly, Secure, SameSite=Lax)
- **To-side-modell**: full dashboard-kode kun synlig for autoriserte
- **Lengde-skjult PIN**: 10-dot decoy, ingen lengde-hints i HTML/JS/feilmeldinger
- **Ogar.svg-overlay**: ved 3 feil PIN-forsøk vises avskrekkende advarsel og sesjon nullstilles

Detaljert sikkerhets-audit-resultat: alle vektorer er enten kryptografisk umulige eller infeasibility-blokkerte (10¹²+ brute-force-rom).

## Tilpasning til andre Tesla-modeller

Endre `frontendconfig.json`:
- `vehicle.original_range_km` — original Typical-rekkevidde fra ny
- `vehicle.original_usable_kwh` — original brukbar kapasitet

Vanlige modeller (cirka-tall, verifiser fra Tesla-spec):

| Modell | original_range_km | original_usable_kwh |
|---|---|---|
| Model S 100D (2017) | 528 | 95 |
| Model X 100D (2017) | 455 | 95 |
| Model 3 Long Range (2019+) | 580 | 75 |
| Model Y Long Range (2020+) | 525 | 75 |

## Lisens

MIT — fritt å forke og tilpasse. Original arkitektur og kode er designet rundt en spesifikk bils behov; tilpasninger forventes.

## Begrensninger / hva som IKKE er eksponert av Tesla Fleet API

Du kan ikke overvåke følgende uansett — Tesla har bevisst utelatt fra det offentlige API:

- **Luftfjæring**: ingen ride-height, valve-state, kompressor-cycling, trykk
- **Kjøleveske-nivå**: kun indirekte via temp-stigning
- **Kabin-luftfilter**: ingen flow- eller trykkfall-sensor
- **Bremseklosser/-skiver**: ingen slitasje-prosent eksponert
- **Kuldemedium (AC-gass)**: kun indirekte via kompressor-cycling-trend

Disse krever Service Mode-tilgang via bilens skjerm eller Tesla Toolbox.

## Bidrag og videreutvikling

Dette er primært et personlig prosjekt — forks og inspirasjon velkomne, men jeg vedlikeholder ikke aktivt en publisert versjon. Pull requests vurderes hvis de er nyttige for flere enn meg selv.

For spørsmål om arkitektur, sikkerhets-modell eller spesifikke valg, se kommentarene i `tesla-backend/server/server.js` og `tesla-dash.html`.
