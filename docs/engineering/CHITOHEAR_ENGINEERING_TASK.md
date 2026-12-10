# CHITOHEAR — ENTERPRISE-GRADE PERFORMANCE, ADAPTIVE UPLOAD, MEDIA STREAMING & CROSS-PLATFORM ENGINEERING

## ROLE AND EXPECTED ENGINEERING STANDARD

Act as a Senior Principal Software Architect, Backend Engineer,
Performance Engineer, Media Streaming Engineer, Security Engineer, and
DevOps/CI-CD Engineer.

Perform a comprehensive engineering audit and implement a
production-quality optimization of the existing Chitohear application.
This is not a superficial cleanup or a quick patch. Understand the
existing architecture, identify actual bottlenecks, investigate
industry-standard solutions, design the appropriate architecture,
implement it, test it, benchmark it, and document it.

Do not take shortcuts. Do not sacrifice architecture, security,
reliability, or maintainability for quick progress.

------------------------------------------------------------------------

# PHASE 0 — SKILLS FIRST

**Do not modify source code before completing this phase.**

Inspect available Codex Agent Skills, project instructions, installed
skills, and supported skill installation mechanisms.

Identify, install, and activate all relevant, trustworthy, maintained
skills for:

1.  Software architecture and Clean Architecture.
2.  Backend and frontend engineering.
3.  Performance and network engineering.
4.  Multipart and resumable uploads.
5.  Adaptive concurrency and parallel processing.
6.  Web Workers and browser resource optimization.
7.  Object/cloud storage.
8.  Distributed systems and background jobs.
9.  Audio processing, FFmpeg, HTTP Range, and HLS.
10. PWA and Chrome installability.
11. Android development and build automation.
12. GitHub Actions and CI/CD.
13. Security and secure file handling.
14. Automated testing, load testing, and benchmarking.
15. Database performance, observability, and logging.

Skill rules: - Discover existing skills before installing. - Use the
supported skill installation mechanism. - Prefer official, reputable,
maintained, relevant skills. - Read skill instructions before using
them. - Avoid duplicate, outdated, irrelevant, or untrusted skills. - Do
not blindly execute external skill scripts. - Do not pollute the
application repository with downloaded skills unless project conventions
require it. - If a relevant skill is unavailable, use authoritative
documentation and create an engineering checklist. - Never claim a skill
was installed if it was not.

Briefly report which skills were installed, reused, or unavailable.

------------------------------------------------------------------------

# PHASE 1 — COMPLETE GIT AND REPOSITORY INVESTIGATION

The existing production/server repository and its files are the primary
source of truth. You have direct access to the server files and Git
repository.

**Do not assume the latest implementation is on `main`.**

Inspect: - All local branches. - All remote-tracking branches. - All
tags. - Relevant commit history. - Latest commit on every branch. -
Differences between branches. - Current working tree and Git status. -
Configured remotes. - Deployment branches. - Existing GitHub Actions,
releases, and build configurations.

Fetch updated Git references safely if needed. Identify the newest
relevant commits across all available branches. Do not use
`git log main` as the sole method.

Determine which branch contains the latest relevant implementation,
whether `main` is behind, which branch is deployed on the server, and
whether branches contain unfinished or divergent work.

### Strict Git policy

**Do not create unnecessary branches.** Do not create random, duplicate,
temporary, or cosmetic branches. Work on the correct existing branch.
Create a new branch only if the repository’s established workflow
requires it; explain why first.

Never force-push, reset user work, overwrite uncommitted changes, delete
branches, perform unnecessary rebases, merge unrelated branches, or
replace a newer implementation with an older `main`.

Preserve all existing user changes. If the correct target branch cannot
be established confidently, stop before modifying or pushing and report
the ambiguity.

### Full source inspection

Inspect all relevant frontend, backend, API, upload, storage, database,
authentication, audio, playback, background worker, cache,
WebSocket/realtime, PWA, Android, build, GitHub Actions, environment,
and performance code.

Trace the complete file lifecycle:

Selection → Upload → Validation → Storage → Database Registration →
Processing → Playback → Delivery.

Do not inspect isolated functions without understanding their execution
paths. Identify duplicated code, inefficient queries, blocking
operations, unnecessary requests, memory-heavy operations, and
architectural inconsistencies.

