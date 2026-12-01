#!/usr/bin/env bash
set -Eeuo pipefail

REPO="https://github.com/Alidl81/Chitohear.git"
APP_DIR="/opt/chitohear"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run this installer as root: sudo bash install-vps.sh"
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  apt-get update
  apt-get install -y ca-certificates curl git openssl iproute2 docker.io docker-compose-v2
  systemctl enable --now docker
else
  apt-get update
  apt-get install -y git openssl curl ca-certificates iproute2
fi

if ! docker compose version >/dev/null 2>&1; then
  apt-get update
  apt-get install -y docker-compose-v2
fi
systemctl enable --now docker

if [[ -d "$APP_DIR/.git" ]]; then
  git -C "$APP_DIR" pull --ff-only
else
  if [[ -e "$APP_DIR" ]]; then
    echo "$APP_DIR exists but is not a Git checkout. Move it aside before installing."
    exit 1
  fi
  git clone --depth 1 "$REPO" "$APP_DIR"
fi

cd "$APP_DIR"
if [[ ! -f .env ]]; then
  DB_PASSWORD="$(openssl rand -hex 24)"
  JWT_SECRET="$(openssl rand -hex 48)"
  cat > .env <<EOF
POSTGRES_DB=chitohear
POSTGRES_USER=chitohear
POSTGRES_PASSWORD=$DB_PASSWORD
DATABASE_URL=postgresql://chitohear:$DB_PASSWORD@db:5432/chitohear?schema=public
JWT_SECRET=$JWT_SECRET
MAX_UPLOAD_MB=100
SITE_ADDRESS=:80
EOF
  chmod 600 .env
  echo "Created a private .env with generated database and JWT secrets."
fi


if command -v ss >/dev/null 2>&1; then
  if [[ -z "$(docker compose ps -a -q gateway 2>/dev/null || true)" ]] && ss -H -ltn "sport = :8088" | grep -q .; then
    echo "TCP port 8088 is already occupied; free it before installing Chitohear." >&2
    exit 1
  fi
  if [[ -z "$(docker compose ps -a -q db 2>/dev/null || true)" ]] && ss -H -ltn "sport = :55432" | grep -q .; then
    echo "TCP port 55432 is already occupied; free it or change CHITOHEAR_POSTGRES_PORT." >&2
    exit 1
  fi
fi

docker compose up -d --build
echo
echo "Chitohear deployment started."
echo "Chitohear gateway is bound privately to 127.0.0.1:8088."
echo "This avoids changing the existing ChitoProject Caddy listener on ports 80/443."
echo "After creating an A record for a dedicated subdomain (for example music.chitoproject.ir), run:"
echo "  sudo bash $APP_DIR/deploy/configure-host-caddy.sh music.chitoproject.ir"
echo "Do not replace a hostname that is already serving another application."
