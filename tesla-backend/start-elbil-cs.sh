#!/bin/bash
# start-elbil-cs.sh — kjøres fra AWS CloudShell (<your-aws-region>).
# Inverse av panic.sh: starter Lightsail-instansen og verifiserer at backend kommer opp.
# Bruker KUN AWS-API-er — ingen SSH-nøkkel kreves.

set +e
INSTANCE="tesla-backend"
REGION="<your-aws-region>"

echo ""
echo "🔧  START — Tesla Dashboard"
echo "================================================="
echo ""

# 0) Sjekk gjeldende status
STATE=$(aws --region "$REGION" lightsail get-instance-state \
  --instance-name "$INSTANCE" --query 'state.name' --output text 2>/dev/null)
echo "Gjeldende tilstand: $STATE"

if [ "$STATE" = "running" ]; then
  echo "Instansen er allerede oppe. Ingenting å gjøre."
  echo ""
  echo "Verifiser:"
  echo "  curl -sI https://<your-domain.tld>/ELBil/api/me"
  exit 0
fi

# 1) Start Lightsail-instansen
echo "[1/3] Starter Lightsail-instans '$INSTANCE'…"
aws --region "$REGION" lightsail start-instance \
  --instance-name "$INSTANCE" \
  --query 'operations[0].{Status:status,At:createdAt}' --output table 2>&1

# 2) Vent på at instansen er running
echo "[2/3] Venter på 'running'-tilstand…"
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  sleep 4
  STATE=$(aws --region "$REGION" lightsail get-instance-state \
    --instance-name "$INSTANCE" --query 'state.name' --output text 2>/dev/null)
  echo "      ($i × 4s) state=$STATE"
  [ "$STATE" = "running" ] && break
done

# 3) Verifiser at backend svarer på HTTPS
echo "[3/3] Verifiserer at backend svarer (kan ta 30-60 s etter 'running')…"
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 6
  HTTP=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 https://<your-domain.tld>/ELBil/api/me)
  echo "      ($i × 6s) HTTP $HTTP"
  if [ "$HTTP" = "401" ] || [ "$HTTP" = "200" ]; then
    echo "      → backend svarer."
    break
  fi
done

# Logg event til CloudWatch
LOG_GROUP="/elbil/panic-events"
aws --region "$REGION" logs create-log-stream \
  --log-group-name "$LOG_GROUP" --log-stream-name "start" 2>/dev/null
aws --region "$REGION" logs put-log-events \
  --log-group-name "$LOG_GROUP" \
  --log-stream-name "start" \
  --log-events "[{\"timestamp\":$(date +%s%3N),\"message\":\"START triggered by IAM-bruker $(aws sts get-caller-identity --query Arn --output text 2>/dev/null) fra CloudShell\"}]" \
  >/dev/null 2>&1

echo ""
echo "================================================="
echo "✅  Start fullført."
echo ""
echo "Tilstand:"
echo "  • Lightsail-instansen kjører"
echo "  • systemd-tjenestene (tesla-backend, http-proxy, fleet-telemetry) auto-starter ved boot"
echo "  • Tesla-tokens.json er bevart hvis du IKKE slettet den under panic"
echo ""
echo "Hvis Tesla-tokens var slettet: gå til https://<your-domain.tld>/ELBil/ og re-OAuth"
echo ""