------------------------------------------------------------------------

# PHASE 2 — PERFORMANCE AUDIT AND BASELINE

Establish measurable baseline performance before changing code.

Investigate: 1. Sequential uploads. 2. Inefficient request handling and
HTTP overhead. 3. Server-side buffering and memory use. 4. Slow disk
operations. 5. Database transactions blocking uploads. 6. Synchronous
media processing. 7. Connection reuse. 8. Unnecessary conversions. 9.
Frontend state/rendering overhead. 10. Backend concurrency limits. 11.
Reverse-proxy limits. 12. Network latency and storage-provider limits.
13. Inefficient audio delivery. 14. Missing caching/CDN.

Measure available metrics: - Single-file and multi-file throughput. -
Large-file upload duration. - Time to first byte and request latency. -
Retry frequency and error rate. - CPU, RAM, disk I/O, and database
latency. - Concurrent uploads and audio streams.

Create reproducible benchmarks. Never claim an improvement without
measured evidence.

------------------------------------------------------------------------

# PHASE 3 — ADAPTIVE UPLOAD ENGINE

Investigate established approaches and documentation for: - Amazon S3
Multipart Upload. - Google Drive Resumable Upload. - Dropbox Upload
Sessions. - tus Resumable Upload Protocol. - Direct-to-object-storage
uploads. - Modern browser upload concurrency.

Use appropriate industry principles, but design for the actual Chitohear
stack and storage backend. Do not blindly copy another provider’s
implementation.

## 3.1 Multipart and parallel chunks

For sufficiently large files, implement multipart upload where
supported.

The client should: 1. Create an upload session. 2. Divide the file into
suitable chunks. 3. Upload independent chunks concurrently. 4. Track
each chunk’s state and progress. 5. Retry only failed chunks. 6. Resume
interrupted uploads. 7. Verify uploaded parts. 8. Finalize the upload.
9. Verify completed-file integrity.

Use Blob.slice(), streams, and suitable browser APIs. Never load an
entire large file into browser memory. Small files should avoid
multipart overhead.

## 3.2 Adaptive chunk size

Do not use one fixed chunk size for all users or providers.

Respect storage-provider constraints, backend configuration, file size,
measured throughput, network stability, browser memory, and device
capabilities.

Configure minimum, initial, and maximum chunk sizes. Avoid excessive
tiny chunks and oversized chunks. Provider requirements differ; do not
assume S3, Google Cloud Storage, and Dropbox multipart limits are
interchangeable.

## 3.3 Adaptive concurrency

Implement a global adaptive scheduler managing: - Global concurrent
requests. - Concurrent files and chunks per file. - Device resources. -
Measured throughput and latency. - Failures, timeouts, and retries. -
Server pressure.

Where appropriate, use: - EWMA throughput estimation. - Adaptive
concurrency. - AIMD (Additive Increase / Multiplicative Decrease). -
Backpressure and fair scheduling. - Exponential backoff with jitter. -
Retry-After support. - Per-file and global concurrency limits.

Increase concurrency gradually when conditions are healthy. Reduce it
when latency, errors, timeouts, or server pressure rise. Network
Information API may be an optional signal, never the sole source of
truth.

## 3.4 Multi-file upload

Users may select dozens or hundreds of files. Never create an
uncontrolled number of requests.

Implement a centralized Global Upload Scheduler with: - Priority-aware
queue. - Maximum active files. - Global request concurrency. - Per-file
chunk concurrency. - Fair scheduling. - Independent and aggregate
progress. - Pause, resume, cancellation, and retry. - Duplicate-upload
protection. - Resource cleanup.

Prevent large files from starving smaller ones. Respect one global
concurrency budget; do not multiply per-file limits uncontrollably.

## 3.5 Resumability

Support recovery after connection loss, browser refresh, or temporary
disconnection.

Persist upload-session metadata where appropriate: - Session ID and user
ownership. - Filename and file size. - Uploaded and missing parts. -
Chunk sizes. - Expiration and completion state.

Implement session recovery, missing-part detection, individual retries,
expiration, abandoned-upload cleanup, cancellation, and idempotent
operations. Never expose another user’s sessions.

