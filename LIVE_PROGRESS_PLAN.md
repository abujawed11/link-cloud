# Live Progress Plan: smoother R2 upload progress + polling only as a fallback

Status: **A1–A3, B0–B3 built (not yet deployed or tested). B0 result: the SDK reports once per finished part on Node (lib-storage 3.1184.0), so B1 + B2 apply; B4 only if testing still looks jumpy. Part C not started.**
Repos: `D:\react\link-cloud` (server + web) and `D:\react\link-cloud-windows\LinkCloudPlayer` (Windows player).
Related: `SSE_PLAN.md` (steps 1–3 built, step 4 = Windows storyboard events), `R2_PLAN.md`.

---

## 1. Goals

1. **R2 upload progress looks smooth and detailed** on the web dashboard: one decimal (`42.7%`), updates about twice a second, and upload speed.
2. **No useless polling while SSE is healthy.** Polling runs only while the stream is down.
3. **A stream that looks open but is dead is still caught.** Today, polling is the only thing that covers this on the web.
4. **The upload itself is not slowed down or put at risk**, and the Windows player keeps working, including older installed versions.

---

## 2. What the code does today

### 2.1 Download progress (already good)
- `backend/src/services/downloadService.js:460` `countBytes()` runs for every chunk and reports at most every 500 ms (`EVENT_INTERVAL_MS`).
- Path: worker → `bullJob.updateProgress()` → Redis → `queueBridge.js` → `jobEvents` → SSE `event: progress` → `useJobStream.js`.
- This is real push. Nothing to change apart from the polling in 2.3.

### 2.2 R2 upload progress (coarse)
- `backend/src/workers/r2UploadWorker.js:104-109`:
  ```js
  const pct = total ? Math.min(99, Math.floor((loaded / total) * 100)) : 0;
  if (pct > lastPct) { lastPct = pct; push('uploading', pct); }
  ```
  - `Math.floor` means whole numbers only.
  - An update is sent only when the percentage goes up by 1 or more.
- `backend/src/services/r2Service.js:77`: `onProgress` comes from the AWS SDK's `httpUploadProgress`. As far as we know, that fires when a **whole part finishes**, not while its bytes are being sent. Part size is 16 MB (`env.js:131`, `R2_PART_SIZE_MB`) and 4 parts upload in parallel (`queueSize: 4`).
  - Not yet verified against the installed SDK version: `node_modules` isn't installed in this checkout. Checked in step B0 below.
- `backend/src/services/r2Events.js` keeps the last number per file and adds it to `GET /api/files` as `r2_progress`.
- Web: `Dashboard.jsx:92` `applyR2` patches the file. `FileList.jsx:59` shows `Uploading to R2 ${f.r2_progress}%`, and line 288 sets the bar width.
- **There's no speed field.**

### 2.3 Polling on the web (runs all the time)
- `Dashboard.jsx:153-158`: `loadJobs()` runs every **8 s** (`POLL_MS`), whatever state the stream is in.
- `Dashboard.jsx:146-151`: `loadFiles()` runs every **16 s** while any file is `queued`/`uploading` for R2. That's 3 requests per tick: `/files`, `/jobs/usage`, and the R2 summary.
- `loadJobs` also calls `loadFiles` when the number of finished jobs changes. SSE already covers this: `applyProgress` → `loadFiles` when a job reports `done`.
- `useJobStream.js` doesn't tell the page whether the stream is up. It has no `onerror` handling and no connected state.
- The server's heartbeat is a comment line (`jobController.js:342`, `': ping\n\n'` every 25 s). **Browsers drop comment lines before they reach page code**, so the page can't tell from it that the stream is alive. On the web, polling is the only protection against a stream that looks open but is dead.

### 2.4 Windows player (checked, `D:\react\link-cloud-windows\LinkCloudPlayer`)
- `Services/LiveEvents.cs` reads the stream itself (raw `HttpClient`, line by line). It isn't a browser `EventSource`.
  - **Its 60 s watchdog resets on every line received, including the `: ping` comment** (lines 139-160). So it already detects dead streams, and the heartbeat works for it.
  - **Unknown event names are ignored** (`Dispatch` switch, line 214). A new `event: ping` is safe for current *and* older installed versions.
  - Handles `hello`, `library`, `storyboard`. **Ignores `progress`, `r2`, and `media-info`.**
  - Reconnects with backoff. On reconnect, `MainWindow.CatchUpAsync` → `LibraryStore.ReconcileAsync`.
