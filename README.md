# Chitohear

Chitohear is a mobile-first, self-hosted social listening room. People create rooms, invite friends, listen to a shared audio track in sync, chat, and manage personal playlists.

## Included in this MVP

- Email/password registration and login (bcrypt password hashes, JWT sessions).
- Create a room or join with a room code.
- Live room presence, chat, and synchronized play / pause / seek / track changes over Socket.IO.
- Room owner can invite online users, remove members, and disable or restore each member's playback controls.
- Personal playlists with private/public visibility.
- Add a direct audio URL or upload an audio file to a personal playlist.
- Dark and light themes, RTL Persian UI, animated turntable and responsive mobile layout.
- PostgreSQL persistence, Docker Compose, Caddy reverse proxy, and VPS installer.

## Run locally

Requirements: Node.js 22+, pnpm 9+, and Docker.

1. Copy .env.example to .env and set POSTGRES_PASSWORD and JWT_SECRET.
2. Run docker compose up -d db.
3. Run corepack enable and pnpm install.
4. Run pnpm --filter @chitohear/api db:push.
5. Run pnpm dev.
6. Open http://localhost:3000.

The API runs on port 4000. For local browser development, configure a reverse proxy from /api and /socket.io to port 4000, or run the web app behind the included Caddy gateway with Docker Compose.

## Deploy on Ubuntu VPS

The public repository includes deploy/install-vps.sh. On a fresh Ubuntu server, run:

    git clone https://github.com/Alidl81/Chitohear.git
    cd Chitohear
    sudo bash deploy/install-vps.sh

The installer installs Docker if needed, generates private secrets, creates persistent volumes, and starts the services. To avoid disturbing the existing ChitoProject deployment, the Chitohear gateway binds only to 127.0.0.1:8088; it does not claim host ports 80 or 443.

For a public HTTPS hostname, first create an A record for a dedicated subdomain (for example music.chitoproject.ir) pointing to this VPS. Then run:

    sudo bash /opt/chitohear/deploy/configure-host-caddy.sh music.chitoproject.ir

This adds a separate reverse-proxy site to the existing host Caddyfile after making a backup, validates the configuration, and reloads Caddy. Do not reuse the apex domain or another hostname that already serves an application.

## Audio and rights

Chitohear is a room synchronization and playlist application, not a licensed music catalogue. Users must provide audio they have the right to use. Uploaded audio is stored on the server in a persistent Docker volume. Remote tracks must be direct HTTP(S) audio URLs reachable by every participant and playable by their browser; cross-origin and codec restrictions can apply. The app does not download tracks from third-party streaming platforms.

## Security and operational notes

- Change all generated or example secrets before production. Keep .env private and never commit it.
- Serve the app over HTTPS before using it with public accounts.
- The initial MVP does not yet include email verification, password reset, rate limiting, moderation/report workflows, malware scanning, backups, or a full audit log.
- The room member limit is enforced by the API, not shown as a marketing claim in the UI.
- Upload size is controlled by MAX_UPLOAD_MB (default 50 MB).

## Main commands

- pnpm dev — development web and API processes.
- pnpm build — build both applications.
- pnpm --filter @chitohear/api db:push — apply the Prisma schema to the configured database.
- docker compose up -d --build — build and start production containers.
- docker compose logs -f api — inspect API logs.
