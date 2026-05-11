# Tesla Dashboard MVP — oppsett

**Mål:** Logg på med din Tesla-konto fra `https://<your-domain.tld>/MyTesla/`,
les telemetri fra din 2017 Model X.

**Stack du allerede har:** Route 53 + ACM + CloudFront + S3 + API Gateway på `<your-domain.tld>`.
**AWS profile:** `default` (`~/.aws/credentials`)
**Account:** <your-aws-account-id>

Alle AWS-kommandoer kjøres med `--profile default`. Ingen kommandoer endrer
eksisterende infrastruktur uten at du har bekreftet steget først.

---

## DEL A — Inventér eksisterende oppsett

Før vi modifiserer noe, kart hva som finnes. Kjør disse og lim inn output —
jeg fyller inn nødvendige IDer i resten av dokumentet.

### A1. Finn CloudFront-distribusjonen

```bash
aws --profile default cloudfront list-distributions \
  --query 'DistributionList.Items[?Aliases.Items[?contains(@, `<your-domain.tld>`)]].{Id:Id, Domain:DomainName, Aliases:Aliases.Items, Origins:Origins.Items[].[Id, DomainName]}' \
  --output json
```

Noter:
- `DIST_ID` = ____________________
- `DEFAULT_ORIGIN_ID` = ____________________
- `S3_ORIGIN_DOMAIN` (hvis det finnes en S3-origin) = ____________________

### A2. Se eksisterende behaviors og default-origin

```bash
aws --profile default cloudfront get-distribution-config --id <DIST_ID> \
  --query 'DistributionConfig.{Default:DefaultCacheBehavior.TargetOriginId, Cache:CacheBehaviors.Items[].{Path:PathPattern, Origin:TargetOriginId}, Origins:Origins.Items[].{Id:Id, Domain:DomainName, S3:S3OriginConfig, Custom:CustomOriginConfig}}' \
  --output json
```

Noter:
- `ETag` (du trenger denne ved senere update) = ____________________
- Eksisterende behaviors og deres origins

### A3. Sjekk om det finnes en static S3-bucket vi kan gjenbruke

```bash
aws --profile default s3 ls
```

Noter:
- `STATIC_BUCKET` (kandidat for vår frontend, hvis det finnes en) = ____________________

---

## DEL B — Designvalg basert på funnene

Etter A vet vi en av tre situasjoner:

**Beslutning (locked):** vi bruker eksisterende bucket `<your-s3-bucket>` og legger
filer i `MyTesla/` (frontend) og `.well-known/appspecific/` (Tesla public key).
Det betyr at **DEL C (lag ny bucket) hoppes over** — gå direkte til DEL D.

DEL E (CloudFront origin/behaviors) gjelder kun hvis `<your-s3-bucket>` ikke allerede
har en CloudFront-origin koblet til distribusjonen for `<your-domain.tld>`. Sjekk
først med kommandoene i DEL A.

---

## DEL C — Lag ny static-bucket for MyTesla

> ⚠️ **Hopp over hele DEL C.** Vi gjenbruker eksisterende `<your-s3-bucket>`-bucket
> (se beslutning i DEL B). Behold som referanse hvis vi senere splitter ut.

```bash
BUCKET=<your-s3-bucket>         # eksisterende — IKKE kjør create-bucket
WEBROOT=<your-s3-bucket>root    # CloudFront origin path — alle filer må under denne
REGION=<your-aws-region>         # juster til regionen din andre buckets ligger i

# Opprett bucket
aws --profile default s3api create-bucket \
  --bucket "$BUCKET" \
  --region "$REGION" \
  --create-bucket-configuration LocationConstraint="$REGION"

# Block ALL public access (vi serverer kun via CloudFront OAC)
aws --profile default s3api put-public-access-block \
  --bucket "$BUCKET" \
  --public-access-block-configuration \
    "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"

# Aktiver versjonering (gjør det enkelt å rulle tilbake en deploy)
aws --profile default s3api put-bucket-versioning \
  --bucket "$BUCKET" \
  --versioning-configuration Status=Enabled
```

---

## DEL D — Last opp public key og frontend

> 📌 CloudFront-origin peker på `s3://<your-s3-bucket>/<your-s3-bucket>root/`, så alle
> filer må lastes opp under prefixen `<your-s3-bucket>root/` (variabel `$WEBROOT`).
> Tesla og brukere ser den IKKE i URL — den er strippet av CloudFront.

### D1. Public key (Tesla forventer EKSAKT denne pathen)

Lokalt har du allerede generert key i `~/tesla-dash-keys/`. Last opp:

```bash
aws --profile default s3 cp \
  ~/tesla-dash-keys/com.tesla.3p.public-key.pem \
  s3://$BUCKET/$WEBROOT/.well-known/appspecific/com.tesla.3p.public-key.pem \
  --content-type application/x-pem-file \
  --cache-control "public, max-age=300"   # 5 min så vi kan rotere raskt
```

Serves at: `https://<your-domain.tld>/.well-known/appspecific/com.tesla.3p.public-key.pem`

### D2. Frontend (nåværende prototype)

