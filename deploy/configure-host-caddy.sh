#!/usr/bin/env bash
set -Eeuo pipefail

DOMAIN="${1:-}"
CADDYFILE="/etc/caddy/Caddyfile"
CONF_DIR="/etc/caddy/conf.d"
SITE_FILE="$CONF_DIR/chitohear-music.caddy"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root: bash deploy/configure-host-caddy.sh music.example.com" >&2
  exit 1
fi
if [[ -z "$DOMAIN" || ! "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ || "$DOMAIN" != *.* || "$DOMAIN" == *..* ]]; then
  echo "Provide a dedicated DNS hostname, e.g. music.chitoproject.ir" >&2
  exit 1
fi
if ! command -v caddy >/dev/null 2>&1 || [[ ! -f "$CADDYFILE" || ! -d "$CONF_DIR" ]]; then
  echo "The existing host Caddy and /etc/caddy/conf.d directory are required." >&2
  exit 1
fi
if ! grep -Fq 'import /etc/caddy/conf.d/*.caddy' "$CADDYFILE"; then
  echo "The main Caddyfile does not import /etc/caddy/conf.d/*.caddy; refusing to change it." >&2
  exit 1
fi
if ! systemctl is-active --quiet caddy; then
  echo "The existing Caddy service is not active; refusing to change it." >&2
  exit 1
fi
if ! ss -H -ltn 'sport = :9443' | grep -q .; then
  echo "Caddy is not listening on port 9443; inspect the existing proxy before proceeding." >&2
  exit 1
fi
if grep -R -Fq "$DOMAIN" "$CONF_DIR" --include='*.caddy'; then
  echo "A Caddy site for $DOMAIN already exists in $CONF_DIR. Inspect it manually; no changes made." >&2
  exit 1
fi
if [[ -e "$SITE_FILE" ]]; then
  echo "$SITE_FILE already exists; refusing to overwrite it." >&2
  exit 1
fi
if ! getent ahostsv4 "$DOMAIN" >/dev/null; then
  echo "DNS for $DOMAIN does not resolve yet. Create its A record and retry." >&2
  exit 1
fi
if ! curl --max-time 5 -fsS http://127.0.0.1:8088/api/health >/dev/null; then
  echo "Chitohear is not responding on 127.0.0.1:8088. Deploy it first." >&2
  exit 1
fi

TMP_FILE="$(mktemp "$CONF_DIR/.chitohear-music.XXXXXX")"
cleanup() { rm -f "$TMP_FILE"; }
trap cleanup EXIT

cat > "$TMP_FILE" <<EOF
http://$DOMAIN {
    redir https://$DOMAIN:9443{uri} 308
}

https://$DOMAIN:9443 {
    tls {
        issuer acme {
            disable_tlsalpn_challenge
        }
    }

    encode zstd gzip
    reverse_proxy 127.0.0.1:8088
}
EOF

install -m 0644 "$TMP_FILE" "$SITE_FILE"

if ! caddy validate --config "$CADDYFILE" --adapter caddyfile; then
  rm -f "$SITE_FILE"
  echo "Caddy validation failed. The new Chitohear site file was removed." >&2
  exit 1
fi

if ! systemctl reload caddy; then
  rm -f "$SITE_FILE"
  systemctl reload caddy || true
  echo "Caddy reload failed. The new Chitohear site file was removed; existing sites were not intentionally changed." >&2
  exit 1
fi

echo "Chitohear route added: https://$DOMAIN:9443"
echo "HTTP redirects to HTTPS on port 9443."
echo "Caddy config: $SITE_FILE"
echo "Xray on port 443 was not changed."
