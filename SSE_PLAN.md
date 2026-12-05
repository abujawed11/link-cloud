# Live Library Updates (SSE) – Implementation Plan

Status: **steps 1 (server), 2 (web), 3 (Windows library), 4 (Windows seek previews) and 5 (docs) done**; step 6 (testing) not started.

### Progress log
- **2026-12-05, step 1 (server) done.** New `services/libraryEvents.js`. Publishing from `queueBridge` (download/HLS `done`; the worker's done snapshots now carry `kind`), `uploadService.finish`, `fileController` (rename, trash, restore, bulk trash/restore) and `trashService.purge`. Bulk deletes (Empty Trash, bulk delete, the 30-day sweep) send **one** event with all ids, through `trashService.notifyDeleted`. `event: hello` and `event: library` added to the all-jobs stream. `GET /api/files?ids=` works with and without `include=state` (400 for bad input or more than 200 ids). Checked with a fake-database test only; the end-to-end check comes with step 2.
- **2026-12-05, step 2 (web) done.** `useJobStream` takes two more handlers: `onLibrary` (`library` events) and `onReconnect` (every `hello` after the first). `Dashboard` reloads the file list, usage and R2 summary 500 ms after the last `library` event, and reloads jobs + files on reconnect. Lint and build pass. **End-to-end test still to do** (needs Redis running): see the checklist below.
- **2026-12-05, step 3 (Windows library) done.** New `Models/LibraryEvent.cs` and `Services/LiveEvents.cs` (SSE client: separate infinite-timeout `HttpClient` on the same handler/cookies, 60 s watchdog, backoff from the server's `retry` doubling to 60 s, one session renew on 401, events raised on the UI thread, log in `%AppData%\LinkCloudPlayer\live.log`). `ApiClient`: `OpenEventStreamAsync`, `GetFilesAsync(ids, includeState)` (splits into chunks of 200). `LibraryStore`: `ApplyLiveEvent` (removals at once, additions/renames batched over 500 ms), `UpsertAsync`, `Remove`, `ReconcileAsync` (in-place full catch-up), `FilesArrived` event; bulk restore now uses `UpsertAsync` instead of a full rebuild. `MainWindow`: starts/stops `LiveEvents`, catch-up on reconnect and on window activation after > 30 s down. `LibraryView`: "Added: *name*" / "N files added" toast. `LiveEvents` already raises `StoryboardChanged`; wiring it into `StoryboardService` is step 4. Build: 0 warnings. Tested `LiveEvents` against a fake SSE server (events, malformed data, server close → reconnect, 401 → renew, 60 s watchdog). Not yet tested against the real server.
- **2026-12-05, step 4 (Windows seek previews) done.** `StoryboardService.AttachLiveEvents(live)` (called from `MainWindow.StartLiveEvents`): `storyboard` events update cards and the open player directly. While the stream is connected the 3 s polling becomes a **30 s safety check** (only while something is queued/processing), because a job can end without a final event (worker restart, file deleted mid-way). On disconnect: one check at once, then 3 s polling; on reconnect: one check to pick up missed events. Build: 0 warnings. Not yet tested against the real server.
- **2026-12-05, step 5 (docs) done.** `DEPLOY.md` §9 "Live updates (SSE)": what it needs (Redis, nginx `proxy_buffering off` / `proxy_read_timeout 1h`), a `curl` check direct and through nginx/Cloudflare, and a table of what to check if updates stop (including the Windows `live.log`).

## 1. Goal

- When a file is added anywhere (link download, HLS stream from AJBrowser, upload from the web app), it **appears in the Windows player's library by itself**, with no Refresh click.
- The same for other changes made on another device: rename, move to Trash, restore, delete for good.
- The web app gets the same updates (today it only notices its own downloads finishing).
- Nothing breaks when the live connection drops: the apps catch up as soon as it's back.

## 2. What exists today (checked against the code)

| Part | Today |
|---|---|
| **Server** | SSE endpoint `GET /api/jobs/events` (`backend/src/controllers/jobController.js`, `stream()`). Sends `event: progress` (download jobs), `event: storyboard` (seek previews) and `event: r2` (R2 uploads), only the logged-in user's. Sends `retry: 3000` and a `: ping` comment every 25 s. Headers already include `X-Accel-Buffering: no`; nginx has `proxy_buffering off` and `proxy_read_timeout 1h` for `/api/` |
| **Web app** | `frontend/src/hooks/useJobStream.js` listens. The dashboard reloads the file list when a **download job** reports `done`. A file uploaded from another browser, or renamed/trashed in the Windows player, does not show until the page reloads (or the next job finishes) |
| **Windows player** | **No SSE at all, and no knowledge of download jobs** (it never calls `/api/jobs/*`). The library loads once when it opens (`Views/LibraryView.xaml.cs:56–62`) and again only on the Refresh button. Only seek-preview status updates itself, by polling `GET /api/files/storyboards/active` every 3 s while something is in progress (`Services/StoryboardService.cs`) |

**Gaps**
1. The server never says "the library changed". The closest is a download job's `done` event, which carries `file_id` but doesn't cover device uploads, renames, trash, restore or purge.
2. The Windows player has no SSE client.
3. There is no way to fetch just a few files: `GET /api/files` always returns the whole list.

## 3. Design

```
                 API process                                     clients
 ┌──────────────────────────────────────────────┐
 │ queueBridge: download/HLS 'done' (file_id) ─┐ │
 │ uploadService.finish (device upload)       ─┤ │
 │ fileController: rename / trash / restore   ─┼─► libraryEvents ─► /api/jobs/events
 │ trashService.purge (also the 30-day sweep) ─┘ │                   event: library
 └──────────────────────────────────────────────┘                     │
                                                    ┌─────────────────┴──────────────┐
                                                    ▼                                ▼
                                        Windows: LiveEvents.cs              Web: useJobStream
                                        → LibraryStore.Upsert/Remove        → loadFiles()
                                          (GET /api/files?ids=…)
```

**Why no new Redis channel:** every change listed above already happens in the API process, or reaches it there (the worker's download/HLS `done` events arrive through `queueBridge`). So a plain in-process event bus is enough, like `jobEvents.js` and `storyboardEvents.js`.

**Why a new event type instead of reusing `progress`:** `progress` is about jobs. A device upload, a rename or a purge is not a job, and the Windows player has no job list. One `library` event covers every way the file list can change.

**Why events carry only ids:** clients fetch the rows themselves (`GET /api/files?ids=`). The event stays tiny, can't leak fields, and the row a client gets always has the latest state, even if several events arrive out of order.

## 4. The `library` event

On the existing stream `GET /api/jobs/events` (all-jobs stream only, not `/:id/events`):

```
event: library
data: {"type":"added","file_ids":[42],"reason":"download","user_id":3}
```

| `type` | Sent when | `reason` |
|---|---|---|
| `added` | A new file row exists | `download` (plain link), `hls` (AJBrowser stream), `upload` (web upload) |
| `added` | Files came back from the Trash | `restore` |
| `updated` | A file's name changed | `rename` |
| `removed` | Files went to the Trash | `trash` |
| `removed` | Files were deleted for good (button, Empty Trash, bulk, 30-day sweep) | `delete` |

- `file_ids` is always an array (bulk actions send one event for many files).
- Storyboard and R2 status keep their own `storyboard` and `r2` events. They change a field, not the list.
- Watch progress / watched / favourite are **not** included. `ProgressSync` already owns that, and pushing every 5-second resume point would be noisy. That could be a later `state` event (section 12).
- An app hears its own actions too (it trashes a file, then gets `removed` for it). Clients handle every event idempotently, so this is harmless.

## 5. Server changes (`backend/`)

| File | Change |
|---|---|
| `src/services/libraryEvents.js` | **New.** In-process bus like `storyboardEvents.js`: `publish({ user_id, type, file_ids, reason })`, `subscribe(userId, listener)`. Never throws |
| `src/services/queueBridge.js` | When a download snapshot has `status: 'done'` and a `file_id`, also publish `added` (`reason` from the job: `hls` or `download`). The worker's done snapshots already include `file_id` (`downloadService.js:604`, `hlsDownloadService.js:472`); add `kind` to them so the reason is known, or default to `download` |
| `src/services/uploadService.js` | In `finish()`, after the insert: publish `added`, `reason: 'upload'` |
| `src/controllers/fileController.js` | `rename` → `updated`; `remove` (trash) and bulk `trash` → `removed`/`trash`; `restore` and bulk `restore` → `added`/`restore`; `remove?permanent=1`, `emptyTrash`, bulk `delete` → handled in `trashService.purge` |
| `src/services/trashService.js` | `purge()` → `removed`/`delete` (one event per file, or collect per user in `purgeExpired`). Needs `user_id` in its SELECT |
| `src/controllers/jobController.js` | `stream()`: subscribe to `libraryEvents` (all-jobs stream only) and write `event: library` |
| `src/controllers/fileController.js` (`list`) | **New optional query `?ids=1,2,3`** (max 200, positive integers) on `GET /api/files`, combinable with `include=state`. Returns only those files (live, not trashed). Missing ids are simply absent, which tells the client "gone" |
| `src/controllers/jobController.js` | Send `event: hello` with `{ "server_time": … }` right after connecting, so clients know the stream is live and can resync (section 7) |

Nothing changes in auth (cookie, as today), rate limits (a connection is one request) or nginx.

## 6. Windows player changes (`D:\react\link-cloud-windows\LinkCloudPlayer`)

### 6.1 New `Services/LiveEvents.cs`
A small SSE client, one per logged-in session.
- **Connection:** `GET /api/jobs/events` with `Accept: text/event-stream` and `HttpCompletionOption.ResponseHeadersRead`, read line by line from the response stream.
- **Separate `HttpClient` with `Timeout = InfiniteTimeSpan`.** The app's main `HttpClient` has the default 100 s timeout, which would kill a long-lived stream. The new client **shares the same `CookieContainer`**, so it carries the login cookie. `ApiClient` gets `OpenEventStreamAsync(CancellationToken)`, which keeps the handler/cookie logic in one place.
- **Parsing:** standard SSE: `event:` / `data:` lines, a blank line ends an event, `:` lines are comments (the server's pings), `retry:` sets the reconnect delay.
- **Watchdog:** if nothing arrives for 60 s (the server pings every 25 s), drop the connection and reconnect. This catches dead connections (sleep/resume, Wi-Fi change) that never raise an error.
- **Reconnect** with backoff: the server's `retry` (3 s), then doubling up to 60 s, reset after a connection has lasted a minute.
- **401:** call the existing `TryRenewSessionAsync` (as `ProgressSync` and `DownloadManager` do); if that fails, stop and let the normal login flow take over.
- **Events out**, raised on the UI thread (`Dispatcher`): `LibraryChanged(LibraryEvent)`, `StoryboardChanged(StoryboardStatusItem)`, `Connected`, `Disconnected`. `progress` and `r2` events are ignored for now (`r2` is for R2 phase 2, see `R2_PLAN.md` §14.2).
- **Logging:** connect, disconnect and the reason, through `App.LogToFile`/`AppLog` (already redacts tokens).

### 6.2 `Services/ApiClient.cs`
- Keep the `HttpClientHandler` in a field; add the second `HttpClient` (infinite timeout) on the same handler.
- `OpenEventStreamAsync(CancellationToken)` → the response stream (throws `ApiException` with status 401 for expired sessions).
- `GetFilesAsync(IEnumerable<int> ids, bool includeState)` → `GET /api/files?ids=…&include=state`.

### 6.3 `Services/LibraryStore.cs`
Apply changes **in place**, without a full reload, so scrolling, selection and open menus are not disturbed.
- `UpsertAsync(IReadOnlyCollection<int> ids)`: fetch those files; add new cards in newest-first position, replace changed ones; ids not returned are removed (gone or trashed meanwhile). Then load watch state through `_sync.Load(files, replaceAll: false)` and raise `Changed`.
- `Remove(IReadOnlyCollection<int> ids)`: drop the cards, raise `Changed`. Ignores ids it doesn't have.
- Batches: events within ~500 ms are merged into one fetch (a bulk restore of 50 files is one request).

### 6.4 Views and wiring
- `MainWindow.xaml.cs`: create `LiveEvents` in `ShowLibrary`; start it once the first library load has finished; dispose it on `LoggedOut` and `Closed` (next to `_storyboards`).
- `LibraryView`: on `added` with reason `download`/`hls`/`upload`, show a toast "Added: *name*" (one toast per batch: "3 files added"). No toast for `restore`/`rename`/`trash`/`delete` (usually the user's own action). The selection is kept; a removed file just leaves it.
- **Catch-up after a gap:** on every `Connected` after the first (a reconnect), run one full `RefreshAsync` in the background, because events sent while disconnected are lost. Also when the window is activated after the stream has been down for more than 30 s.
- `StoryboardService`: while `LiveEvents` is connected, apply `storyboard` events directly and pause the 3 s polling; polling resumes when the stream drops. (In scope now, section 10 step 4; see section 13.)

### 6.5 Models
- `Models/LibraryEvent.cs`: `Type`, `FileIds`, `Reason` (JSON names `type`, `file_ids`, `reason`).

## 7. Web app changes (`frontend/src/`)

- `hooks/useJobStream.js`: fourth handler for `library` events.
- `pages/Dashboard.jsx`: on any `library` event, reload the file list and the R2 summary (debounced ~500 ms). The web list is small and fully re-rendered anyway, so a full reload is simpler than in-place updates.
- Catch-up: `EventSource` reconnects by itself; on the `hello` event after a reconnect, reload once.

## 8. Failure handling

| Situation | What happens |
|---|---|
| Stream drops (network, server restart, deploy) | Windows: watchdog/error → reconnect with backoff → full refresh once connected. Web: `EventSource` reconnects (3 s) → reload on `hello` |
| PC sleeps and wakes | The dead socket raises nothing; the 60 s watchdog reconnects, then refreshes |
| Session expired | 401 on connect → renew session → reconnect; if renewal fails, the stream stops (the next API call shows the usual login prompt) |
| An event arrives for a file that's already gone | `GET /api/files?ids=` doesn't return it → card removed (or never added) |
| Events arrive out of order (e.g. `removed` then a late `added`) | The fetch returns the row's current state, so the outcome is correct either way |
| Server runs an older version without `library` events | Nothing happens; the Refresh button still works |
| Many events at once (bulk actions, Empty Trash) | One event per action with many ids; clients batch within 500 ms |
| nginx/Cloudflare buffering | Already disabled for `/api/` (`proxy_buffering off`, `X-Accel-Buffering: no`). The web dashboard already relies on this stream in production |

## 9. Security

- Events go only to the logged-in user's streams (`user_id` match, as for every existing event).
- Events contain ids only. Names and other fields come from the normal authenticated `GET /api/files?ids=`, which also checks ownership.
- `?ids=` is capped at 200 and validated as positive integers.

## 10. Build order

1. **Server:** `libraryEvents.js`, publishing from the five places in section 5, the `library` and `hello` events on the stream, `GET /api/files?ids=`.
2. **Web:** `useJobStream` + Dashboard reload (small; also proves the server side end to end).
3. **Windows:** `ApiClient` (second `HttpClient`, `OpenEventStreamAsync`, `GetFilesAsync(ids)`), `LiveEvents.cs`, `LibraryStore.UpsertAsync/Remove`, wiring in `MainWindow`, toast, catch-up refresh.
4. **Windows:** storyboard events replace polling while connected (polling stays as the fallback when the stream is down).
5. Docs: a short "Live updates" note in `DEPLOY.md` (what to check if updates stop) and this file's progress log.
6. Testing (section 11).

Size: server ~80 lines, web ~20, Windows ~250–300.

## 11. Test checklist

- [ ] Send a link download from the web app while the Windows player is open on the library → card appears when it finishes, with a toast
- [ ] Send an HLS stream from AJBrowser → appears (reason `hls`)
- [ ] Upload a file from the web app → appears in the Windows player
- [ ] Rename in the web app → name updates in the Windows player; and the reverse
- [ ] Trash in one app → disappears in the other; restore → comes back
- [ ] Empty Trash / Delete permanently / bulk delete → no error, nothing stale
- [ ] Bulk restore of many files → one fetch, not one per file
- [ ] Selection and scroll position survive an incoming change
- [ ] Stop the API container 30 s, start it → Windows reconnects and refreshes; a file added during the outage appears
- [ ] Sleep the PC with the app open, add a file, wake it → appears within ~1 minute
- [ ] Session expired while the app is open → stream renews or stops cleanly, no error storm in the log
- [ ] Two Windows PCs on the same account → both update
- [ ] Web app open in two tabs → both update
- [ ] Windows player against a server without this feature → no errors, Refresh still works
- [ ] Production through nginx/Cloudflare: events arrive immediately (not buffered)
- [ ] Seek previews building while the stream is connected → status updates arrive by event, no 3 s polling requests in the log
- [ ] Stop the API container while a seek preview is building → polling takes over; on reconnect, events take over again

## 12. Later (not in this plan)

- `state` events for watch progress, watched and favourite, so a resume point set on one PC shows on another without a refresh.
- `r2` events in the Windows player, for the R2 phase 2 UI (`R2_PLAN.md` §14.2); this plan's `LiveEvents` already receives them.
- Download progress in the Windows player (it has no download-jobs view today).

## 13. Decisions (confirmed)

| Topic | Decision |
|---|---|
| Event name | ✅ One `library` event with `type` (`added`/`updated`/`removed`), rather than several event names |
| Windows update style | ✅ In place (`UpsertAsync`/`Remove`), not a full reload per event, so the selection and scroll position stay |
| Toast in the Windows player | ✅ Yes for new files from downloads, HLS and uploads; none for trash/restore/rename/delete |
| Storyboard polling → events | ✅ **In scope now** (changed from "later"): built as part of the Windows step, not optional. Polling stays only as the fallback while the stream is down |
| Watch progress over SSE | ✅ Not now (section 12) |



#----------------------------------------

I checked the code in both repos, and steps 1–3 are built as the plan says. Steps 4–6 haven't been started. That makes the coding about 85% done, but only about 50–60% of the whole plan, because none of the end-to-end testing has happened yet.

┌─────────────────┬───────────┬────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│      Step       │  Status   │                                                                             Where I saw it in the code                                                                             │
├─────────────────┼───────────┼────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│                 │           │ libraryEvents.js exists, and all five places that change the library send an event: queueBridge (downloads and HLS streams, now labelled kind: 'download' or 'hls'),               │
│ 1. Server       │ ✅ Done   │ uploadService.finish, fileController (rename, trash, restore, bulk actions) and trashService.notifyDeleted. The live stream sends hello and library events. GET /api/files?ids=    │
│                 │           │ checks its input and allows at most 200 ids.                                                                                                                                       │
├─────────────────┼───────────┼────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ 2. Web          │ ✅ Done   │ useJobStream has the onLibrary and onReconnect handlers. Dashboard.jsx reloads 500 ms after the last library event and catches up when the stream reconnects.                      │
├─────────────────┼───────────┼────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ 3. Windows      │ ✅ Done   │ LibraryEvent.cs and LiveEvents.cs exist. ApiClient can open the event stream and fetch files by id. LibraryStore applies changes in place and does a full catch-up after a gap.    │
│ library         │           │ MainWindow starts and stops the live connection and catches up when the window comes back after more than 30 s offline. LibraryView shows the "Added" toast.                       │
├─────────────────┼───────────┼────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ 4. Seek         │ ❌ Not    │                                                                                                                                                                                    │
│ previews by     │ started   │ LiveEvents raises StoryboardChanged, but nothing listens for it. StoryboardService.cs still only checks every 3 s and doesn't know whether the live connection is up.              │
│ event           │           │                                                                                                                                                                                    │
├─────────────────┼───────────┼────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ 5. Docs         │ ❌ Not    │ DEPLOY.md has no "Live updates" note.                                                                                                                                              │
│                 │ started   │                                                                                                                                                                                    │
├─────────────────┼───────────┼────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ 6. Testing      │ ❌ Not    │ All 17 items in the section 11 checklist are unticked. Steps 1 and 3 were only tried against a fake database and a fake server, and step 2's end-to-end check needs Redis running. │
│                 │ started   │                                                                                                                                                                                    │
└─────────────────┴───────────┴────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘

What's left:
1. Step 4: subscribe StoryboardService to LiveEvents.StoryboardChanged, apply those updates directly, and pause the 3 s checks while the connection is up (they resume when it drops).
2. Step 5: a short note in DEPLOY.md.
3. Step 6: run the checklist against the real server, with Redis, and through nginx/Cloudflare in production.

Step 4 is the only coding left, and it's small.

Brewed for 47s · done 10:24 AM