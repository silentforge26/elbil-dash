#!/bin/bash
# deploy-frontend.sh — to-side-deploy:
#   login.html → S3 (public, /ELBil/index.html)
#   dashboard.html → backend (auth-gated, /opt/tesla-backend/static/)
#   sw.js → S3 (samme som før)
# Krever: npx, AWS CLI, jq, scp.
set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOGIN_SRC="$REPO_ROOT/tesla-dash-login.html"
DASH_SRC="$REPO_ROOT/tesla-dash.html"
SW_SRC="$REPO_ROOT/sw.js"
FE_CONFIG="$REPO_ROOT/frontendconfig.json"
BE_CONFIG="$REPO_ROOT/backendconfig.json"

BUCKET=$(jq -r '.aws.s3.bucket' "$BE_CONFIG")
PREFIX=$(jq -r '.aws.s3.frontend_prefix' "$BE_CONFIG")
DIST_ID=$(jq -r '.aws.cloudfront.distribution_id' "$BE_CONFIG")
INV_PATH=$(jq -r '.aws.cloudfront.invalidation_path' "$BE_CONFIG")
AWS_PROFILE=$(jq -r '.aws.profile' "$BE_CONFIG")
LIGHTSAIL_IP=$(jq -r '.aws.lightsail.instance_ip' "$BE_CONFIG")
SSH_KEY=$(jq -r '.aws.lightsail.ssh_key_path' "$BE_CONFIG" | sed "s|^~|$HOME|")

TS=$(date +%Y%m%d-%H%M%S)
TMP_LOGIN=$(mktemp -t elbil-login.XXXXXX)
TMP_DASH=$(mktemp -t elbil-dash.XXXXXX)
TMP_DASH_RAW=$(mktemp -t elbil-dash-raw.XXXXXX)
TMP_SW=$(mktemp -t elbil-sw.XXXXXX)

FE_CONFIG_COMPACT=$(jq -c . "$FE_CONFIG")

echo "🔨  Minifiserer login-siden"
npx --yes html-minifier-terser@7.2.0 \
  --collapse-whitespace --remove-comments \
  --minify-js true --minify-css true --keep-closing-slash \
  -o "$TMP_LOGIN" "$LOGIN_SRC" 2>&1 | tail -1
LOGIN_SIZE=$(stat -f%z "$TMP_LOGIN")
echo "   login = $LOGIN_SIZE bytes"

echo ""
echo "💉  Injiserer frontend-config i dashboard"
node -e "
  const fs = require('fs');
  const html = fs.readFileSync('$DASH_SRC', 'utf8');
  const config = $FE_CONFIG_COMPACT;
  const out = html.replace(/__FRONTEND_CONFIG__/g, JSON.stringify(config));
  fs.writeFileSync('$TMP_DASH_RAW', out);
"

echo "🔨  Minifiserer dashboard"
DASH_SRC_SIZE=$(stat -f%z "$TMP_DASH_RAW")
npx --yes html-minifier-terser@7.2.0 \
  --collapse-whitespace --remove-comments \
  --minify-js true --minify-css true --keep-closing-slash \
  -o "$TMP_DASH" "$TMP_DASH_RAW"
DASH_SIZE=$(stat -f%z "$TMP_DASH")
echo "   dashboard = $DASH_SRC_SIZE → $DASH_SIZE bytes"

echo ""
echo "💉  Bygger sw.js med injiserte CDN-hosts"
node -e "
  const fs = require('fs');
  const cfg = $FE_CONFIG_COMPACT;
  const hosts = [
    new URL(cfg.external.leaflet_unpkg).host,
    'tile.openstreetmap.org',
    new URL(cfg.external.fotoboks_cdn).host,
  ];
  let sw = fs.readFileSync('$SW_SRC', 'utf8');
  sw = sw.replace(/__BUILD_TIMESTAMP__/g, '$TS');
  sw = sw.replace(/__API_BASE__/g, cfg.paths.api_base);
  sw = sw.replace(/__OAUTH_BASE__/g, cfg.paths.oauth_begin.replace(/-begin\$/, '-'));
  sw = sw.replace(/__CACHED_CDN_HOSTS__/g, JSON.stringify(hosts));
  fs.writeFileSync('$TMP_SW', sw);
"

echo ""
echo "📤  Laster opp login som index.html → s3://$BUCKET/$PREFIX/"
aws --profile "$AWS_PROFILE" s3 cp "$TMP_LOGIN" "s3://$BUCKET/$PREFIX/index.html" \
  --content-type "text/html; charset=utf-8" \
  --cache-control "max-age=300" \
  --metadata-directive REPLACE 2>&1 | tail -1

echo "📤  Laster opp sw.js"
aws --profile "$AWS_PROFILE" s3 cp "$TMP_SW" "s3://$BUCKET/$PREFIX/sw.js" \
  --content-type "application/javascript; charset=utf-8" \
  --cache-control "max-age=0, must-revalidate" \
  --metadata-directive REPLACE 2>&1 | tail -1

echo "📤  Laster opp Ogar.svg"
aws --profile "$AWS_PROFILE" s3 cp "$REPO_ROOT/Ogar.svg" "s3://$BUCKET/$PREFIX/Ogar.svg" \
  --content-type "image/svg+xml" \
  --cache-control "max-age=86400" \
  --metadata-directive REPLACE 2>&1 | tail -1

echo ""
echo "📤  Laster opp dashboard.html til Lightsail (auth-gated)"
ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no ubuntu@"$LIGHTSAIL_IP" 'sudo mkdir -p /opt/tesla-backend/static && sudo chown ubuntu:ubuntu /opt/tesla-backend/static' 2>&1
scp -i "$SSH_KEY" -o StrictHostKeyChecking=no "$TMP_DASH" ubuntu@"$LIGHTSAIL_IP":/opt/tesla-backend/static/dashboard.html 2>&1 | tail -1
echo "   dashboard.html plassert i /opt/tesla-backend/static/"

echo ""
echo "♻️   Invaliderer CloudFront $INV_PATH"
aws --profile "$AWS_PROFILE" cloudfront create-invalidation \
  --distribution-id "$DIST_ID" \
  --paths "$INV_PATH" \
  --query 'Invalidation.Id' --output text

rm -f "$TMP_LOGIN" "$TMP_DASH" "$TMP_DASH_RAW" "$TMP_SW"
echo "✅  Ferdig"
