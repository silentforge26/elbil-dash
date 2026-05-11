#!/bin/bash
# panic-shutdown.sh — øyeblikkelig isolering av Tesla Dashboard ved kompromittering.
# Kjøres fra Mac. Krever AWS CLI (profil "default") + SSH-tilgang til Lightsail.
# Reversibel: panic-recovery.sh bringer alt tilbake (krever re-OAuth med Tesla).
#
# Hva den gjør (i rekkefølge — fortsetter selv om enkeltsteg feiler):
#  1. Revokerer Tesla OAuth refresh-token (bilen kan ikke lenger motta kommandoer)
#  2. Sletter tokens.json på Lightsail (defense-in-depth)
#  3. Stopper alle backend-tjenester (tesla-backend, tesla-http-proxy, fleet-telemetry)
#  4. Roterer COOKIE_SECRET + ORIGIN_SECRET i SSM (alle eksisterende sessions/CloudFront-tilgang dør)
#  5. Stopper hele Lightsail-instansen
#
# Restore-sti: panic-recovery.sh

set +e

# Konfigurasjon lastes fra backendconfig.json i repo-root.
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BE_CONFIG="$REPO_ROOT/backendconfig.json"
INSTANCE_NAME=$(jq -r '.aws.lightsail.service_name | rtrimstr(".service")' "$BE_CONFIG")
INSTANCE_IP=$(jq -r '.aws.lightsail.instance_ip' "$BE_CONFIG")
SSH_KEY=$(jq -r '.aws.lightsail.ssh_key_path' "$BE_CONFIG" | sed "s|^~|$HOME|")
AWS_PROFILE=$(jq -r '.aws.profile' "$BE_CONFIG")
REGION=$(jq -r '.aws.region' "$BE_CONFIG")

echo ""
echo "🚨  PANIC SHUTDOWN — Tesla Dashboard"
echo "================================================="
echo ""

# 1) Hent og revoker Tesla OAuth-token
echo "[1/5] Revokerer Tesla OAuth refresh-token…"
TOKEN=$(ssh -o ConnectTimeout=5 -o StrictHostKeyChecking=no -i "$SSH_KEY" ubuntu@$INSTANCE_IP \
  "sudo cat /var/lib/tesla-backend/tokens.json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get(\"refresh_token\",\"\"))'" 2>/dev/null)

if [ -n "$TOKEN" ] && [ ${#TOKEN} -gt 20 ]; then
  RESP=$(curl -s -o /dev/null -w "%{http_code}" -X POST https://auth.tesla.com/oauth2/v3/revoke \
    -d "token=$TOKEN" -d "token_type_hint=refresh_token")
  echo "      → Tesla revoke endpoint returnerte HTTP $RESP"
else
  echo "      ⚠ Kunne ikke hente token (instans nede / SSH blokkert?). Hopper over."
fi

# 2) Slett tokens.json
echo "[2/5] Sletter tokens.json på instansen…"
ssh -o ConnectTimeout=5 -i "$SSH_KEY" ubuntu@$INSTANCE_IP \
  "sudo rm -f /var/lib/tesla-backend/tokens.json && echo '      → slettet'" 2>/dev/null \
  || echo "      ⚠ kunne ikke slette (manuell sjekk anbefalt)"

# 3) Stopp alle systemd-services
echo "[3/5] Stopper backend-tjenester (tesla-backend, tesla-http-proxy, fleet-telemetry)…"
ssh -o ConnectTimeout=5 -i "$SSH_KEY" ubuntu@$INSTANCE_IP \
  "sudo systemctl stop tesla-backend tesla-http-proxy fleet-telemetry 2>&1; sudo systemctl is-active tesla-backend" 2>&1 \
  | head -3

# 4) Roter SSM-secrets — invaliderer alle eksisterende sessions + CloudFront-origin-tilgang
echo "[4/5] Roterer COOKIE_SECRET + ORIGIN_SECRET i SSM…"
NEW_COOKIE=$(openssl rand -base64 48 | tr -d '\n')
NEW_ORIGIN=$(openssl rand -base64 48 | tr -d '\n')
aws --profile "$AWS_PROFILE" --region "$REGION" ssm put-parameter \
  --name "/mytesla/cookie-secret" --value "$NEW_COOKIE" --type SecureString --overwrite \
  --query 'Version' --output text 2>&1 | sed 's/^/      cookie-secret v/'
aws --profile "$AWS_PROFILE" --region "$REGION" ssm put-parameter \
  --name "/mytesla/origin-secret" --value "$NEW_ORIGIN" --type SecureString --overwrite \
  --query 'Version' --output text 2>&1 | sed 's/^/      origin-secret v/'

# 5) Stopp Lightsail-instansen
echo "[5/5] Stopper Lightsail-instansen ($INSTANCE_NAME)…"
aws --profile "$AWS_PROFILE" --region "$REGION" lightsail stop-instance \
  --instance-name "$INSTANCE_NAME" --query 'operations[0].status' --output text 2>&1 \
  | sed 's/^/      → /'

echo ""
echo "================================================="
echo "✅  Shutdown fullført."
echo ""
echo "Tilstand:"
echo "  • Tesla-bilen mottar IKKE flere kommandoer (token revokert)"
echo "  • Backend er offline (instans stoppet)"
echo "  • Alle session-cookies invalidert (rotert COOKIE_SECRET)"
echo "  • CloudFront kan ikke nå backend (rotert ORIGIN_SECRET)"
echo "  • Frontend HTML på CloudFront/S3 er fortsatt tilgjengelig (statisk, ufarlig uten backend)"
echo ""
echo "For å bringe tilbake:"
echo "  bash $(dirname "$0")/panic-recovery.sh"
echo ""
