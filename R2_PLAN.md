# Cloudflare R2 Storage – Implementation Plan

Status: **steps 1–7 of 8 built** (see section 15 for what is done, how it differs from the original plan, and what is still open). Server and web app are complete: new files and their storyboards go to R2 automatically, existing files can be moved from the web app or the CLI, and the web app shows where each file lives with live upload progress. Docs are written. Left: real testing (8). Not yet tested against real MySQL, Redis or R2. **Migration 007 is required** before running this code.

## 1. Goal

- Each new file (from a link download, HLS stream or device upload) is **moved to R2 after it finishes**. Once the R2 copy is checked, the **local copy is deleted**.
- **Storyboards (seek-bar preview images) move to R2 too.** The server's disk then only holds work in progress.
- **Existing files are not moved or deleted automatically.** The user gets options to move them by hand (section 8).
- With R2 turned off (`R2_ENABLED=false`), the app works exactly as it does today, which is useful for local development.

## 2. Decisions made

| Topic | Decision |
|---|---|
| Local video after upload | Deleted, but only after R2 confirms the object exists and its size matches |
| Storyboard images | Stored on R2; the manifest moves into the database |
| Existing files | Moved only by hand: one file, selected files, or all, from the web app or a CLI script |
| Git | The user handles git. No git commands are run as part of this work |

## 3. How it works

```
download / HLS / upload finishes
        │
        ▼
INSERT files row ──► storyboard job queued (videos only)
        │
        ▼
storage_location = 'queued', r2-upload job added
        │ 0. storyboard queued/processing? wait (job delayed, re-checked
        │    every 60 s, and promoted the moment the storyboard finishes)
        ▼
                        r2-upload job
                              │ 1. storage_location = 'uploading'
                              │ 2. multipart upload  files/<id>/<uuid><ext>
                              │ 3. HeadObject: size == size_bytes ?
                              │ 4. storage_location = 'r2', r2_key = ...
                              │ 5. delete local file (unless r2_keep_local)
                              ▼
                        file served from R2
```

**Why the intent lives on the row:** `'queued'` and `r2_keep_local` are stored in the database, not only in the BullMQ job. If Redis loses a job, recovery re-queues every `'queued'`/`'uploading'` row and keeps the "keep local" choice. A manual **Generate now** on an existing file never moves it to R2.

**Why the storyboard runs first:** FFmpeg needs the video on local disk, so we build the storyboard while the file is still there, then upload. If the storyboard fails, the upload still goes ahead, because a failed preview must not hold back storage.

## 4. Database – migration `007_r2_storage.sql`

```sql
ALTER TABLE files
  ADD COLUMN storage_location ENUM('local','queued','uploading','r2') NOT NULL DEFAULT 'local' AFTER stored_name,
  ADD COLUMN r2_key VARCHAR(255) NULL AFTER storage_location,
  ADD COLUMN r2_uploaded_at TIMESTAMP NULL AFTER r2_key,
  ADD COLUMN r2_error VARCHAR(255) NULL AFTER r2_uploaded_at,
  ADD COLUMN r2_keep_local BOOLEAN NOT NULL DEFAULT FALSE AFTER r2_error,
  -- storyboards
  ADD COLUMN storyboard_location ENUM('local','r2') NULL AFTER storyboard_error,
  ADD COLUMN storyboard_prefix VARCHAR(255) NULL AFTER storyboard_location,
  ADD COLUMN storyboard_manifest JSON NULL AFTER storyboard_prefix,
  ADD INDEX idx_files_storage (storage_location);
```

- Every existing row gets `storage_location = 'local'`, so nothing about current files changes.
- `'queued'` = still local, waiting to upload. `r2_keep_local` = keep the local copy after uploading ("Copy to R2"); on an `'r2'` row it means a local spare exists.
- `stored_name` stays (it must be unique and is used for the local name). For R2 files it simply no longer points at anything on disk.
- `storyboard_manifest` replaces reading `index.json` from disk, for local and R2 storyboards alike.
- `schema.sql` gets the same columns so fresh installs match.

## 5. Configuration (`src/config/env.js`, `.env.example`)

```
R2_ENABLED=false
R2_ACCOUNT_ID=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET=link-cloud
R2_SERVE_MODE=redirect        # redirect | proxy  (see section 7)
R2_SIGNED_URL_TTL_SEC=21600   # 6 h – how long a signed video link works
R2_UPLOAD_CONCURRENCY=2       # files uploaded to R2 at once
R2_PART_SIZE_MB=16            # multipart part size
```

On startup, `R2_ENABLED=true` with missing keys stops the app with a clear message.

New packages: `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`, `@aws-sdk/s3-request-presigner`.

**The bucket stays private.** Nothing is publicly readable; every read goes through a signed link or through the API.

## 6. Backend changes, file by file

