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

1. Copy .env.example to .env and replace POSTGRES_PASSWORD and JWT_SECRET with strong values.
2. Copy apps/api/.env.example to apps/api/.env and use the same database password and JWT_SECRET.
3. Copy apps/web/.env.local.example to apps/web/.env.local.
4. Run docker compose up -d db (PostgreSQL is bound to localhost only).
5. Run corepack enable and pnpm install.
6. Run pnpm --filter @chitohear/api db:push.
7. Run pnpm dev.
8. Open http://localhost:3000.

The local web app calls the API at http://localhost:4000. Production uses the same-origin Caddy gateway.

## Deploy on Ubuntu VPS

The public repository includes deploy/install-vps.sh. On a fresh Ubuntu server, run:

    git clone https://github.com/Alidl81/Chitohear.git
    cd Chitohear
    sudo bash deploy/install-vps.sh

The installer installs Docker if needed, generates private secrets, creates persistent volumes, and starts the services. To avoid disturbing the existing ChitoProject deployment, the Chitohear gateway binds only to 127.0.0.1:8088; it does not claim host ports 80 or 443.

For a public HTTPS hostname, first create an A record for a dedicated subdomain (for example music.chitoproject.ir) pointing to this VPS. Then run:

    sudo bash /opt/chitohear/deploy/configure-host-caddy.sh music.chitoproject.ir

The existing VPS uses Xray on port 443 and Caddy on ports 80/9443. The helper adds an isolated site file under /etc/caddy/conf.d, redirects HTTP to HTTPS on port 9443, validates the full Caddy configuration, and reloads Caddy without taking port 443 from Xray. The resulting URL is https://music.chitoproject.ir:9443. Do not reuse the apex domain or another hostname that already serves an application.

For best mobile media delivery, Caddy enables HTTP/3 by default. Allow UDP port 9443 in the VPS firewall/provider firewall (TCP 9443 remains the fallback) if you want browsers to negotiate HTTP/3. This can improve performance on some mobile networks, but it cannot exceed the bandwidth of the VPS uplink or the user's internet connection.

## Audio and rights

Chitohear is a room synchronization and playlist application, not a licensed music catalogue. Users must provide audio they have the right to use. Uploaded audio is stored on the server in a persistent Docker volume. Remote tracks must be direct HTTP(S) audio URLs reachable by every participant and playable by their browser; cross-origin and codec restrictions can apply. The app does not download tracks from third-party streaming platforms.

## Security and operational notes

- Change all generated or example secrets before production. Keep .env private and never commit it.
- Serve the app over HTTPS before using it with public accounts.
- The initial MVP does not yet include email verification, password reset, rate limiting, moderation/report workflows, malware scanning, backups, or a full audit log.
- The room member limit is enforced by the API, not shown as a marketing claim in the UI.
- Upload size is controlled by MAX_UPLOAD_MB (default 100 MB).

## Main commands

- pnpm dev — development web and API processes.
- pnpm build — build both applications.
- pnpm --filter @chitohear/api db:push — apply the Prisma schema to the configured database.
- docker compose up -d --build — build and start production containers.
- docker compose logs -f api — inspect API logs.


## Android app (native background playback)

The Android client lives in the `android/` directory. It keeps the existing Chitohear web interface inside a trusted WebView while routing audio to a native Media3 ExoPlayer hosted by a `MediaSessionService`. The native service maintains its own authenticated Socket.IO connection to the same room, so playback can continue and follow room updates while the WebView is backgrounded or the screen is locked.

The Android app is configured for:

- Production server: https://music.chitoproject.ir:9443
- Native background playback and Android media notification / lock-screen controls.
- Native Socket.IO room synchronization using the same signed-in Chitohear session.
- Audio file selection from Android's document picker.

Open the `android/` folder in Android Studio, or run `./gradlew :app:assembleDebug` from that folder. The debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. GitHub Actions also builds and publishes the debug APK as an artifact.
