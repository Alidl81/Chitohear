#!/usr/bin/env bash
set -Eeuo pipefail

DOMAIN="${1:-}"
CADDYFILE="/etc/caddy/Caddyfile"
if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root: sudo bash deploy/configure-host-caddy.sh music.example.com" >&2
  exit 1
fi
if [[ -z "$DOMAIN" || ! "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ || "$DOMAIN" != *.* || "$DOMAIN" == *..* ]]; then
  echo "Provide a dedicated DNS hostname, e.g. music.chitoproject.ir" >&2
  exit 1
fi
if ! command -v caddy >/dev/null 2>&1 || [[ ! -f "$CADDYFILE" ]]; then
  echo "An existing host Caddy installation and /etc/caddy/Caddyfile are required." >&2
  exit 1
fi
if ! systemctl is-active --quiet caddy; then
  echo "The existing Caddy service is not active; refusing to change its configuration." >&2
  exit 1
fi
if grep -Fq "$DOMAIN {" "$CADDYFILE"; then
  echo "A Caddy site block for $DOMAIN already exists. Inspect it manually; no changes made." >&2
  exit 1
fi
if ! curl -fsS http://127.0.0.1:8088/api/health >/dev/null; then
  echo "Chitohear is not responding on 127.0.0.1:8088. Deploy it first." >&2
  exit 1
fi

BACKUP="$CADDYFILE.chitohear-backup-$(date +%Y%m%d%H%M%S)"
cp -a "$CADDYFILE" "$BACKUP"
cat >> "$CADDYFILE" <<EOF

$DOMAIN {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8088
}
EOF

if ! caddy validate --config "$CADDYFILE" --adapter caddyfile; then
  cp -a "$BACKUP" "$CADDYFILE"
  echo "Caddy validation failed. Original configuration restored from $BACKUP." >&2
  exit 1
fi
if ! systemctl reload caddy; then
  cp -a "$BACKUP" "$CADDYFILE"
  systemctl reload caddy || true
  echo "Caddy reload failed. Original configuration restored from $BACKUP." >&2
  exit 1
fi

echo "Caddy now proxies https://$DOMAIN to Chitohear at 127.0.0.1:8088."
echo "Backup: $BACKUP"