### New files
| File | Purpose |
|---|---|
| `src/services/r2Service.js` | S3 client for R2. `uploadFile(localPath, key, contentType)` (multipart, with progress), `headObject`, `deleteObject`, `deletePrefix`, `getObjectStream(key, range)`, `signedGetUrl(key, {fileName, contentType, inline})` |
| `src/queues/r2UploadQueue.js` | BullMQ queue `r2-uploads`, built like `storyboardQueue.js`: one job per file (`r2-<id>`), 5 attempts with exponential backoff. `enqueueUpload(fileId, {keepLocal})`, `onNewFile(fileId)`, `promote(fileId)`, `cancelUpload(fileId)` |
| `src/workers/r2UploadWorker.js` | Started from `downloadWorker.js` (as the storyboard worker is), so no new PM2 entry is needed. Runs the steps in section 3. On startup it re-queues `'queued'`/`'uploading'` rows with no live job |
| `src/services/r2Migration.js` | Shared logic for moving existing files (section 8) |
| `src/scripts/r2Migrate.js` | CLI: `npm run r2:migrate` |
| `src/db/migrations/007_r2_storage.sql` | Section 4 |

### Changed files
| File | Change |
|---|---|
| `config/env.js`, `.env.example` | `r2` block |
| `services/storageService.js` | `isOnR2(file)`; `newR2Key(fileId, ext)` returns `files/<id>/<uuid><ext>` (no user file names in keys) |
| `services/downloadService.js` (~line 595), `hls/hlsDownloadService.js` (~458), `uploadService.js` (~151) | After the insert and the storyboard `autoEnqueue`, call `r2UploadQueue.onNewFile` for every file. A video's job waits for its storyboard. Does nothing when R2 is off |
| `services/storyboardService.js` | (a) After sheets are built and R2 is on, upload them to `storyboards/<id>/<generatedAt>/`, save the manifest to the DB, delete the local folder and remove the old prefix. (b) When finished (ready **or** failed), `promote` the video's waiting R2 job (built in step 2). (c) **Regenerate for a video already on R2:** download it to `.tmp/sb-<id>`, run FFmpeg, then delete the temp copy. FFmpeg still only reads local files. (d) `readManifest` reads `storyboard_manifest` |
| `controllers/storyboardController.js` | `sheet`: when on R2, **proxy** the image from R2 through the API (small files; auth and cache headers stay exactly as today; no client changes) |
| `services/fileSend.js` | `sendInline` / `sendAttachment`: local behaves as today. On R2, mode `redirect` returns a 302 to a signed URL (with `response-content-type`, and `response-content-disposition` for downloads); mode `proxy` streams `GetObject` with the client's `Range` header passed through. **Timing-gap fix:** if the local file is missing (`stat`/`sendFile` ENOENT), read the row again; if it is now `'r2'`, serve from R2 instead of returning 404. This covers a request that read the row just before the upload worker deleted the local copy |
| `services/trashService.js` | `purge`: delete the R2 object and storyboard prefix as well as local files. If an upload is running, it notices the row is gone afterwards and deletes the object it just made |
| `controllers/fileController.js` | Add `storage_location` to `PUBLIC_COLUMNS`; new move-to-R2 routes (section 8) |
| `routes/files.js` | New routes |
| `routes/health.js` | Optional: report R2 reachability and the number of files waiting to upload |
| `package.json` | AWS SDK packages and the `r2:migrate` script |

Nothing changes in quota (based on `files.size_bytes`) or the free-disk check (still needed for downloads in progress).

## 7. Serving files

**`redirect` (default):** `/api/files/:id/stream`, `/download` and public share links check access as they do now, then reply `302 → signed R2 URL`. R2 handles Range requests natively, so seeking works and **video traffic no longer passes through the server**.

- Risk: a signed URL expires (default 6 h). A player paused longer than that gets a 403 when it seeks. Fix: the web `VideoPlayer` reloads `/stream` on error and seeks back to its position. The TTL can be configured (SigV4 allows up to 7 days).
- Share links: the signed URL lives at most as long as the TTL, and never past the share's own `expires_at`.

**`proxy` (fallback):** the API streams from R2. All bytes pass through the server, but behaviour is identical to today. Use it if any client has trouble with the redirect.

**Windows player:** works without changes. Section 14 explains why and lists the optional later-phase UI.

## 8. Existing files – manual options (nothing automatic)

Existing files stay `local` until the user acts. There are two places to do it.

### Web app (Dashboard / FileList)
- Each file shows a small badge: **Local**, **Uploading to R2 …%** or **R2**.
- **Per-file action menu** on local files:
  - **Move to R2**: upload, verify, then delete the local copy.
  - **Copy to R2 (keep local)**: upload and verify, but keep the local file. It is then served from R2, and the local copy is a spare.
