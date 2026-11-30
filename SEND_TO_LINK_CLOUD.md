# Send to Link Cloud, uploads & related work — handoff

> **Read this first on a new PC.** It covers everything built so far around getting files *into* Link Cloud
> (AJBrowser's "Send to Link Cloud", uploads), what we learned on the way, how the server is deployed, and what's
> left. Last updated: 2026-11-30.

Three projects are involved:

| Project | Path (first PC) | Role |
|---|---|---|
| **link-cloud** | `D:\react\link-cloud` | Node/Express API + BullMQ worker (Docker) + React web app. Stores files, downloads links, now also HLS streams and uploads. |
| **AJBrowser** | `D:\react\AJBrowser` | Own WPF/WebView2 browser with a video picker. Sends videos to Link Cloud. Has its own `PROGRESS.md` / `IMPLEMENTATION_PLAN.md` (see §6c there for checks). |
| **link-cloud-windows** | `D:\react\link-cloud-windows` | WPF + LibVLC player. Plays anything in Link Cloud's `files` table (`/api/files/:id/stream?token=`). No changes were needed. |

---

## 1. Git state — do this before switching PCs

| Repo | Branch | State on the first PC (2026-11-30) |
|---|---|---|
| link-cloud | `send-link` | Pushed (`f2c36d3 direct link handle`). Contains HLS send, direct-file send, sequential uploads. **This file and `backend/scripts/manual-tests/` still need committing.** |
| link-cloud | `parallel-uplod` | **Local only — not pushed.** = `send-link` (at `8b9e7ce`) + parallel uploads (`48e6462`). Push it: `git push -u origin parallel-uplod`. |
| link-cloud | `main` | Old (`7374484 logging added`). Nothing of this work is on `main` yet. |
| AJBrowser | `send-link` | HLS part pushed (`8d4a80c`). **Direct-file send is uncommitted** (LinkCloudClient, LinkCloudService, MediaDownloadService, DetectedMediaViewModel, VideoPicker.xaml, tests, PROGRESS/PLAN). Commit + push. |

```bash
# first PC
cd D:\react\link-cloud
git add SEND_TO_LINK_CLOUD.md backend/scripts/manual-tests && git commit -m "handoff doc + manual tests" && git push
git push -u origin parallel-uplod
cd D:\react\AJBrowser
git add -A && git commit -m "send to link cloud: direct files" && git push

# second PC
git clone / git fetch both repos, then: git checkout send-link
```

When merging `parallel-uplod` into `send-link` later, the only expected conflict is `backend/.env.example` (both
append lines at the end) — keep both blocks.

---

## 2. What was built

### 2.1 Send to Link Cloud — HLS streams (built and deployed; a finished stream after the migration fix not yet confirmed)

**Problem it solves:** copying a detected video's link from AJBrowser's Downloads page and pasting it into Link Cloud
gave 403. Reasons (all four apply):
1. AJBrowser's "Copy link" for detected media copies a **redacted** address (`Redactor.MediaUrl` replaces tokens with
   `[id]`) — `DownloadsViewModel.CopyLink`. Deliberate, so tokens never reach logs/clipboard.
2. An `.m3u8` is a **playlist**, not a video: hundreds of pieces to fetch, decrypt and join.
3. CDNs check **Referer/Origin/User-Agent/cookies**; Link Cloud sent none.
4. Tokens **expire** and are sometimes **tied to the viewer's IP**.

**Flow:** AJBrowser picker → "Send to Link Cloud" → `POST /api/jobs/hls` with
`{playlistUrl, audioUrl?, title, pageUrl?, headers, cookie}` → worker downloads pieces (SSRF-guarded client,
4 at a time, AES-128 decrypt, byte ranges, fMP4 init sections) → joins → FFmpeg `-c copy` to `.mp4` (merges separate
audio) → normal `files` row.

link-cloud files:
- `backend/src/services/hls/hlsParser.js` — pure parser (master/media, keys, maps, byte ranges, DRM/live refusal).
- `backend/src/services/hls/hlsDownloadService.js` — the job (progress, quota, retries keep finished pieces in
  `storage/.tmp/job-<id>/`, FFmpeg fallback to `.ts` if FFmpeg missing and single track).