## 3.6 Integrity and security

Implement per-part and full-file verification using SHA-256 or an
appropriate strategy. Handle filenames safely. Validate MIME type and
size server-side. Enforce quotas and authorization. Clean temporary
files. Finalize atomically. Protect against path traversal and
unauthorized storage access.

Never assume a multipart object-storage ETag is an MD5 checksum.

------------------------------------------------------------------------

# PHASE 4 — STORAGE ARCHITECTURE

Determine whether the backend unnecessarily proxies every file through
the application server.

Where compatible, consider direct-to-storage uploads using short-lived
authenticated presigned URLs:

Client → Upload Session API → Object Storage

The backend should manage authentication, authorization, session
creation, signed URLs, metadata, quotas, completion verification, and
database registration.

Avoid routing every file byte through the application server when direct
storage is supported.

If the current infrastructure uses local disk, do not introduce object
storage without justification. Implement safe resumable temporary
storage, disk limits, atomic assembly, locking where needed, cleanup,
and integrity verification.

Keep storage logic modular and provider-independent where practical.

------------------------------------------------------------------------

# PHASE 5 — MUSIC STORAGE AND STREAMING

Separate upload from playback. Do not require synchronous transcoding
before an upload request can complete.

## 5.1 HTTP Range

Where appropriate, support: - `Accept-Ranges: bytes` - Range requests. -
HTTP `206 Partial Content`. - `Content-Range`. - Correct
`Content-Length` and audio MIME types. - Efficient seeking and
progressive playback.

Users should be able to start playback without downloading the complete
file. Preserve authorization for partial-content requests.

## 5.2 Background audio processing

Evaluate FFmpeg and background workers for metadata extraction, duration
calculation, normalization, bitrate generation, transcoding, segment
generation, and supported artwork extraction.

Do not run CPU-intensive processing inside request handlers. Use a
background-job architecture compatible with the existing stack. Preserve
the original file and keep processing state separate from upload state.

## 5.3 HLS

Evaluate HLS, but do not introduce it blindly if progressive delivery is
sufficient.

If justified, implement master playlists, multiple quality variants,
media playlists, efficient segments, adaptive bitrate selection,
caching, MIME types, browser compatibility, and Android Media3
compatibility.

Consider profiles such as 64, 96, 128, and 256 kbps only where justified
by actual codecs and requirements.

Evaluate hls.js where native browser HLS is unavailable. Use the
appropriate Android playback implementation for the existing
architecture.

## 5.4 CDN and concurrent playback

Investigate CDN delivery, Cache-Control, ETag, Last-Modified, efficient
media URLs, signed URLs, cache invalidation, segment caching, and
connection reuse.

Serve shared processed media efficiently to authorized users. Test
simultaneous playback.

If synchronized group listening already exists, preserve and test its
synchronization behavior separately. Do not confuse ordinary concurrent
streaming with synchronized playback.

------------------------------------------------------------------------

# PHASE 6 — PROFESSIONAL APPLICATION ARCHITECTURE

Do not merely append code to existing files. Improve organization where
justified, with clear separation of responsibilities.

Potential components include: - UploadController. -
UploadSessionService. - MultipartUploadService. -
StorageProviderInterface. - LocalStorageProvider. -
ObjectStorageProvider. - UploadScheduler. - UploadRetryManager. -
UploadIntegrityService. - MediaProcessingService. -
AudioStreamingService. - BackgroundJobService. -
PerformanceMetricsService.

These are examples, not mandatory class names. Follow the existing
language, framework, conventions, and project structure. Avoid
unnecessary abstractions and duplicated logic. Centralize configuration.
Use dependency injection and interfaces where appropriate. Preserve API
contracts where practical and document required migrations.

------------------------------------------------------------------------

# PHASE 7 — SECURITY AND RELIABILITY

Audit authentication, authorization, upload ownership, session
isolation, file validation, storage access, signed URL expiration, rate
limiting, quotas, request-size limits, CORS, CSRF where applicable,
temporary-file exposure, path traversal, denial-of-service risks, and
resource exhaustion.

Never expose storage credentials or signing keys in frontend code. Never
commit production secrets. Ensure users cannot access, overwrite,
finalize, or cancel another user’s upload.