- It **never reads `r2_progress` or `storage_location`**: grep finds no use in any model, and `System.Text.Json` ignores unknown fields. **Decimal R2 progress can't break it.**
- **Watch out:** `StoryboardEventData.Progress` is `int?` (`LiveEvents.cs:261`). A decimal there would make the event fail to parse (it would be logged and dropped). **This plan must not change storyboard progress to decimals.**
- It has its own polling, but only while something is in progress:
  - `StoryboardService.cs`: every 3 s while any storyboard is queued/processing. `SSE_PLAN.md` step 4 is to replace this with the `storyboard` events `LiveEvents` already receives.
  - `MediaInfoSync.cs`: every 4 s while any thumbnail/media info is queued/processing. The server already sends `media-info` events, but the player ignores them.
  - `ProgressSync.cs` (15 s / 30 s) sends the user's watch position *to* the server. It isn't status polling and stays as it is.

---

## 3. Will this slow down or break uploads?

| Change | Effect on the upload |
|---|---|
| Decimals instead of whole numbers | None: only the reported number changes |
| Sending an update every 500 ms | Negligible: a small Redis message, the same rate downloads already use without trouble |
| Adding speed | Negligible: a few subtractions per update |
| `push()` failing | None: it already swallows errors (`.catch(() => {})`, `r2UploadWorker.js:72`) |
| Size check, `uploading → r2` order, local copy deletion | **Unchanged** |
| Lowering `R2_PART_SIZE_MB` | **Not done.** More requests = slightly slower, and with 5 MB parts the 10,000-part limit caps files at about 50 GB |
| Counting bytes as the local file is read | **Rejected.** The SDK reads up to about 64 MB ahead (4 × 16 MB), so the bar would run ahead and then stall: inaccurate |

---

## 4. Part A: polling only while SSE is down

### A1. Server: a heartbeat the browser can see (`backend/src/controllers/jobController.js`)
- Replace the comment heartbeat with a named event:
  ```js
  const heartbeat = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 25000);
  ```
- Add `ping_ms: 25000` to the `hello` data, so a client knows this server sends visible pings:
  ```js
  res.write(`event: hello\ndata: ${JSON.stringify({ server_time: ..., ping_ms: 25000 })}\n\n`);
  ```
- Windows: no change needed. Any line resets its watchdog, and `ping` is ignored as an unknown event. Older installed versions behave the same.
- Nginx: unchanged (`X-Accel-Buffering: no` already set).

### A2. Web: the stream reports its state (`frontend/src/hooks/useJobStream.js`)
- Add an `onStatus(connected: boolean)` callback, or return `connected` state.
  - Connected = received `hello`.
  - Disconnected = `source.onerror`, or the watchdog fired.
- **Watchdog:** any event (`hello`, `ping`, `progress`, `r2`, …) resets a timer of `3 × ping_ms`, about 75 s. When it fires: `source.close()`, report disconnected, and open a new `EventSource` after 3 s. Its `hello` then counts as a reconnect, so `onReconnect` reloads.
- **Compatibility with an older server:** if `hello` has no `ping_ms`, the server only sends comment pings the page can't see. In that case **turn the watchdog off** (otherwise it would drop a healthy stream every 75 s) and keep polling on, as today.
- Close cleanly on unmount (timers + source).

### A3. Web: poll only while the stream is down (`frontend/src/pages/Dashboard.jsx`)
- New state `streamUp` (from A2). It starts `false`, so polling runs until the first `hello` arrives.
- The 8 s `loadJobs` interval runs **only when `!streamUp`**.
- The 16 s R2 interval (`r2Busy`) runs **only when `r2Busy && !streamUp`**.
- Keep the one-time `loadJobs()` + `loadFiles()` on mount.
- Keep `onReconnect` (it reloads both lists after a gap). The watchdog reconnect from A2 goes through this too.
- Fix the comment at the top of the file (`// SSE carries live progress; polling is the fallback...`) to say what the code now does.

### A4. Result
| Stream state | Web polling |
|---|---|
| Healthy | **None** |
| Dropped (error) | Every 8 s until `hello`, then one catch-up reload |
| Looks open but dead (no error) | Detected in about 75 s → reconnect → catch-up reload |
| Older server without `ping_ms` | Same as today (polling on) |

---

## 5. Part B: smooth, detailed R2 upload progress

### B0. Check first (before any code)
- On the server: `npm ls @aws-sdk/lib-storage` to get the version, then upload a 200 MB+ file and log every `httpUploadProgress` call (time + `loaded`).
  - **Fires once per part:** use B1 + B2. With a VPS→R2 link at tens of MB/s, a 16 MB part finishes several times a second, so updates are already frequent and decimals make a visible difference.
  - **Fires during a part:** even better. B1 + B2 still apply unchanged.
