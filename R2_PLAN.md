# Cloudflare R2 Storage – Implementation Plan

Status: **plan only, not built yet.**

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
INSERT files row (storage_location = 'local')
        │
        ├── video?  ──► storyboard job (FFmpeg reads the LOCAL file)
        │                     │ done (ready OR failed)
        │                     ▼
        └── not video ──► r2-upload job
                              │ 1. storage_location = 'uploading'
                              │ 2. multipart upload  files/<id>/<uuid><ext>
                              │ 3. HeadObject: size == size_bytes ?
                              │ 4. storage_location = 'r2', r2_key = ...
                              │ 5. delete local file
                              ▼
                        file served from R2
```

**Why the storyboard runs first:** FFmpeg needs the video on local disk, so we build the storyboard while the file is still there, then upload. If the storyboard fails, the upload still goes ahead, because a failed preview must not hold back storage.

## 4. Database – migration `007_r2_storage.sql`

```sql
ALTER TABLE files
  ADD COLUMN storage_location ENUM('local','uploading','r2') NOT NULL DEFAULT 'local' AFTER stored_name,
  ADD COLUMN r2_key VARCHAR(255) NULL AFTER storage_location,
  ADD COLUMN r2_uploaded_at TIMESTAMP NULL AFTER r2_key,
  ADD COLUMN r2_error VARCHAR(255) NULL AFTER r2_uploaded_at,
  -- storyboards
  ADD COLUMN storyboard_location ENUM('local','r2') NULL AFTER storyboard_error,
  ADD COLUMN storyboard_prefix VARCHAR(255) NULL AFTER storyboard_location,
  ADD COLUMN storyboard_manifest JSON NULL AFTER storyboard_prefix,
  ADD INDEX idx_files_storage (storage_location);
```

- Every existing row gets `storage_location = 'local'`, so nothing about current files changes.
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
| `src/queues/r2UploadQueue.js` | BullMQ queue `r2-uploads`, built like `storyboardQueue.js`: one job per file (`r2-<id>`), 5 attempts with exponential backoff, `enqueueUpload(fileId, {deleteLocal})` |
| `src/workers/r2UploadWorker.js` | Started from `downloadWorker.js` (as the storyboard worker is), so no new PM2 entry is needed. Runs the steps in section 3. On startup it re-queues rows stuck at `'uploading'` |
| `src/services/r2Migration.js` | Shared logic for moving existing files (section 8) |
| `src/scripts/r2Migrate.js` | CLI: `npm run r2:migrate` |
| `src/db/migrations/007_r2_storage.sql` | Section 4 |

### Changed files
| File | Change |
|---|---|
| `config/env.js`, `.env.example` | `r2` block |
| `services/storageService.js` | `isOnR2(file)`; `newR2Key(fileId, ext)` returns `files/<id>/<uuid><ext>` (no user file names in keys) |
| `services/downloadService.js` (~line 595), `hls/hlsDownloadService.js` (~458), `uploadService.js` (~151) | After the insert: videos keep calling `autoEnqueue` for the storyboard, which then starts the upload; everything else calls `r2UploadQueue.enqueueUpload` directly. Does nothing when R2 is off |
| `services/storyboardService.js` | (a) After sheets are built and R2 is on, upload them to `storyboards/<id>/<generatedAt>/`, save the manifest to the DB, delete the local folder and remove the old prefix. (b) When finished (ready **or** failed), queue the R2 upload of the video if it is still local. (c) **Regenerate for a video already on R2:** download it to `.tmp/sb-<id>`, run FFmpeg, then delete the temp copy. FFmpeg still only reads local files. (d) `readManifest` reads `storyboard_manifest` |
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

1. Migration, env config, `r2Service`, plus a small connection check at startup.
2. Upload queue and worker; hook into the three insert points (non-videos first).
3. `fileSend` redirect and proxy modes; trash purge.
4. Storyboards: manifest in the DB, upload sheets, proxy sheets, upload the video once the storyboard finishes, regenerate from R2.
5. Manual migration: service, API routes, CLI with dry-run.
6. Frontend: badges, actions, summary panel, player reload on error.
7. Docs: `.env.example`, `DEPLOY.md`, `DATABASE.md`.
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