------------------------------------------------------------------------

# PHASE 8 — CHROME AND PWA

Inspect the existing PWA first. Preserve or implement: - Web App
Manifest and stable application ID. - Name, short name, start URL,
scope, and standalone display mode. - Theme/background colors. - 192x192
and 512x512 icons. - Service worker. - HTTPS compatibility. -
Appropriate offline behavior. - Chrome installability and update
behavior.

Do not break routing or authentication. Never insecurely cache private
user data or protected media. The application must remain usable as a
normal website and installable as a standalone Chrome application where
supported.

------------------------------------------------------------------------

# PHASE 9 — ANDROID AND GITHUB ACTIONS

Android builds are mandatory.

Inspect the existing architecture first. Preserve existing Capacitor,
Flutter, React Native, native Android, or other established
implementation unless there is a compelling reason to change it. If the
app is web-based without an Android wrapper, evaluate Capacitor. Do not
introduce unnecessary frameworks.

## 9.1 Android outputs

Configure: 1. Debug APK. 2. Release APK. 3. Android App Bundle (AAB).

Verify JDK, Android SDK, Gradle, permissions, application ID, version
code/name, signing, release optimization, and reproducibility.

Use GitHub Secrets for signing. Never commit keystores, passwords,
private keys, or sensitive configuration.

## 9.2 GitHub Actions

The server already has Git and GitHub CLI (`gh`) installed. Verify and
use the existing installation; do not reinstall unnecessarily.

Inspect existing workflows before modifying them.

Ensure workflows can install dependencies from existing lockfiles, run
lint/unit/integration tests, build the web app, validate PWA output,
build APK and AAB, and upload downloadable artifacts.

Use dependency caching. Avoid unnecessary dependency upgrades. Preserve
deployment and release workflows. Users must be able to download APK and
AAB from GitHub Actions.

------------------------------------------------------------------------

# PHASE 10 — TESTING AND PERFORMANCE VALIDATION

Create or improve automated tests.

## Upload tests

Test small and large files, multiple files, mixed sizes, many
simultaneous files, duplicates, interrupted connections, failed chunks,
retries, pause/resume, browser refresh, cancellation, invalid types,
unauthorized requests, expired sessions, insufficient storage, and
corrupted chunks.

## Network simulation

Test very slow, moderate, and fast networks; high latency; packet loss;
temporary disconnections; and unstable bandwidth. Verify adaptive
behavior.

## Playback tests

Test multiple users playing the same and different tracks, seeking,
partial-content requests, interruptions, slow networks, caching,
concurrent requests, and processing delays.

## Load tests

Use an appropriate tool such as k6, Locust, or JMeter. Choose based on
the actual stack; do not install all tools without justification.

Measure requests per second, concurrent users, upload throughput,
playback latency, error rate, CPU, RAM, disk I/O, and database load. Do
not run destructive tests against production data.

## Before/after comparison

Report actual single-file, multi-file, large-file, resume, retry,
concurrent-playback, server-resource, frontend-memory, and build
measurements.

Never invent results. If a test cannot be run, explain why and provide a
reproducible procedure.

------------------------------------------------------------------------

# PHASE 11 — CONFIGURATION AND OBSERVABILITY

Centralize configurable values: - Minimum, initial, and maximum chunk
size. - Maximum concurrent files. - Maximum global requests. - Maximum
per-file workers. - Upload timeout. - Retry count and delay. - Session
expiration. - Maximum file size. - Storage limits. - Background
processing concurrency.

Use sensible defaults for the actual storage provider.

Add structured logging and useful metrics for upload speed, active
uploads/chunks, failed chunks, retries, completed uploads, processing
status, and playback errors.

Never log secrets, tokens, signed URLs, or private file contents.

------------------------------------------------------------------------

# PHASE 12 — CODE QUALITY AND DOCUMENTATION

Deliver maintainable code with clear naming, modular architecture,
appropriate type safety, consistent error handling, meaningful comments,
centralized configuration, no duplicated implementations, no dead code,
no unnecessary dependencies, no temporary debugging code, no hardcoded
secrets, and no unhandled asynchronous operations.