- Note the number of updates per second we see. That decides whether B4 is needed.

### B1. Worker: decimals, sent by time (`backend/src/workers/r2UploadWorker.js`)
- Replace the "only when the whole number goes up" rule:
  ```js
  const EVENT_INTERVAL_MS = 500;
  let lastEvent = 0;
  onProgress: (loaded, total) => {
    const pct = total ? Math.min(99.9, Math.round((loaded / total) * 1000) / 10) : 0;
    const now = Date.now();
    if (now - lastEvent < EVENT_INTERVAL_MS) return;
    lastEvent = now;
    push('uploading', pct, null, { bytes_uploaded: loaded, bytes_total: total, speed_bps: speed(loaded, now) });
  }
  ```
- `speed()`: a rolling 5 s window, the same idea as `downloadService.js:451` `speedBps()`.
- Cap at 99.9. Only the final `push('r2', 100)` reports 100.
- Extend `push(status, progress, error, extra = {})` so the new fields go into the snapshot. Error and terminal pushes stay the same.
- **Throttle and progress never cross:** `push` is fire-and-forget, and the final `push('r2', 100)` comes after `uploadFile` resolves, so no late `uploading` update can arrive after `r2`. Out-of-order delivery isn't possible: one BullMQ job's progress events go through one Redis stream in order.

### B2. Server: pass the new fields through (`backend/src/services/r2Events.js`)
- `live` stores the snapshot `{ progress, bytes_uploaded, bytes_total, speed_bps }`, not just the number.
- `withLive(row)` adds `r2_progress`, plus `r2_speed_bps` while `uploading`, so a page that just loaded or polled also gets the decimal value and the speed.
- The SSE `r2` event already forwards the whole snapshot, so no change in `jobController.js`.

### B3. Web: show it (`frontend/src/pages/Dashboard.jsx`, `frontend/src/components/FileList.jsx`)
- `applyR2` copies `speed_bps` → `r2_speed_bps` along with `r2_progress`.
- `FileList.jsx:59`: `Uploading to R2 ${Number(f.r2_progress || 0).toFixed(1)}%`, plus ` · ${formatSpeed(f.r2_speed_bps)}` when it's above zero. Reuse the existing speed formatter (UploadPanel already has `formatSpeed`; move it to a shared util if it lives in the component).
- `FileList.jsx:288`: the bar width already accepts decimals. Add a short CSS `transition: width 0.4s linear` so the jumps between parts look smooth (display only).
- Optional: ETA from `bytes_total - bytes_uploaded` and speed, like UploadPanel.

### B4. Only if B0 shows updates are too coarse: per-byte progress (separate decision)
- Run the multipart upload ourselves with `@aws-sdk/client-s3` (`CreateMultipartUpload` / `UploadPart` / `Complete` / `Abort`). Each part's body is `fs.createReadStream(path, { start, end })` piped through a counting `Transform`. The socket pulls the data, so the count follows what has actually been sent (with only about 64 KB of buffer).
- Cost: about 100–150 lines, plus our own retry/abort/cleanup handling, which the SDK does for us today. **More risk to the upload itself**, so only do it if B1–B3 still look jumpy.

### B5. Windows player
- **No change needed.** It doesn't use `r2` events or `r2_progress` (see 2.4).
- Showing R2 progress in the player is `R2_PLAN.md` §14.2 and is out of scope here.

---

## 6. Part C (optional): the same idea in the Windows player

Not required for A or B. Listed because it's the same "poll only while the stream is down" idea.

- **C1 = `SSE_PLAN.md` step 4**, already planned: `StoryboardService` takes `LiveEvents.StoryboardChanged` and polls only while `!LiveEvents.IsConnected`. Do it under SSE_PLAN, not again here.
- **C2 (new):** `LiveEvents` handles `media-info` (`{ file_id, media_status, media_info, duration_ms, thumb_generated_at, error }`) and raises `MediaInfoChanged`. `MediaInfoSync` applies it through `LibraryStore.ApplyMediaInfo` and polls only while the stream is down.
- After a reconnect, both services poll once for whatever they're still watching, to catch anything missed.

---

## 7. Build order