- `backend/src/services/hls/hlsRequest.js` — strict validation (header allowlist, no CR/LF, lengths, SSRF on URLs).
- `backend/src/services/remoteErrors.js` — "refused (HTTP 403) … expired or IP-locked" message (shared with direct).
- `backend/src/services/httpClient.js` — `safeGet` gained `headers`, `cookie` + `cookieHost` (cookie re-checked
  **every redirect hop**, only sent to its own host), exact `range`, `remoteStatus` on errors.
- Migration `002_hls_jobs.sql`: `jobs.kind ENUM('http','hls')`, `jobs.title`.
- Worker: routes `kind:'hls'`; wipes `cookie/headers` from BullMQ job data when the job ends (`forgetSecrets`).
- Pause/Retry refused for HLS jobs (links expire); web UI hides those buttons and shows a "stream" badge + title.
- Dockerfile installs `ffmpeg`.

AJBrowser files:
- `AJBrowser.Core/LinkCloud/LinkCloudClient.cs` — login (token from `Set-Cookie: token=`, sent back by hand — a
  `CookieContainer` drops Secure cookies on plain http), 401 → re-login once, server error sentences, no secrets in
  messages. Tests: `AJBrowser.Core.Tests/LinkCloud/LinkCloudClientTests.cs`.
- `AJBrowser/Services/LinkCloudService.cs` — email+password encrypted with DPAPI (CurrentUser) in
  `Data\linkcloud.dat`; server URL in settings (`AppSettings.LinkCloudServerUrl`).
- `HlsDownloader.PrepareAsync(includeSeparateAudio: true)` — returns the separate audio playlist even without local
  FFmpeg (server merges).
- Settings page section "Link Cloud"; picker button + "Sending…" / success text.

### 2.2 Send to Link Cloud — direct video files (done, pushed on link-cloud; AJBrowser part uncommitted)

Picker rows like "854×480 · MP4 · 164 MB" get the button too. AJBrowser sends `POST /api/jobs` with
`{url, title, headers, cookie}` (same endpoint as the web form, extras optional).
- Headers + cookie are stored **in Redis per job** (`backend/src/services/jobSecrets.js`, key `job-secrets:<id>`,
  7-day TTL), never MySQL, never in queue data. Deleted on done/cancel/paused-expiry; kept after a final failure so
  **Retry** (copies them to the new job) and **Resume** work.
- `downloadService.openStream` sends them on every request incl. resume (Range); cookie only to the file's host.
- Not done for **yt-dlp rows** (see §5).

### 2.3 Uploads from your device (done on `send-link`: sequential; `parallel-uplod`: parallel)

- `send-link`: `POST /api/uploads {name,size,type}` → `PUT /api/uploads/:key/chunk?offset=N` (8 MB pieces, strictly in
  order, 409 returns real offset) → normal `files` row with `source_url='upload'`. Migration `003_uploads.sql`.
  Resume = choose the same file again (matched by name+size). Unfinished uploads reserve quota, expire after 24 h
  (hourly sweep in `index.js`). Web app: `frontend/src/components/UploadPanel.jsx` (drag & drop, retries, cancel,
  "Unfinished uploads" list). Rate limiter exempts piece PUTs.
- `parallel-uplod` (**untested in a browser**): numbered pieces written at fixed offsets (`r+`), any order,
  `upload_pieces` table records finished pieces (migration `004_parallel_uploads.sql`, `uploads.chunk_bytes`),
  `PUT /api/uploads/:key/pieces/:index`, panel sends `UPLOAD_PARALLEL` (default 4) at once. Old sequential uploads are
  converted automatically. The "last two pieces at once" race finishes the file exactly once.

---

## 3. Server / deployment facts

- Domain `https://link-cloud.abuwebdev.in` (Certbot HTTPS). VPS path `/home/ubuntu/link-cloud`. API on port **9090**,
  Docker compose with `network_mode: host` (`backend/docker-compose.yml`), MySQL + Redis on the host network.
- nginx site `/etc/nginx/sites-enabled/link-cloud`: SPA from `/var/www/link-cloud`, `/api/` → `127.0.0.1:9090`,
  `client_max_body_size 50M` (fine: uploads are 8 MB pieces). Optional upload block (regex **must be quoted** in
  nginx because of `{32}`):
  - send-link: `location ~ "^/api/uploads/[a-f0-9]{32}/chunk$" { … proxy_request_buffering off; … }`
  - parallel-uplod: `location ~ "^/api/uploads/[a-f0-9]{32}/pieces/\d+$" { … }`