Filen `tesla-dash.html` lastes opp som `MyTesla/index.html` under webroot. Hvis
du vil at `https://<your-domain.tld>/MyTesla/` (uten filnavn) skal virke, se valgfri
CloudFront Function i DEL E nedenfor. Ellers åpner du alltid full URL med
`index.html`.

```bash
aws --profile default s3 cp \
  ./tesla-dash.html \
  s3://$BUCKET/$WEBROOT/MyTesla/index.html \
  --content-type "text/html; charset=utf-8" \
  --cache-control "public, max-age=300"
```

Serves at: `https://<your-domain.tld>/MyTesla/index.html`

Cache 5 min mens vi utvikler — vi øker dette senere med versjonering i URL.

---

## DEL E — CloudFront

> ✅ **`<your-s3-bucket>` er allerede koblet til CloudFront-distribusjonen for
> `<your-domain.tld>` med ACM-sertifikat aktivt.** Det betyr at origin, OAC,
> bucket-policy og default-behavior **allerede eksisterer** — du trenger
> kun å laste opp filer (DEL D) og deretter eventuelt cache-invalidate.

Det som *kan* trengs avhengig av hvordan eksisterende behavior er satt opp:

### E1. (Valgfritt) CloudFront Function for subpath → index.html

Kun nødvendig hvis du vil at `https://<your-domain.tld>/MyTesla/` (uten `index.html`)
skal funke. Hvis du alltid taster full URL i Tesla-browseren, hopp over.

Lag `/tmp/index-rewrite.js`:

```javascript
function handler(event) {
    var request = event.request;
    var uri = request.uri;
    if (uri.endsWith('/'))      request.uri = uri + 'index.html';
    else if (!uri.includes('.')) request.uri = uri + '/index.html';
    return request;
}
```

Opprett + publiser:

```bash
aws --profile default cloudfront create-function \
  --name mytesla-index-rewrite \
  --function-config Comment="Rewrite /MyTesla/* to index.html",Runtime=cloudfront-js-2.0 \
  --function-code fileb:///tmp/index-rewrite.js

# Noter ETag fra respons → FN_ETAG
aws --profile default cloudfront publish-function \
  --name mytesla-index-rewrite \
  --if-match "$FN_ETAG"
```

Knytt funksjonen til en behavior som matcher `/MyTesla/*` (viewer-request).
Hvis default-behavior allerede dekker pathene, lag en ny mer-spesifikk behavior
for `/MyTesla/*` med samme origin og legg til `FunctionAssociations`.

### E2. Cache-invalidation etter deploy

```bash
aws --profile default cloudfront create-invalidation \
  --distribution-id <DIST_ID> \
  --paths "/MyTesla/*" "/.well-known/*"
```

Bruk sparsomt — første 1000/måned er gratis, deretter ~$0.005/path.

> 📌 Hvis verifiseringen i DEL F gir 404 selv om filene er lastet opp, kan
> det være at default-behavior ikke matcher disse pathene, eller at det finnes
> en mer-spesifikk behavior foran som peker et annet sted. Da må du legge til
> behaviors for `/MyTesla/*` og `/.well-known/*` med `<your-s3-bucket>` som origin.
> Den fulle prosedyren ligger i git-historikken hvis du trenger den tilbake.

---

## DEL F — Verifiser

Etter at CloudFront-deployen er ferdig (status `Deployed`):

```bash
# 1. Public key må returnere 200 og PEM-innhold
curl -i https://<your-domain.tld>/.well-known/appspecific/com.tesla.3p.public-key.pem
# Forventet: HTTP/2 200, Content-Type pem, body starter med -----BEGIN PUBLIC KEY-----

# 2. Frontend må returnere 200 og HTML
curl -i https://<your-domain.tld>/MyTesla/
# Forventet: HTTP/2 200, Content-Type text/html, body med <title>Tesla Dash...
```

Hvis 403: bucket-policy eller OAC ikke riktig satt opp.
Hvis 404 fra S3: filen er ikke lastet opp på riktig path.
Hvis 404 fra CloudFront uten S3-error: behavior-pattern matcher ikke.

---

## DEL G — Tesla developer-konto + app

### G1. Registrer utviklerkonto

Gå til <https://developer.tesla.com> → "Get Started" → logg inn med samme
Tesla-konto som bilen er knyttet til.

### G2. Opprett app

I developer console → "Create app":

| Felt | Verdi |
|---|---|
| App name | Tesla Dash |
| Description | Personal dashboard for telemetry, eco-scoring, charging optimization |
| Allowed Origin (Domain) | `<your-domain.tld>` |
| Allowed Redirect URI | `https://<your-domain.tld>/MyTesla/oauth-callback` |
| Allowed Returned URLs | (samme som over) |
| Scopes | `openid`, `offline_access`, `vehicle_device_data` |

Etter opprettelse får du:
- `CLIENT_ID` = ____________________
- `CLIENT_SECRET` = ____________________

**Lagre CLIENT_SECRET** i AWS Secrets Manager (vi bruker den senere fra backend):