1. ✅ **B0** check the SDK's progress behaviour on the server.
2. ✅ **A1** server heartbeat + `ping_ms` (server, about 3 lines).
3. ✅ **A2 + A3** web stream state, watchdog, polling only while down (web, about 50 lines).
4. ✅ **B1 + B2** worker decimals/speed + `r2Events` snapshot (server, about 30 lines).
5. ✅ **B3** web display (about 15 lines).
6. ⬜ Deploy, then test (section 8).
7. ⬜ Optional: **B4**, only if needed. **C1/C2** in the Windows repo.

Deploy order: server first (A1, B1, B2). The current web build and the Windows player keep working against it. Then the web build.

### 7.1 What was built (2026-12-08)

- **B0:** server and local checkout both have `@aws-sdk/lib-storage@3.1184.0`. In its source, progress during a part comes only from `xhr.upload.progress` events, which only the browser's request handler sends. On Node, `httpUploadProgress` fires **once per finished part**. No live upload test was needed. B1 + B2 apply; B4 stays optional.
- **A1** (`backend/src/controllers/jobController.js`): `HEARTBEAT_MS = 25000`; `event: ping` replaces the `: ping` comment; `hello` carries `ping_ms`.
- **A2** (`frontend/src/hooks/useJobStream.js`): new 7th argument `onStatus(live)`. `live` is true after `hello` **only if it has `ping_ms`** (an older server reports false, so the page keeps polling). Any event resets a watchdog of 3 × `ping_ms`; when it fires, the stream is closed and reopened. Differs from the plan: when the browser gives up (`readyState === CLOSED`, e.g. an HTTP error), the hook opens a new stream itself, with backoff from 3 s to 30 s that resets on `hello`. While `CONNECTING`, the browser's own retry is left alone.
- **A3** (`frontend/src/pages/Dashboard.jsx`): `streamUp` state, set by `onStatus`. The 8 s `loadJobs` and 16 s R2 polls run only while `!streamUp`. The load on mount is now its own effect. The top-of-file comment is updated.
- **B1** (`backend/src/workers/r2UploadWorker.js`): `EVENT_INTERVAL_MS = 500`, `SPEED_WINDOW_MS = 5000`. One decimal, capped at 99.9, plus `bytes_uploaded`, `bytes_total` and `speed_bps`. The speed is sampled on every SDK callback, even ones the throttle skips. `push(status, progress, error, extra = {})`.
- **B2** (`backend/src/services/r2Events.js`): `live` holds the snapshot; `withLive` adds `r2_speed_bps` while uploading.
- **B3** (`frontend/src/components/FileList.jsx`, `Dashboard.jsx`): the badge shows `42.7% · 35.2 MB/s` using the shared `formatSpeed` from `utils/format.js`; `applyR2` copies `speed_bps`. No CSS change: `.sb-progress > div` already has `transition: width 0.4s ease` (`App.css`). No ETA (optional, skipped).
- Checked: `node --check` on the three backend files, and `npm run build` for the frontend. Not yet deployed or tested against a real server.

---

## 8. Tests

### Polling (Part A)
- [ ] Dashboard open with the stream healthy: the DevTools Network tab shows **no** `/api/jobs` or `/api/files` requests repeating every 8/16 s, only the `events` stream
- [ ] A download still shows live progress and the file appears when done
- [ ] Stop the API container for 30 s → polling starts → start it again → `hello` → one reload, then polling stops
- [ ] Look-open-but-dead stream: block the stream in DevTools (or pause the server process with `docker pause`) → within about 75 s the page reconnects and reloads
- [ ] Laptop sleep/wake with the dashboard open → catches up
- [ ] New web build against the old server (no `ping_ms`) → polling stays on, no reconnect every 75 s
- [ ] Windows player against the new server: library live updates still work, `live.log` shows no unexpected reconnects; an older installed player build too

### R2 progress (Part B)
- [ ] 500 MB+ file to R2: the percentage shows one decimal, moves about twice a second, speed is shown
- [ ] Reload the page mid-upload → shows the current decimal value + speed immediately (`withLive`)
- [ ] Upload finishes → `r2` badge; the local copy is deleted as before; the size check still runs
- [ ] Small file (< 16 MB, single part) → goes straight to done with no errors
- [ ] Cancel/fail mid-upload → error shown, falls back to `local`, as before
- [ ] Two uploads at once (`uploadConcurrency` > 1) → each file shows its own progress
- [ ] Upload time for the same file before and after the change is about the same

---

## 9. Out of scope
- Download progress (already 500 ms push).
- R2 progress in the Windows player (`R2_PLAN.md` §14.2).
- Decimal storyboard progress (would break the Windows player's `int?` field).
- Changing the part size.