- Files that are on R2 but still have a local copy get **Delete local copy**.
- **Bulk bar** (uses the existing multi-select / `POST /api/files/bulk` pattern): **Move selected to R2** and **Copy selected to R2**.
- **Storage panel** (near the UsageBar): "N files (X GB) still on local disk", with **Move all to R2** behind a confirmation dialog that shows the count and size.

### API (user's own files only)
```
POST /api/files/:id/r2        { deleteLocal: true|false }
POST /api/files/r2/bulk       { ids: [...], deleteLocal: true|false }
POST /api/files/r2/all-local  { deleteLocal: true|false }
DELETE /api/files/:id/local   (only when the file is verified on R2)
GET  /api/files/r2/summary    -> { local: {count, bytes}, uploading: n, r2: {count, bytes} }
```

### CLI (admin, all users), `npm run r2:migrate -- [options]`
```
--dry-run           list what would be moved, change nothing   (DEFAULT when no other flag)
--copy              upload + verify, keep local copies
--move              upload + verify, then delete local copies
--ids 12,15,40      only these files
--user 3            only this user's files
--limit 50          stop after N files
--storyboards       also move existing local storyboards
--delete-local-verified   delete local copies of files already verified on R2
```
The default is `--dry-run`, so running it by accident does nothing.

**Safety rules for every path:** a local file is deleted only when `HeadObject` size equals `size_bytes` **and** the user chose a move or delete. Trashed files are skipped. Files missing on disk are reported, not marked as uploaded.

## 9. Frontend changes (`frontend/src`)

- `api/client.js`: the new endpoints.
- `components/FileList.jsx`: storage badge, per-file actions, bulk actions, upload progress.
- `components/UsageBar.jsx` (or a small new `StoragePanel.jsx`): local vs R2 summary and the **Move all** button with confirmation.
- `components/VideoPlayer.jsx`: on a media error, reload `/stream` and seek back (covers expired signed URLs).
- Live upload progress through the existing SSE stream (`useJobStream`), the same way storyboard progress is sent.

## 10. Failures and recovery

| Situation | Handling |
|---|---|
| R2 unreachable or upload error | BullMQ retries 5× with backoff. The file stays `local` and keeps working; `r2_error` is set and shown with a **Retry** button |
| Worker restarts mid-upload | On startup, rows at `'uploading'` with no live job are re-queued. The multipart upload starts over, and unfinished parts are cleared by a bucket lifecycle rule (section 11) |
| File trashed while queued | The job checks `deleted_at` and skips. A purge during an upload deletes the object afterwards |
| Size mismatch after upload | The object is deleted, the job fails, and the local copy is kept |
| Local file missing (existing files) | Reported as an error; the row stays `local` |
| Request reads a row as `local` just before the worker deletes the local copy | `fileSend.js` re-reads the row on ENOENT and serves from R2 (section 6). The worker always sets `storage_location='r2'` **before** deleting the local file |
| R2 turned off later | R2 files still need the R2 keys to be served. Changing `R2_ENABLED` affects only **new** uploads; reads always use R2 when `storage_location='r2'`. This is documented clearly |

## 11. Cloudflare setup (manual, documented in `DEPLOY.md`)

1. Create the bucket, e.g. `link-cloud`. Leave public access **off**.
2. Create an R2 API token with **Object Read & Write** for that bucket only.
3. Add a lifecycle rule to abort incomplete multipart uploads after 1 day.
4. Optional: CORS on the bucket, allowing `GET`/`HEAD` from the site's origin. This is only needed if the web player ever sets `crossOrigin`, which it currently doesn't.
5. Put the keys in the server `.env` and set `R2_ENABLED=true`.

## 12. Build order