```bash
aws --profile default secretsmanager create-secret \
  --name mytesla/client-secret \
  --description "Tesla Fleet API client secret for MyTesla MVP" \
  --secret-string "<CLIENT_SECRET>"
```

### G3. Partner-registrering

Dette koblet din app til offentlig nøkkel. Tesla validerer at de finner
keyen på `.well-known`-pathen:

```bash
# 1. Hent partner-token (client_credentials grant)
PARTNER_TOKEN=$(curl -s -X POST https://auth.tesla.com/oauth2/v3/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=client_credentials" \
  -d "client_id=<CLIENT_ID>" \
  -d "client_secret=<CLIENT_SECRET>" \
  -d "scope=openid vehicle_device_data" \
  -d "audience=https://fleet-api.prd.eu.vn.cloud.tesla.com" \
  | jq -r '.access_token')

echo "Token: $PARTNER_TOKEN" | head -c 40

# 2. Registrer som partner (Tesla validerer .well-known nå)
curl -X POST https://fleet-api.prd.eu.vn.cloud.tesla.com/api/1/partner_accounts \
  -H "Authorization: Bearer $PARTNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "domain": "<your-domain.tld>" }'
```

Forventet respons: 200 OK med partner-info.
Hvis 412 / "public key not found": Tesla finner ikke PEM-en. Gjenbekreft URL-en
manuelt med curl, sjekk Content-Type og at den er nådd via HTTPS.

---

## DEL H — Manuell OAuth-test (uten backend)

Test at du faktisk kan logge inn og hente bil-listen, før vi bygger backend.

### H1. Bygg autorisasjons-URL

```
https://auth.tesla.com/oauth2/v3/authorize?
  response_type=code
  &client_id=<CLIENT_ID>
  &redirect_uri=https%3A%2F%2F<your-domain.tld>%2FMyTesla%2Foauth-callback
  &scope=openid+offline_access+vehicle_device_data
  &state=test123
```

Åpne i nettleser, logg inn, samtykk. Etter redirect er du på en 404-side
(siden vi ikke har en handler ennå) — men URL-en inneholder `?code=...` som
du trenger.

### H2. Bytt code mot tokens

```bash
CODE="<code fra URL-en>"

curl -X POST https://auth.tesla.com/oauth2/v3/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=authorization_code" \
  -d "client_id=<CLIENT_ID>" \
  -d "client_secret=<CLIENT_SECRET>" \
  -d "code=$CODE" \
  -d "audience=https://fleet-api.prd.eu.vn.cloud.tesla.com" \
  -d "redirect_uri=https://<your-domain.tld>/MyTesla/oauth-callback"
```

Returnerer `access_token`, `refresh_token`, `id_token`, `expires_in`.

### H3. Hent bil-listen

```bash
ACCESS=<access_token fra forrige>

curl https://fleet-api.prd.eu.vn.cloud.tesla.com/api/1/vehicles \
  -H "Authorization: Bearer $ACCESS"
```

Forventet: JSON med din 2017 Model X. Noter `id` (Tesla vehicle_id) — det er
`vid` vi bruker i resten av systemet.

### H4. Sniff status én gang (uten å vekke bilen)

```bash
VID=<id fra forrige>

curl https://fleet-api.prd.eu.vn.cloud.tesla.com/api/1/vehicles/$VID \
  -H "Authorization: Bearer $ACCESS"
```

Returnerer state (online/asleep/offline) og litt metadata. **Ikke kjør
`/vehicle_data`** ennå — det vekker bilen og koster wake-cost.

---

## DEL I — Når dette virker

Du har nå:
- ✅ Frontend-prototype tilgjengelig på `<your-domain.tld>/MyTesla/`
- ✅ Public key validert av Tesla
- ✅ OAuth-tokens for din konto
- ✅ Bekreftet at Fleet API svarer for din bil

Neste milepæl: **bygg backend** som tar over OAuth-callback (DEL H1's
`/oauth-callback` blir en ekte handler), abonnerer på Fleet Telemetry
WebSocket, og pusher live-data til frontend over WS.

Det er en separat dag eller to med arbeid og dekkes i sin egen `backend-setup.md`
når vi er der.

---

## Vedlegg: feilsøking

| Symptom | Sjekk |
|---|---|
| 403 på `.well-known`-curl | Bucket policy + OAC config riktig? Bucket public-access-block hindrer ikke CF? |
| 404 på `.well-known`-curl | Filen lastet opp riktig path? `aws s3 ls s3://$BUCKET/.well-known/appspecific/` |
| 412 fra partner_accounts | Tesla får ikke fetched PEM. Test fra annen ip: `curl -A 'Tesla/1.0' https://<your-domain.tld>/.well-known/...` |
| OAuth `invalid_redirect_uri` | Redirect URI må matche **eksakt** med det registrert i developer console |
| OAuth `invalid_client` | Client ID eller secret feil — eller du henter token fra feil region (US vs EU) |
| Fleet API 401 | Token utløpt? `expires_in` er typisk 8 timer. Bruk refresh_token |
| Fleet API 404 på vid | VID copy-paste-feil, eller bilen er ikke på din Tesla-konto |
