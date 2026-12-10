# ChitoHear engineering audit

## Source and skills

The production checkout is `main` at `437331c`. GitHub `main` at `f5c2578`
adds the engineering brief. PR #4 is the existing upload and playback integration
branch and starts at `853378f`. It is the target of this work.

| GitHub branch | Head | Ahead / behind main | Relevant changes |
| --- | --- | --- | --- |
| main | f5c2578 | 0 / 0 | Existing production code and engineering brief |
| android-native-playback | 5a951ec | 3 / 5 | Media3 work was merged through PR #1. Extra commits verify packaging and emulator installation. |
| fix/mobile-safe-insets-upload-queue | 648ee8f | 5 / 4 | Safe insets and serial uploads, integrated through PR #2. |
| fix/music-upload-room-sync | 853378f | 1 / 2 | Batches, playlist write serialization, and reconnect playback recovery. Active PR #4. |
| fix/upload-throughput-picker | 9e594f4 | 2 / 3 | Streaming Multer storage and Android picker fixes, integrated through PR #3. |

The supported skill installer was reused. The official Playwright,
security-best-practices and gh-fix-ci installations failed at DNS resolution.
No additional skill was installed. Use the protocol and platform documents
below as the engineering checklist.

- [ ] Verify owner checks, bounded writes, idempotency, part and final integrity, and expiry.
  [tus protocol](https://tus.io/protocols/resumable-upload),
  [S3 multipart integrity](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html),
  [Google Drive upload sessions](https://developers.google.com/workspace/drive/api/guides/manage-uploads),
  [Dropbox upload sessions](https://www.dropbox.com/developers/documentation/http/documentation#files-upload_session-start)
- [ ] Verify manifest, icons, offline shell, and protected paths bypass the service worker.
  [MDN PWA installability](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)
- [ ] Verify debug APK, release APK, AAB, and release signing setup.
  [Android app signing](https://developer.android.com/studio/publish/app-signing)

GitHub's commit traversal reached the root commit for each of the five
heads. The histories contained 117, 120, 119, 118, and 119 commits for
`android-native-playback`, `fix/mobile-safe-insets-upload-queue`,
`fix/music-upload-room-sync`, `fix/upload-throughput-picker`, and `main`
respectively, counting the implementation commit on the selected branch.
They contained 131 unique commits in total. GitHub returned no tag refs or
releases. The server checkout only exposed its configured `main` ref.

## Baseline

[CI at 853378f](https://github.com/Alidl81/Chitohear/actions/runs/48280907210)
recorded one 3 MiB WAV upload through the local Compose gateway at 30.469 ms.
The same job validated HTTP 206 with a 1 KiB response, ordered uploads, and
two-client room reconnection. These are isolated CI observations with one
timing sample, not measurements of mobile or production uplinks. Shell DNS,
TCP bind and Docker API access are restricted in this workspace.

The existing web UI waits for each small batch; a large track is still
uploaded in a single request. A connection loss restarts that transfer.
The API streams bytes to disk, then waits for metadata and PostgreSQL before
returning. Caddy serves the completed media with byte ranges. Existing
`/api/uploads/*` URLs are bearer-by-possession links, including URLs shared
in rooms. A private playlist controls discovery, not revocation of a media
URL already shared with a listener. The service worker bypasses API and
Socket.IO traffic. The Android WebView handles file selection and upload,
while Media3 owns Android audio playback.

## Upload lifecycle

Files below 8 MiB use the existing bounded multipart-form endpoint. Large
files on secure browser origins use a resumable session. The client sends
slices with independent SHA-256 digests and keeps at most four chunks in
flight. Measured rate across transfers chooses the next file's 1–8 MiB
part size. In a file, additive increases after healthy parts and
multiplicative decreases after timeout, network error, or server pressure
adjust the worker limit. The current scheduler processes one large file at
a time and respects selection order, so a very large file can delay the
next file. Small files use ordered batches of up to four. No dependencies
were introduced.

The server stores an authenticated session manifest and independently
verified parts on the existing upload volume. A deterministic registration
key makes a repeated completion return the original track. The client
reselects the same local file after browser refresh and verifies the hashes
of already stored parts against that file. Retries reuse independent parts
and respect `Retry-After`. The user can pause the active file or cancel its
session. The server verifies each part again during assembly, then verifies
an ordered SHA-256 checksum of the binary part digests. This composite
checksum covers every byte. It differs from SHA-256 over the assembled byte
stream. A format signature check precedes publication.

Staging is inside `UPLOAD_DIR/.resumable` for atomic rename on the same
filesystem. The gateway denies reads under that directory, and the API's
static handler denies dotfiles. Deploy the changed gateway config together
with the API. The present deployment supports a single API process per
volume. Locks and reservation accounting are process-local. Multiple API
replicas require durable shared coordination. Session and completed receipt
retention is 24 hours. Limits at this revision are 12 active chunk writes
globally, 4 per session, 2 simultaneous assemblies, 128 incomplete
sessions, 12 incomplete sessions per user, a per-user reservation of four
times the max file size, and a 256 MiB filesystem free-space floor.
`MAX_UPLOAD_MB` still limits one file. Limits are centralized in
`resumable-upload.ts`. Uploaded-file limits are enforced separately from
historical media retention. Session state and partial files are purged by
the periodic maintenance worker.

A bounded maintenance loop extracts duration, tags and artwork for
resumable uploads after registration. The legacy small-file endpoint
retains synchronous metadata extraction for compatibility. Failed metadata
parsing keeps the original playable bytes and filename fallback. The
existing Caddy byte-range delivery and Socket.IO/Media3 synchronization are
preserved. Progressive delivery is sufficient for the evidence available
so far. HLS and direct-to-object-storage require measured need and a
configured storage provider. Existing shared media URLs remain capability
URLs, including for tracks picked from private playlists. Strong revocation
and private media authorization across browser and native players require
a separate coordinated change. No CDN has been enabled.

## Testing and repeatable measurements

On an isolated checkout with a disposable Compose data volume, follow the
same configuration and startup procedure as `.github/workflows/ci.yml`.
The release database must not be used. Execute:

```bash
node apps/web/scripts/smoke-realtime.mjs
node apps/api/scripts/smoke-resumable.mjs
CHITOHEAR_BENCH_MIB=32 node apps/api/scripts/smoke-resumable.mjs
```

The transfer script records legacy wall time and server timing, elapsed
time for a fault-injected multipart scenario, time for the resumed set of
missing parts, and first-response times for eight concurrent Range
requests. Legacy wall time and the fault-injected scenario measure
different workloads. Compare them only with that distinction. Use repeated
runs on the same isolated host and, for production-scale evaluation, add
network shaping at the client and capture CPU, RSS, disk and PostgreSQL
metrics. CI also checks the PWA manifest, icons, offline document and
service worker. It cannot confirm Chrome's install prompt on a device.

### Observed CI measurements

[Implementation CI at d9f4202](https://github.com/Alidl81/Chitohear/actions/runs/48532246894)
completed the same 3 MiB verification in 47.720 ms. A separate 9 MiB test
in that run measured a 63 ms legacy request, 195 ms for the full multipart
fault-injection scenario, and 57 ms to send four missing parts. Eight
parallel Range responses had first-byte times of 5–7 ms. The two 3 MiB
observations are from different runner allocations. The multipart scenario
deliberately performs extra control requests and invalid checksum tests.
These figures do not establish a production throughput gain.

## Android and rollout

GitHub Actions builds the debug APK, release APK and AAB. Signed release
builds on `main` require the repository secrets `CHITOHEAR_KEYSTORE_BASE64`,
`CHITOHEAR_KEYSTORE_PASSWORD`, `CHITOHEAR_KEY_ALIAS`, and
`CHITOHEAR_KEY_PASSWORD`. Pull requests and releases without a configured
keystore produce explicitly unsigned release outputs. Use the same
production signing identity for updates to existing release installs.

After review, use an authorized deployment to rebuild the API and web and
recreate the gateway with the updated Caddy configuration. Verify health,
Range requests and the staging deny rule before directing clients to the
new upload path. The upload change needs no Prisma schema migration.
Rollback through a reviewed revert and redeploy the previous app images,
keeping the gateway staging deny rule in place while any temporary files
remain. Preserve existing volumes and database contents.