1. ✅ Migration, env config, `r2Service`, plus a small connection check at startup.
2. ✅ Upload queue and worker; hook into the three insert points (videos and non-videos, see section 15).
3. ✅ `fileSend` redirect and proxy modes; trash purge and restore.
4. ✅ Storyboards: manifest in the DB, upload sheets, proxy sheets, regenerate from R2. (Starting the video's upload once the storyboard finishes was already built in step 2.)
5. ✅ Manual migration: service, API routes, CLI with dry-run.
6. ✅ Frontend: badges, actions, summary panel, player reload on error.
7. ✅ Docs: `.env.example`, `DEPLOY.md`, `DATABASE.md` (and `RUNNING_LOCALLY.md`).
8. Testing (section 13).

Size: about 600–800 lines including frontend and CLI.

**Later phase (after the server side is live):** Windows player UI, section 14.2.

## 13. Test checklist

- [ ] R2 off: everything behaves exactly as before
- [ ] Plain download → storyboard → R2 → local file gone → plays and seeks in the web app
- [ ] HLS download and device upload follow the same path
- [ ] Non-video file → R2 directly → download works with the correct file name
- [ ] Share link (play and download) on an R2 file; an expired or revoked share still blocked
- [ ] Storyboard hover previews work for an R2 file; regenerate works for an R2 file
- [ ] Trash → restore → purge: the R2 object and storyboard prefix are gone after purge
- [ ] Kill the worker mid-upload → restart → upload finishes; local copy deleted only once verified
- [ ] Wrong R2 keys → uploads fail and retry, files keep playing from local disk
- [ ] `r2:migrate` dry-run changes nothing; `--copy` keeps local; `--move` deletes local only after verification
- [ ] Web "Move to R2", "Copy to R2", "Move all" and "Delete local copy"
- [ ] Windows player: play, seek and resumable download on an R2 file (redirect mode, then proxy mode)
- [ ] Signed URL expiry: short TTL (e.g. 60 s), pause, seek → the player recovers
- [ ] Timing gap: play a local file while its R2 upload finishes and the local copy is deleted → playback continues, no 404
- [ ] Windows player fallback (direct LibVLC streaming, no cache proxy) with a short TTL: check whether seeking after expiry fails (section 14.1)

## 14. Windows player (`D:\react\link-cloud-windows`)

### 14.1 Phase 1: no changes needed (checked against the code)

| Area | Why it keeps working |
|---|---|
| Streaming (`Services/StreamCacheProxy.cs`) | Every chunk request goes to `/api/files/:id/stream?token=…`. `SocketsHttpHandler` follows the redirect to R2 by default, so each request gets a **fresh** signed URL and the 6 h expiry never affects it. The Range probe (`bytes=0-0` → 206 + total size) is answered correctly by R2 |
| Expired or refused signed URL | A 403 from R2 lands in the existing `AuthRejectedException` → `renewUrl` path, which asks the API for a new link |
| "File changed" check (`EnsureSameFile`, ~line 889) | Today's local `sendInline` sends no ETag or Last-Modified, so a file moving from local to R2 mid-playback does not trip it. The size (`Content-Range` total) stays the same |
| Downloads (`ApiClient.cs:238`, `DownloadManager.cs`) | `HttpClientHandler` follows the redirect and keeps the `Range` header, so resume works. The login cookie is not sent to R2's host, which is correct because the signed URL needs none. The file name comes from `response-content-disposition` |
| Seek previews (`StoryboardService.cs`) | Sheets are proxied through the API (section 6), so URLs and responses are unchanged |
| File list (`Models/FileItem.cs`) | The new `storage_location` JSON field is ignored |

**Known risk, fallback path only:** when the cache proxy cannot start, the player streams directly with LibVLC. LibVLC may keep using the redirected R2 URL instead of returning to `/stream`, so seeking could fail once the signed URL expires (default 6 h). Mitigations, in order: longer `R2_SIGNED_URL_TTL_SEC`; `R2_SERVE_MODE=proxy`; or the phase 2 change below.

**Server rules this relies on:** keep R2 files' total size identical in `Content-Range`. In `proxy` mode, do not start sending a different ETag for a file that is already playing.

### 14.2 Phase 2 (later): optional UI, about 150–250 lines

| File | Change |
|---|---|
| `Models/FileItem.cs` | Add `storage_location`, `r2_progress`, `r2_error` |
| `Services/ApiClient.cs` | `MoveToR2Async(id, deleteLocal)`, `BulkMoveToR2Async(ids, deleteLocal)`, `DeleteLocalCopyAsync(id)`, `GetR2SummaryAsync()`, `GetR2ActiveAsync(ids)` |
| Server (to support it) | `GET /api/files/r2/active[?ids=]`, built like `/storyboards/active`, returning files that are uploading with live progress, plus the requested ids whatever their state |
| `Views/Panels/DetailsPanel.xaml(.cs)` | Storage row: **Local / Uploading to R2 …% / R2**, with the error and a **Retry** button |
| Library cards (`Models/FileCard.cs`, `LibraryView.xaml`) | Small storage badge |
| `Views/LibraryView.Actions.cs` + `MenuBuilder.cs` | Menu items **Move to R2**, **Copy to R2 (keep local)** and **Delete local copy**, for single and multi-select, with a confirmation dialog through `DialogHost` |
| Progress polling | Same pattern as storyboard progress: poll `r2/active` while anything is uploading, then stop |
| `Services/PlayerEngine.cs` (optional) | For direct LibVLC streaming only: on a 403 or open error, reopen from `BuildStreamUrl()` at the current position (covers the fallback risk in 14.1) |
| `Services/AppLog.cs` | Also redact `X-Amz-Signature=` / `X-Amz-Credential=` in case an R2 URL ever reaches the log |

## 15. Progress log

### Step 1: done
| File (under `backend/`) | What was done |
|---|---|
| `src/db/migrations/007_r2_storage.sql` | New. All columns from section 4, plus `'queued'` and `r2_keep_local` (see "Changes from the plan" below). **Not applied to any database yet.** Run `npm run db:migrate` |
| `src/db/schema.sql` | Same columns and index, so fresh installs match |
| `src/config/env.js` | `r2` block. Out-of-range values are adjusted: TTL at most 7 days, upload concurrency 1–8, part size 5–512 MB |
| `.env.example` | R2 section, `R2_ENABLED=false` by default |
| `package.json` | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`, `@aws-sdk/s3-request-presigner` installed |
| `src/services/r2Service.js` | New. `uploadFile` (multipart, progress, `abortController`), `putBuffer` (small bodies, for storyboard sheets), `headObject`, `deleteObject`, `deletePrefix` (refuses a prefix not ending in `/`), `getObjectStream(key, range)`, `signedGetUrl(key, {fileName, contentType, inline, expiresIn})` (`attachment` with a UTF-8 `filename*`), `checkConnection`, `startupCheck` |
| `src/index.js`, `src/workers/downloadWorker.js` | Call `r2.startupCheck()`. `R2_ENABLED=true` without keys stops the process and names the missing settings. If the keys are set, the bucket is checked in the background and the result is only logged |

Tested offline with dummy keys: signed URL host, expiry and file name; prefix guard; the startup check exits when keys are missing and continues when R2 is off.

### Step 2: done
| File (under `backend/`) | What was done |
|---|---|
| `src/queues/r2UploadQueue.js` | New. Queue `r2-uploads`, job id `r2-<id>`, 5 attempts, exponential backoff from 30 s. `enqueueUpload(fileId, {keepLocal})` sets the row to `'queued'` (only from `'local'`/`'queued'`) and adds the job. `addJob` (used by recovery), `onNewFile(fileId)` (no-op when R2 is off, never throws), `promote(fileId)`, `cancelUpload(fileId)`, `createQueueEvents()` (for step 6) |
| `src/workers/r2UploadWorker.js` | New. Steps in section 3. A video whose storyboard is `queued`/`processing` waits through `moveToDelayed` (60 s), which uses no attempt. Reuses an earlier attempt's `r2_key`. Sets `'r2'` before deleting the local copy. If the local delete fails, it sets `r2_keep_local = 1` instead of failing. A missing local file, or a local size different from `size_bytes`, fails at once with no retries. After the last attempt the row goes back to `'local'` with `r2_error`. If the row was purged mid-upload, the new object is deleted. On shutdown, running uploads are aborted and their rows return to `'queued'`. On startup, it re-queues `'queued'`/`'uploading'` rows (not trashed) with no live job. It is not started if the R2 keys are missing. Exports `processJob` for tests |
| `src/workers/downloadWorker.js` | Starts and stops the R2 upload worker alongside the storyboard worker |
| `src/services/downloadService.js`, `hls/hlsDownloadService.js`, `uploadService.js` | `r2Uploads.onNewFile(fileId)` right **after** `storyboards.autoEnqueue` (that order matters: the storyboard must be marked `queued` first, so the upload waits for it) |
| `src/services/storyboardService.js` | On `ready` and on `failed`, `r2Uploads.promote(fileId)` so a waiting upload starts at once. This never creates a job |
| `src/services/storageService.js` | `isOnR2(file)`, `newR2Key(fileId, ext)` → `files/<id>/<uuid><ext>` |

Tested with stubbed DB, BullMQ and R2: move; copy (keep local); waiting for the storyboard; local file missing; retryable error and then the final attempt; trashed; existing (`'local'`) file skipped; purged during the upload. **Not yet run against real Redis, MySQL or R2** (Redis was not running locally).

### Step 3: done
| File (under `backend/`) | What was done |
|---|---|
| `src/services/fileSend.js` | Rewritten. Local files: opened **before** responding (`fs.promises.open`), so the worker deleting the local copy mid-response can't break it. If opening fails, `movedToR2()` re-reads the row and serves from R2 when it is `'r2'` now, otherwise 404. `sendAttachment` does the same on `res.download`'s ENOENT. R2 `redirect`: 302 to a signed URL with `Cache-Control: no-store`; a download gets `response-content-disposition` under `downloadName()`. R2 `proxy`: `GetObject` with the validated Range, then 206/`Content-Range`/`Content-Length` and 416 handling; **no ETag/Last-Modified** (section 14.1); 502 with a readable message if R2 can't be reached; HEAD sends headers without reading the body. New option `{ notAfter }` caps the signed URL's lifetime (share expiry); an already-expired share returns 404. **Signature change:** `sendAttachment(req, res, file, opts)` (was `(res, file)`) |
| `src/controllers/fileController.js` | `download` uses the new signature. `restore` and bulk `restore` call `trash.afterRestore(ids)` |
| `src/controllers/shareController.js` | `findByToken` also selects `s.expires_at AS share_expires_at`; stream and download pass it as `notAfter` |
| `src/services/trashService.js` | `purge(file)` re-reads the row (callers may pass only `{id}`), cancels the R2 upload and storyboard jobs, deletes `r2_key` (whenever it is set, even on a non-`'r2'` row) and the `storyboards/<id>/` prefix, then the local file, local storyboard and row. **If R2 fails, it throws 502 before anything is deleted**, so nothing is orphaned and the sweep retries later. New `afterRestore(ids)` re-queues restored rows at `'queued'`/`'uploading'`. The sweep counts only successful purges |
| `src/middleware/errorHandler.js` | `err.expose` shows a 5xx's message instead of "Internal server error" (used by the purge 502) |

Tested against a real Express server with a stubbed DB and dummy R2 keys (signing works offline):
- local full, range, suffix range, 416, HEAD, download (with range);
- R2 redirect stream and download (signed URL, content type, disposition); TTL capped by a share expiring in 90 s, already-expired share → 404;
- R2 proxy full, range (passed to R2 as `bytes=3-6`), 416, download with range, no ETag;
- timing gap for stream and download (row now `'r2'` → 302); missing and not on R2 → 404;
- purge of an R2 file with an R2 storyboard; purge with R2 unreachable (throws, local copy and row kept); restore re-queues.

**Small behaviour change for local files:** a range whose end is past the file (e.g. `bytes=5-999` on a 10-byte file) is now clipped to the file's end (206) instead of 416, as RFC 7233 and R2 do. A start past the end is still 416.

### Step 4: done
| File (under `backend/`) | What was done |
|---|---|
| `src/services/storyboardService.js` | **Source:** new `prepareSource(file)`. A `'local'` row reads the stored file as before. Any other state hard-links the local file into `.tmp/sb-<id>/` first, so the upload worker deleting the original mid-run can't break FFmpeg (if hard links fail, it reads the original). With no local file but the video on R2, it checks free disk, then downloads to `.tmp/sb-<id>/` (size-checked, cancelled on worker shutdown). The temp copy is deleted as soon as FFmpeg is done. **Where the sheets go:** to R2 at `storyboards/<id>/<generatedAt>/` (sheets + `index.json`) when R2 is configured and the video is not `'local'`; otherwise to local disk as before. If the R2 upload of the sheets fails, the storyboard is kept on local disk and is still `ready`. **Finish:** one `UPDATE` sets `ready` plus `storyboard_location`, `storyboard_prefix` and `storyboard_manifest`; 0 rows means the file was purged, so the new images (local and R2) are deleted. The previous R2 version is deleted after the switch. New `moveToR2(fileId)` moves a ready local storyboard to R2, guarded so a regeneration meanwhile wins. `readManifest(row or id)` reads `storyboard_manifest` (parsed object from MySQL, or text from MariaDB), falling back to `index.json` on disk for storyboards made before migration 007. New `sheetKey(file, sheet)` |
| `src/controllers/storyboardController.js` | `manifest` reads it from the row. `sheet` proxies the image from R2 when `storyboard_location = 'r2'` (same URL, auth and `Cache-Control`; `Content-Type: image/jpeg`; 502 with a readable message if R2 is down); local storyboards are served as before |
| `src/workers/r2UploadWorker.js` | After a video is verified on R2, calls `storyboardService.moveToR2()` (failure only logged; the storyboard stays local and still works) |
| `src/services/r2Service.js` | New `downloadToFile(key, dest, {expectedSize, abortSignal})` |
| `src/services/storageService.js` | New `storyboardSourceDir(id)` → `.tmp/sb-<id>`; `removeStoryboard` also removes it |

Tested with **real FFmpeg** on a generated 20 s video, with a stubbed DB and in-memory R2:
- local video → local storyboard; manifest in the DB and `index.json` on disk; `readManifest` from DB text and from disk only;
- `moveToR2` → objects uploaded, local folder removed, `sheetKey` correct; a second call does nothing;
- regenerate with the video only on R2 → downloaded, built, uploaded, old R2 version deleted, temp copy cleaned up;
- local copy deleted right after the hard link (row `'uploading'`) → generation still succeeds;
- local video missing → `failed`, upload promoted;
- file purged while generating → new R2 images deleted, nothing left behind.

The controller's R2 sheet path was only syntax-checked, not run.

### Step 5: done
| File (under `backend/`) | What was done |
|---|---|
| `src/services/r2Migration.js` | New. `queueFiles(ids, {keepLocal, userId})` sends files through the **normal upload queue and worker** (same verify-then-delete, retries, progress). Per file: `'local'` → queued, only if the local file really exists (otherwise `r2_error = 'Local file is missing'` and skipped); `'queued'`/`'uploading'` → only the Move/Copy choice is updated (the worker reads it again before deleting); trashed, already on R2, not found or someone else's → skipped with a reason. Returns `{queued, skipped: [{id, reason}]}`. Also `localFiles()`, `filesWithLocalCopy()`, `deleteLocalCopy(file)` (only for `'r2'` rows, and only after `HeadObject` size equals `size_bytes`; otherwise 409 and the local copy is kept), `summary(userId)`, `moveStoryboards()`. Loads the queue and storyboard modules on first use, so a dry run needs no Redis |
| `src/controllers/r2Controller.js` | New. The five routes from section 8, logged-in user's own files only. `deleteLocal` must be a boolean; **if left out, it means Copy (keep local)**, the non-destructive choice. `POST /:id/r2` is also the **Retry** for a failed upload. Errors carry readable reasons (409 "Not queued: already on R2", 503 "Cloud storage (R2) is not set up on this server") |
| `src/routes/files.js` | `GET /r2/summary`, `POST /r2/bulk`, `POST /r2/all-local`, `POST /:id/r2`, `DELETE /:id/local`, placed before the other `/:id` routes |
| `src/middleware/rateLimit.js` | New `r2Limiter`: 120 requests per 10 minutes per user |
| `src/controllers/fileController.js` | `PUBLIC_COLUMNS` now includes `storage_location`, `r2_error`, `r2_keep_local` (sent as a boolean). The Windows player ignores them |
| `src/scripts/r2Migrate.js`, `package.json` | New `npm run r2:migrate`. Options from section 8, plus `--no-wait`. **Default is a dry run** (also when no action flag is given): lists files, sizes and missing local files. `--copy`/`--move` queue the files, then wait and print progress until each one is on R2 or failed (with the reason). Warns if nothing moves for 2 minutes and no upload is running ("Is the worker running?"). `--storyboards` moves local storyboards of files already on R2. `--delete-local-verified` deletes local spares, each after an R2 check. Bad options exit with the usage text |

`summary` returns `{ local: {count, bytes, failed}, uploading: {count, bytes}, r2: {count, bytes, with_local_copy}, r2_configured }`. That is a little more than section 8 lists: `failed` drives the Retry hint, `with_local_copy` the "Delete local copies" hint, and `r2_configured` lets the web app hide the R2 actions when the server has no keys.

Tested with stubs:
- `queueFiles` with every case (local, missing on disk, trashed, on R2, uploading, another user's, nonexistent);
- `deleteLocalCopy` verified, R2 size wrong (kept) and not on R2 (refused);
- `summary` totals;
- the CLI: argument errors; default dry run for all users and with `--user`; `--delete-local-verified --dry-run`. A dry run does not load the Redis queue.

**Not run:** the HTTP routes themselves (only syntax-checked), and `--copy`/`--move` waiting, which needs a real worker.

### Step 6: done
**Server (for live progress)**
| File (under `backend/`) | What was done |
|---|---|
| `src/services/r2Events.js` | New, like `storyboardEvents.js`. Forwards the worker's `job.updateProgress` snapshots (`{file_id, user_id, status: 'uploading' \| 'r2' \| 'local', progress, error}`) to SSE subscribers and keeps live percentages in memory. `withLive(row)` adds `r2_progress` to `'queued'`/`'uploading'` rows |
| `src/index.js` | Starts `r2Events` |
| `src/controllers/jobController.js` | The dashboard's `/api/jobs/events` stream also sends `event: r2` (not on per-job streams) |
| `src/controllers/fileController.js` | `toPublic` adds `r2_progress` through `r2Events.withLive`, so file listings show live upload percentages |

**Web app**
| File (under `frontend/src/`) | What was done |
|---|---|
| `api/client.js` | `queueToR2`, `queueManyToR2`, `queueAllLocalToR2`, `deleteLocalCopy`, `getR2Summary` |
| `hooks/useJobStream.js` | Third handler for `r2` events |
| `components/StoragePanel.jsx` | New, under the UsageBar. Local / Uploading / R2 counts and sizes, failed-upload and local-spare hints, **Move all to R2** behind a confirmation with count and size. **Hidden when the server has no R2 keys** (`r2_configured: false`) or no R2 support (404) |
| `components/FileList.jsx` | Storage badge per file: Local, Local · R2 upload failed (error on hover), Waiting for R2, Uploading to R2 N% (with a progress line), R2, R2 + local copy. A **Storage ▾** menu per file: Move to R2, Copy to R2 (keep local), Retry R2 upload (repeats the earlier Move/Copy choice), Delete local copy (with confirmation). **Checkboxes + bulk bar** (Select all, Move selected (confirmation), Copy selected, Clear) with a "Queued N, skipped M: reasons" notice. All R2 controls only appear when R2 is configured |
| `pages/Dashboard.jsx` | Loads the summary with the file list; applies live `r2` events (and reloads the list and totals when an upload finishes or gives up); polls the file list every 16 s while any file is waiting or uploading, as a fallback for a dropped stream |
| `components/VideoPlayer.jsx` | On a network/source error (not a decode error), saves the position and play state, calls `load()` to fetch `/stream` again (which hands out a fresh signed link), then seeks back and resumes. At most once per 20 s, so a file that really can't play still shows its error |
| `utils/format.js` | `summarizeSkipped(skipped)` → "already on R2 (2), local file is missing (1)" |
| `App.css` | Badge, bulk bar, checkbox, secondary button and drop-down menu styles, using the existing colour variables (light and dark) |

Checked: `oxlint` (no new warnings; 3 earlier ones remain) and `vite build` pass; backend files pass `node --check`. **Not yet viewed in a browser** or run against a real server.

The web app had no multi-select before (the plan assumed one); the checkboxes and bulk bar are new.

### Step 7: done
| File | What was added |
|---|---|
| `backend/.env.example` | R2 section (written in step 1) |
| `DEPLOY.md` | New **§8 Cloudflare R2 storage**: bucket setup (private bucket, bucket-scoped Object Read & Write token, lifecycle rule for incomplete multipart uploads, CORS not needed); `.env` settings with a table; the first deploy with R2 (build → migrate → `.env` → recreate, with the tip to deploy with keys but `R2_ENABLED=false` first); healthy log lines and a SQL check; moving existing files from the web app and with `r2:migrate` inside the container; a failure/recovery table; turning it off. Also updated: the overview, §3 bad-signs table, §5 (previews on R2, regenerate from R2), §6 (uploads retried after a restart). Notes that a future CSP must allow `https://*.r2.cloudflarestorage.com` in `media-src` |
| `backend/DATABASE.md` | New **§3a Migrations** (`db:migrate`, `schema_migrations`, order relative to new code) and **Storage columns (Cloudflare R2)**: every new column explained, useful SQL checks, a warning not to edit `storage_location`/`r2_key` by hand, and a backup note (the DB is the only map from files to R2 objects) |
| `backend/RUNNING_LOCALLY.md` | New **Cloudflare R2 (optional)**: off by default; use a separate test bucket; short TTL for testing the player's recovery |

Checked while writing: both compose files load `.env` through `env_file`, so the R2 settings reach the containers without changes; the Docker image's `npm ci --omit=dev` installs the AWS SDK (regular dependencies); neither nginx nor the API sets a CSP that would block the redirect to R2.

### Changes from the plan
1. **`'queued'` state added** to `storage_location`. Every new file is marked `'queued'` right away (when R2 is on), instead of the storyboard queuing the upload when it finishes. The video's upload job waits for the storyboard itself. Why: if Redis lost the job, the intent was gone. A manual "Generate now" also could not tell a new file from an existing one, so it could have moved an existing file automatically. Recovery now uses `'queued'`/`'uploading'` rows.
2. **`r2_keep_local` column added.** "Copy to R2 (keep local)" is stored on the row instead of in job data (`{deleteLocal}`), so it survives a lost job. On an `'r2'` row it means a local spare exists. Step 5 uses it for **Delete local copy**.
3. **Videos are hooked in step 2 too**, not only non-videos, since waiting on the storyboard is handled inside the job.
4. **Storyboards follow the video.** Sheets go to R2 only when the video is on R2 or on its way, not whenever `R2_ENABLED` is on, so a purely local file keeps a local storyboard. The upload worker moves an existing local storyboard along with its video.
5. **`index.json` is also uploaded** next to the sheets on R2 (not in the plan). It is not read by the server (the manifest comes from the DB), but makes a prefix self-describing.
6. **Manual moves use the upload queue.** The CLI does not upload by itself; it queues and waits, so the worker process must be running. This keeps one code path for every upload.
7. **`deleteLocal` defaults to Copy** when the client leaves it out.

### Open items for later steps
- ~~Step 3, trash restore and purge~~: done.
- **Optional, not built:** `routes/health.js` reporting R2 reachability and the number of files waiting to upload (section 6).
- ~~Step 4, Generate now during an upload, and regenerating from R2~~: done (hard link, R2 download).
- ~~Step 5~~: done. `--storyboards` covers files on R2 whose storyboard is still on local disk (made before step 4); files moved through the worker take theirs along.
- ~~Step 6~~: done.
- **Windows player phase 2 (section 14.2):** `GET /api/files/r2/active` is not built yet. The file listing already includes `r2_progress`, so it is optional.
- **Step 6:** forward upload progress to SSE. The worker already reports `{file_id, user_id, status, progress, error}` through `job.updateProgress`, and `createQueueEvents()` exists; an `r2Events.js` like `storyboardEvents.js` is still needed.
- **Before turning R2 on:** apply migration 007, and test steps 1–2 against real Redis, MySQL and an R2 bucket.

