#!/bin/bash
# panic-recovery.sh — bringe Tesla Dashboard tilbake online etter panic-shutdown.
# KRAV: undersøk hvorfor du måtte panic-shutdown FØR du kjører dette.
#
# Hva den gjør:
#  1. Starter Lightsail-instansen
#  2. Oppdaterer CloudFront med ny origin-secret (slik at edge → backend fungerer igjen)
#  3. Restarter backend-tjenester (de plukker nye SSM-secrets ved oppstart)
#  4. Påminner deg om å gjøre Tesla OAuth-flow på nytt (tokens.json er slettet)

set +e

# Konfigurasjon lastes fra backendconfig.json i repo-root.
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BE_CONFIG="$REPO_ROOT/backendconfig.json"
INSTANCE_NAME=$(jq -r '.aws.lightsail.service_name | rtrimstr(".service")' "$BE_CONFIG")
INSTANCE_IP=$(jq -r '.aws.lightsail.instance_ip' "$BE_CONFIG")
SSH_KEY=$(jq -r '.aws.lightsail.ssh_key_path' "$BE_CONFIG" | sed "s|^~|$HOME|")
AWS_PROFILE=$(jq -r '.aws.profile' "$BE_CONFIG")
REGION=$(jq -r '.aws.region' "$BE_CONFIG")
DIST_ID=$(jq -r '.aws.cloudfront.distribution_id' "$BE_CONFIG")

echo ""
echo "🔧  RECOVERY — Tesla Dashboard"
echo "================================================="
echo ""

# Bekreftelse — krever at du har undersøkt situasjonen
read "ANSWER?Har du undersøkt hva som forårsaket panic-shutdown og fjernet trusselen? (ja/nei) "
if [ "$ANSWER" != "ja" ]; then
  echo "Avbryter. Kjør først undersøkelse + clean-up."
  exit 1
fi

# 1) Start instans
echo "[1/4] Starter Lightsail-instansen…"
aws --profile "$AWS_PROFILE" --region "$REGION" lightsail start-instance \
  --instance-name "$INSTANCE_NAME" --query 'operations[0].status' --output text
echo "      Venter på SSH-tilgjengelighet…"
until ssh -o ConnectTimeout=3 -o StrictHostKeyChecking=no -i "$SSH_KEY" ubuntu@$INSTANCE_IP "true" 2>/dev/null; do
  sleep 4
done
echo "      → SSH oppe"

# 2) Oppdater CloudFront med ny origin-secret
echo "[2/4] Oppdaterer CloudFront origin custom-header med ny ORIGIN_SECRET…"
NEW_ORIGIN=$(aws --profile "$AWS_PROFILE" --region "$REGION" ssm get-parameter \
  --name "/mytesla/origin-secret" --with-decryption --query 'Parameter.Value' --output text)
ETAG=$(aws --profile "$AWS_PROFILE" cloudfront get-distribution-config --id "$DIST_ID" --query 'ETag' --output text)
aws --profile "$AWS_PROFILE" cloudfront get-distribution-config --id "$DIST_ID" \
  | jq --arg s "$NEW_ORIGIN" '.DistributionConfig.Origins.Items |= map(
      if .Id == "tesla-backend" then
        .CustomHeaders.Items |= map(if .HeaderName == "X-Origin-Secret" then .HeaderValue = $s else . end)
      else . end) | .DistributionConfig' > /tmp/cf-recovery.json
aws --profile "$AWS_PROFILE" cloudfront update-distribution \
  --id "$DIST_ID" --if-match "$ETAG" \
  --distribution-config "$(cat /tmp/cf-recovery.json)" \
  --query 'Distribution.Status' --output text

# 3) Restart backend-tjenester (plukker ny COOKIE_SECRET + ORIGIN_SECRET fra SSM)
echo "[3/4] Restarter backend-tjenester…"
ssh -i "$SSH_KEY" ubuntu@$INSTANCE_IP \
  "sudo systemctl restart fleet-telemetry tesla-http-proxy tesla-backend && sudo systemctl is-active tesla-backend" 2>&1

# 4) Re-OAuth påminnelse
echo ""
echo "[4/4] ⚠ Tesla OAuth-tokens er slettet — du må logge inn på nytt:"
echo "      1. Åpne https://<your-domain.tld>/ELBil/ i incognito-vindu"
echo "      2. PIN-login → klikk Tesla-logg-inn-knappen"
echo "      3. Aksepter scopes på developer.tesla.com → callback restorerer tokens.json"

echo ""
echo "================================================="
echo "✅  Recovery startet. CloudFront-deploy tar 5-10 min."
echo ""
echo "Verifiser:"
echo "  curl -sI https://<your-domain.tld>/ELBil/api/me   → bør returnere HTTP 401 (gyldig backend uten session)"
echo ""
