#!/bin/bash
# Daglig pg_dump av Tesla-DB. Roterer eldste backup-er etter 7 dager.
# DB-creds kommer via systemd EnvironmentFile=/etc/tesla-backend/.env.
set -euo pipefail

BACKUP_DIR=/var/lib/tesla-backend/db-backups
mkdir -p "$BACKUP_DIR"

FILE="$BACKUP_DIR/tesla-$(date +%Y-%m-%d).sql.gz"
PGPASSWORD="$DB_PASSWORD" pg_dump \
  -h "$DB_HOST" -U "$DB_USER" -d "$DB_NAME" \
  --no-owner --no-acl \
  | gzip -9 > "$FILE.tmp"
mv "$FILE.tmp" "$FILE"

# Slett dump-filer eldre enn 7 dager
find "$BACKUP_DIR" -name "tesla-*.sql.gz" -mtime +7 -delete

# Logg oppsummering
SIZE=$(stat -c%s "$FILE")
echo "db-backup: ok at $(date -u +%FT%TZ), file=$FILE, size=$SIZE bytes"