Create or update documentation covering: 1. System architecture. 2.
Upload lifecycle. 3. Multipart implementation. 4. Adaptive concurrency.
5. Resume and retry. 6. Storage integration. 7. Audio processing. 8.
HTTP Range and HLS. 9. Chrome PWA installation. 10. Android build. 11.
GitHub Actions. 12. Configuration. 13. Testing and benchmarking. 14.
Deployment and rollback.

Document important architectural decisions and their reasoning.

------------------------------------------------------------------------

# PHASE 13 — IMPLEMENTATION AND DELIVERY

Follow this order:

1.  Install and prepare relevant skills.
2.  Inspect all branches and commits.
3.  Identify the correct target branch.
4.  Audit the architecture.
5.  Establish performance baselines.
6.  Identify and prioritize bottlenecks.
7.  Design the improved architecture.
8.  Implement the upload engine.
9.  Optimize storage.
10. Improve audio delivery.
11. Implement PWA and Android requirements.
12. Configure CI/CD.
13. Run automated tests.
14. Run performance benchmarks.
15. Review all code changes.
16. Update documentation.
17. Commit and push to the correct existing branch.

Strict rules: - No unnecessary branches. - Do not push to `main` unless
it is the verified target. - No force-push. - Do not overwrite unrelated
user changes. - No unrelated visual redesigns. - Do not remove existing
features. - Do not change frameworks without compelling justification. -
No destructive database operations. - Do not deploy or restart
production services without authorization. - Never report unrun tests as
passed. - Never claim performance gains without benchmark evidence.

If an external service, credential, storage provider, or configuration
is missing, implement compatible parts and document the remaining
requirement. Do not stop after producing a design document; implement
the technically justified solution.

------------------------------------------------------------------------

# FINAL ACCEPTANCE CRITERIA

The work is complete only when:

- [ ] Relevant skills have been investigated and prepared.
- [ ] All repository branches and commit histories have been inspected.
- [ ] The latest relevant commit and correct working branch are
  identified.
- [ ] No unnecessary branches have been created.
- [ ] Actual upload bottlenecks are identified.
- [ ] Multiple files upload efficiently.
- [ ] Large files use multipart upload where appropriate.
- [ ] Concurrency adapts to measured network/device conditions.
- [ ] Failed chunks retry independently.
- [ ] Interrupted uploads resume.
- [ ] File integrity is verified.
- [ ] Concurrency limits and backpressure protect server resources.
- [ ] Storage is efficient and secure.
- [ ] Music playback supports efficient delivery and seeking.
- [ ] Concurrent streaming is tested.
- [ ] Background processing does not block upload requests.
- [ ] Chrome PWA installation works.
- [ ] Android APK and AAB builds are configured.
- [ ] GitHub Actions produces downloadable artifacts.
- [ ] Automated tests pass.
- [ ] Benchmarks are documented.
- [ ] Documentation is updated.
- [ ] Changes are committed and pushed to the correct existing branch
  without destructive Git operations.

------------------------------------------------------------------------

# FINAL REPORT

Provide a professional report with:

1.  **Repository Investigation:** branches inspected, latest commit,
    selected branch, SHA.
2.  **Skills Installed and Used:** names, purpose, and status.
3.  **Initial Problems:** actual bottlenecks, root causes, severity.
4.  **Architecture Implemented:** upload, adaptive concurrency, storage,
    streaming, background processing.
5.  **Files Changed:** paths and reasons.
6.  **Dependencies:** packages, purposes, versions.
7.  **Testing Results:** unit, integration, network, load, Android, and
    PWA tests.
8.  **Performance Comparison:** measured before/after results and
    limitations.
9.  **GitHub Actions:** workflow changes and APK/AAB/PWA artifacts.
10. **Git Delivery:** existing branch, commit SHA, push status, and
    confirmation that no unnecessary branches were created.
11. **Remaining Work:** missing credentials, infrastructure
    dependencies, limitations, and next steps.

**FINAL INSTRUCTION:** Treat Chitohear as a serious production software
product. Prioritize architectural correctness, performance, reliability,
security, scalability, and maintainability. I do not want a superficial
patch. Deliver a properly engineered solution that can be maintained,
extended, benchmarked, and scaled as users and media files grow. Think
like a principal engineer responsible for the long-term technical
quality of this product. Do the work thoroughly.
