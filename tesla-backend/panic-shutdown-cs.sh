#!/bin/bash
# panic-shutdown-cs.sh — kjøres fra AWS CloudShell (<your-aws-region>).
# Bruker KUN AWS-API-er — ingen SSH-nøkkel kreves. Lagrer til ~/panic.sh i CloudShell.
#
# Effekter (alle reverserbare via panic-recovery.sh):
#   • Stopper Lightsail-instansen tesla-backend (alle prosesser dør)
#   • Roterer COOKIE_SECRET + ORIGIN_SECRET i SSM (alle sessions invalidert)
#   • Logger handlingen til CloudWatch
#
# NB: Tesla OAuth-token blir IKKE eksplisitt revokert (krever lese tokens.json
# fra instansen). Men når instansen er stoppet kan ingen bruke token-en uansett.
# Hvis du senere mistenker token-tyveri: kjør kun token-revoke fra Mac etterpå.

set +e
INSTANCE="tesla-backend"
REGION="<your-aws-region>"

echo ""
echo "🚨  PANIC SHUTDOWN — Tesla Dashboard"
echo "    (CloudShell-modus, kun AWS-API-er)"
echo "================================================="
echo ""

# 1) Stopp Lightsail-instansen
echo "[1/3] Stopper Lightsail-instans '$INSTANCE'…"
aws --region "$REGION" lightsail stop-instance \
  --instance-name "$INSTANCE" \
  --query 'operations[0].{Status:status,At:createdAt}' --output table 2>&1

# 2) Roter COOKIE_SECRET — alle sessions ugyldige ved neste backend-restart
echo "[2/3] Roterer COOKIE_SECRET i SSM…"
aws --region "$REGION" ssm put-parameter \
  --name "/mytesla/cookie-secret" \
  --value "$(openssl rand -base64 48 | tr -d '\n')" \
  --type SecureString --overwrite \
  --query 'Version' --output text 2>&1 | sed 's/^/      → ny versjon: /'

# 3) Roter ORIGIN_SECRET — CloudFront kan ikke nå backend før du oppdaterer custom-header
echo "[3/3] Roterer ORIGIN_SECRET i SSM…"
aws --region "$REGION" ssm put-parameter \
  --name "/mytesla/origin-secret" \
  --value "$(openssl rand -base64 48 | tr -d '\n')" \
  --type SecureString --overwrite \
  --query 'Version' --output text 2>&1 | sed 's/^/      → ny versjon: /'

# Logg til CloudWatch (samme region) for revisjons-spor
LOG_GROUP="/elbil/panic-events"
aws --region "$REGION" logs create-log-group --log-group-name "$LOG_GROUP" 2>/dev/null
aws --region "$REGION" logs create-log-stream --log-group-name "$LOG_GROUP" --log-stream-name "shutdown" 2>/dev/null
aws --region "$REGION" logs put-log-events \
  --log-group-name "$LOG_GROUP" \
  --log-stream-name "shutdown" \
  --log-events "[{\"timestamp\":$(date +%s%3N),\"message\":\"PANIC SHUTDOWN triggered by IAM-bruker $(aws sts get-caller-identity --query Arn --output text 2>/dev/null) fra CloudShell\"}]" \
  >/dev/null 2>&1

echo ""
echo "================================================="
echo "✅  Shutdown fullført."
echo ""
echo "Tilstand:"
echo "  • Lightsail-instansen stoppet (Tesla-bilen mottar ingen kommandoer)"
echo "  • SSM-secrets rotert (sessions + CloudFront-tilgang invalidert)"
echo "  • Hendelse logget til CloudWatch /elbil/panic-events"
echo ""
echo "For å bringe tilbake: bash ~/panic-recovery.sh (kjøres fra Mac eller CloudShell)"
echo ""