- **Deploy sequence** (order matters — `docker compose run` does NOT rebuild):
  ```bash
  cd /home/ubuntu/link-cloud && git pull
  cd backend
  docker compose build
  docker compose run --rm api node src/db/migrate.js     # applies 002/003 (and 004 on parallel-uplod)
  docker compose up -d --force-recreate
  cd ../frontend && npm ci && npm run build && sudo cp -r dist/* /var/www/link-cloud/
  docker compose exec worker ffmpeg -version              # sanity check
  ```
- New `.env` keys (all optional, defaults shown): `FFMPEG_PATH=ffmpeg`, `HLS_SEGMENT_CONCURRENCY=4`,
  `HLS_SEGMENT_ATTEMPTS=3`, `UPLOAD_CHUNK_MB=8`, `UPLOAD_EXPIRY_MS=86400000`, `UPLOAD_PARALLEL=4` (parallel branch), `DOWNLOAD_CONNECTIONS=8`,
  `DOWNLOAD_PIECE_ATTEMPTS=3` (multi-connection downloads).
  Server uses `MAX_FILE_MB=0`, `USER_QUOTA_MB=0` (no limits) → recommended `MIN_FREE_DISK_MB=5120`.

---

## 4. Findings (things we learned — don't rediscover them)

1. **Copied links in AJBrowser are redacted on purpose** → always 403 when pasted. Send the real one (this feature).
2. **IP-locked links** (YouTube always, some others) can never be downloaded by the server — job says so. tnaflix and
   xHamster links were *not* IP-locked (server got data).
3. **Tube CDNs throttle each connection to ~playback speed.** tnaflix 480p: 166 MB / 25:43 ≈ 110 KB/s; observed a flat
   **118 KB/s**. 720p would be ~255 KB/s but 2.4× bigger → same ~25 min. A yt-dlp link goes to the same CDN, so it
   gives better quality, **not** more speed. Fix = several connections (§5.1).
4. **Upload ~1 MB/s while speedtest shows 99.5 Mbps up**: speedtest uses *many* connections to a nearby server; the
   upload panel used *one* to the VPS (latency + per-connection BSNL shaping). → parallel uploads (branch).
   The upload code has no speed cap.
5. **"Already up to date" from migrate** = the image was old (code not pushed/pulled, or not rebuilt). `docker compose
   run` uses the last built image.
6. **`Unknown column 'kind'`** (500 on Send) = migration not run.
7. **nginx regex with `{n}` must be quoted**; `nginx -t` catches it before reload.
8. dotenv strips inline `# comments` after values (`MAX_FILE_MB=0  # …` is fine). `0` = no limit.
9. AJBrowser **build fails with "file locked by AJBrowser"** while it's running — close it (or build to another `-o`).
10. AJBrowser working copies are **CRLF**; edit with tools that keep line endings (a Python rewrite turned files LF once).
11. AJBrowser has **no FFmpeg on the first PC** → the server's FFmpeg mux step was never run locally; the `.ts`
    fallback path was tested instead. First real check happens on the server.
12. Errors ≥500 are logged by `errorHandler` with the SQL, which can include a playlist URL with tokens.
13. On Windows a system service (svchost) can hold port **8000**, which the manual tests use for the fake CDN → ECONNRESET
    failures that have nothing to do with the code. Run a copy with 8000 replaced by 8443.

---

## 5. Remaining work / next steps (in suggested order)

### 5.1 Multi-connection downloads in link-cloud (built 2026-11-30, uncommitted, not yet tried on the server)
Done in `backend/src/services/pieceDownload.js` + `downloadService.js`. A fresh download asks for `bytes=0-`; a 206 with a
size ≥ 8 MB is split into pieces (4–64 MB) fetched over `DOWNLOAD_CONNECTIONS` (default 8, max 16) connections and
written at their offsets. 403/429/503 on an extra connection → that connection gives its piece back and stops (fewer
connections). Pause saves per-piece progress in `storage/.tmp/job-<id>/pieces.json` (no DB migration); resume continues
every piece; file changed size → starts over. Plain-file jobs only (HLS already uses `HLS_SEGMENT_CONCURRENCY`).
Tests: `scripts/manual-tests/multi-connection.test.js`. Original plan:

Split a file into N ranges (`DOWNLOAD_CONNECTIONS=8`) when the server supports `Range`, download in parallel, write at
offsets, remember per-part progress so **pause/resume still work**, fall back to 1 connection if ranges are
unsupported or the site rejects extra connections. Every connection sends the AJBrowser headers/cookie (host-scoped)
and goes through `safeGet` (SSRF guard). Expected ~8× on throttled tube sites. Touches `downloadService.js`
(`openStream`/`run`), job resume data (`partial_stored_name` → probably a per-part state), tests for pause/resume/drop.
User hasn't chosen the branch yet (`send-link` or a new one).

### 5.2 Send to Link Cloud on yt-dlp rows (for sites that don't IP-lock)
AJBrowser asks yt-dlp for the chosen format's real URL + `http_headers` (yt-dlp JSON), sends a direct job; when
picture and sound are separate, send both and let the server merge with FFmpeg. Won't work for YouTube (IP-lock).
Benefit = quality choice (e.g. 720p instead of the 480p direct row), not speed.

### 5.3 "Download here, then upload" (works everywhere, incl. YouTube/IP-locked)
AJBrowser downloads as today, then uploads the finished file via the upload API (use the parallel protocol).
Discussed as "option B"; not started.

### 5.4 Test & merge parallel uploads
Deploy `parallel-uplod` (migration 004), update the nginx location to `/pieces/N`, check speed. If it helps, merge
into `send-link`. If still slow, try `UPLOAD_PARALLEL=6–8`; if no change at all, the VPS/network is the bottleneck.

### 5.5 Earlier ideas (planned, not started)
- **Seedr folders in the Windows player**: admin-only `/api/seedr/{users,browse,stream}` in link-cloud reading seedr's
  library + `users.db` (read-only Docker mounts; folder names are seedr user ids → usernames from `users` table),
  new "Seedr" browser screen in link-cloud-windows. Open questions: admin-only?, `node:sqlite` (Node 22) vs
  `better-sqlite3`, thumbnails?, real seedr paths on the server.
- Alternative "Option A": sync seedr files into `files` rows (`source`, `external_path`) via read-only mount.
- Watch/inbox folder import, rclone for cloud drives, yt-dlp jobs on the server, bulk link paste with queueing
  (today >3 concurrent jobs get 429 instead of queuing).

### 5.6 Security to-dos
- **Redis**: weak password + `network_mode: host` → probably reachable on :6379. Set a strong `REDIS_PASSWORD`,
  `ufw deny 6379`. Matters more now (stream jobs briefly hold site cookies in Redis).
- **MySQL**: `DB_PASSWORD` is still the setup-guide placeholder → change in MySQL and `.env` together.
- **JWT_SECRET** was pasted into a chat once → optionally rotate (`openssl rand -hex 48`; everyone signs in again).
- **seedr-lite**: `seedr-server/.env.example` is committed with what looks like a real Gmail app password → revoke it,
  replace with a placeholder (it stays in git history). Also check the tracked `backup-working-torrent-implementation/
  seedr-server-backup/.env`.

---

## 6. Tests & how to run them

link-cloud has no test framework; these are standalone Node scripts with in-memory fakes for MySQL/Redis/queue (no
real database touched). Run from `backend/` (they use ports 8080 and 8000 for fake sites):

```bash
node scripts/manual-tests/hls-send.test.js          # 9 tests: decrypt/join, cookie host-scoping, master+audio, 403/DRM/live, resume after retry
node scripts/manual-tests/direct-send.test.js       # 6 tests: secrets in Redis only, CDN never gets the cookie, resume, retry/cancel
node scripts/manual-tests/parallel-uploads.test.js  # 10 tests — ONLY on the parallel-uplod branch (piece API)
node scripts/manual-tests/multi-connection.test.js  # 10 tests: split + intact, no-Range/small file = 1 request, 429 shrink, dropped connection, pause/resume per piece, file changed
```

AJBrowser: `dotnet test AJBrowser.Core.Tests` (803 tests at last run, 16 for Link Cloud).
Frontend: `cd frontend && npx vite build` (plus `npx oxlint src`; one known "setState in effect" warning, same pattern
as the existing Dashboard).

**Never verified for real yet:** FFmpeg mux on the server, a real site end to end after the direct-file change, the
upload panel in a browser, parallel uploads at all.
