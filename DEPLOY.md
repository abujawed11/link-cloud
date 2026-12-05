# Deploying Link Cloud to the server

Server: `https://link-cloud.abuwebdev.in`, code in `/home/ubuntu/link-cloud`.

- **Backend:** Docker Compose in `backend/` with three containers, all on the host network:
  - `link-cloud-redis`
  - `link-cloud-api` (port 9090)
  - `link-cloud-worker` (downloads, seek-bar previews and uploads to R2)
- **Database:** MySQL runs on the host.
- **File storage:** the server disk, or a Cloudflare R2 bucket when `R2_ENABLED=true` (§8).
- **Frontend:** a static build served by nginx from `/var/www/link-cloud`.

---

## 1. Normal deploy (after `git push` from your PC)

Run these in this exact order. **Build first, then migrate, then start.**

```bash
cd /home/ubuntu/link-cloud
git pull

# ── Backend ──
cd backend
docker compose build                              # new image with the new code
docker compose run --rm api npm run db:migrate    # database changes, using the NEW image
docker compose up -d --force-recreate             # restart api + worker on the new image

# ── Frontend ──
cd ../frontend
npm ci
npm run build
sudo cp -r dist/* /var/www/link-cloud/
```

Then check that everything started (§3).

### Why the order matters
- **`docker compose run` uses the last image that was built.** If you migrate
  before `build`, it runs the old code and says "Already up to date".
- **Starting new code before migrating breaks things.** The new code expects the
  new columns, so you get errors like `Unknown column ...` until the migration
  runs. If that happens, run the migration and then
  `docker compose restart worker`: the worker checks for unfinished seek-bar
  previews only when it starts.

---

## 2. Partial deploys

**Backend changed, but no new migration file:**
```bash
cd /home/ubuntu/link-cloud && git pull
cd backend
docker compose build
docker compose up -d --force-recreate
```
(Running `db:migrate` anyway is safe. It skips migrations that are already applied.)

**Only the frontend changed:**
```bash
cd /home/ubuntu/link-cloud && git pull
cd frontend && npm ci && npm run build && sudo cp -r dist/* /var/www/link-cloud/
```

**Only `.env` changed** (no rebuild needed, just recreate):
```bash
cd /home/ubuntu/link-cloud/backend
docker compose up -d --force-recreate
```

---

## 3. Check it's running

```bash
cd /home/ubuntu/link-cloud/backend
docker compose ps                         # all three should be "running"
docker compose logs --tail=30 api worker
```

Healthy startup lines:
```
link-cloud-api     | API listening on http://127.0.0.1:9090
link-cloud-worker  | Storyboard worker started (concurrency 1)
link-cloud-worker  | Download worker started (concurrency 5)
```
With R2 set up there are R2 lines too (§8.4).

**Bad signs:**

| Log line | Meaning | Fix |
|---|---|---|
| `Unknown column '…'` | Migration not run | `docker compose run --rm api npm run db:migrate`, then `docker compose restart worker` |
| `Storyboard recovery failed: …` | Worker started before the migration | `docker compose restart worker` |
| `Storyboards: ffprobe not usable` | FFmpeg missing from the image | Check the `Dockerfile` still has `apk add --no-cache ffmpeg`, then rebuild |
| Migration says `Already up to date` but you added one | Old image (code not pulled or not rebuilt) | `git pull`, `docker compose build`, migrate again |
| `R2 bucket "…" not reachable` / `R2_ENABLED=true but … is not set` | R2 keys wrong or missing | §8.6 |

Tools sanity check:
```bash
docker compose exec worker ffmpeg -version | head -1
docker compose exec worker ffprobe -version | head -1
```

---

## 4. Watching logs

```bash
cd /home/ubuntu/link-cloud/backend
docker compose logs -f worker      # downloads + preview generation, live (Ctrl+C to stop)
docker compose logs -f api         # HTTP requests
docker compose logs --since=1h worker
```

A finished seek-bar preview looks like:
```
Storyboard for file 5: 2160 frames, 22 sheet(s), fast mode (keyframe gap 1.59s), 95s
```

---

## 5. Seek-bar previews ("storyboards")

- **Starting them:** they're made automatically for every new video. For older
  videos, use **Generate previews** in a file's ⋯ menu, or the **Generate all
  missing** button (the image icon in the Windows app header, or the button
  above the web file list).
- **Order:** one video at a time, in the background. Playback is never blocked.
- **Where the files go:** `backend/storage/.storyboards/<file id>/` on the host,
  about 3–5 MB per 3-hour film. With R2, previews of a video that is on R2 (or
  on its way) go to the bucket instead, under `storyboards/<file id>/`, and are
  served through the API as before. **Regenerate** works for those too: the
  worker downloads the video to `storage/.tmp/sb-<id>/` for FFmpeg, then
  deletes that copy.

```bash
# Total disk space used by previews
du -sh /home/ubuntu/link-cloud/backend/storage/.storyboards

# Preview files for one video (e.g. file 5)
ls -la /home/ubuntu/link-cloud/backend/storage/.storyboards/5
```

Previews are deleted automatically when a file is deleted for good (Trash
emptied, "Delete permanently", or the 30-day Trash sweep), on the server disk
and on R2.

---

## 6. Restart / stop

```bash
cd /home/ubuntu/link-cloud/backend
docker compose restart worker      # e.g. after a migration, or a stuck job
docker compose restart api
docker compose down                # stop everything
docker compose up -d               # start everything
```

Restarting the worker in the middle of a preview is safe. That video goes back
to "queued" and starts again when the worker comes back. A download that's
running is retried by the queue, and so is an upload to R2 (it starts over).

---

## 7. nginx (only when its config changes)

```bash
sudo nano /etc/nginx/sites-enabled/link-cloud
sudo nginx -t                      # always test first
sudo systemctl reload nginx
```
A regex containing `{n}` (e.g. `[a-f0-9]{32}`) must be in quotes, otherwise
`nginx -t` fails.

---

## 8. Cloudflare R2 storage

With R2 turned on, each new file (link download, HLS stream or device upload)
is uploaded to a private R2 bucket once it finishes. The copy on the server
disk is deleted only after R2 confirms it has the whole file. Seek-bar previews
go with their video. Files that are already on the server stay there until you
move them yourself (§8.5). Design and reasoning: `R2_PLAN.md`.

With `R2_ENABLED=false` (the default) nothing changes.

### 8.1 Set up the bucket (once, in the Cloudflare dashboard)

1. **R2 → Create bucket.** Name it e.g. `link-cloud` (lowercase letters,
   digits and `-` only). Leave **public access off**: the server hands out
   short-lived signed links, so nothing in the bucket is ever public.
2. **R2 → Manage API tokens → Create API token.**
   - Permission: **Object Read & Write**.
   - Scope: **only this bucket**.
   - Copy the **Access Key ID** and **Secret Access Key**: the secret is shown
     only once.
   - Note your **Account ID** (shown on the R2 overview page and in the
     endpoint `https://<account id>.r2.cloudflarestorage.com`).
3. **The bucket's Settings → Object lifecycle rules → Add rule:** abort
   incomplete multipart uploads after **1 day**. An upload cut off by a worker
   restart starts over from the beginning, and this rule clears its leftover
   parts (which you would otherwise pay for).
4. **CORS: not needed.** The web player doesn't set `crossOrigin`. Only add
   a CORS rule (`GET`, `HEAD` from `https://link-cloud.abuwebdev.in`) if that
   ever changes.

### 8.2 Configure the server

In `/home/ubuntu/link-cloud/backend/.env`:

```env
R2_ENABLED=true
R2_ACCOUNT_ID=<account id>
R2_ACCESS_KEY_ID=<access key id>
R2_SECRET_ACCESS_KEY=<secret access key>
R2_BUCKET=link-cloud
R2_SERVE_MODE=redirect
R2_SIGNED_URL_TTL_SEC=21600
R2_UPLOAD_CONCURRENCY=2
R2_PART_SIZE_MB=16
```

| Setting | Meaning |
|---|---|
| `R2_ENABLED` | `true` = upload **new** files to R2. Files already on R2 are always served from R2, so **keep the keys set even if you turn this off later** |
| `R2_SERVE_MODE` | `redirect` (default): players get a signed R2 link, so video traffic skips this server. `proxy`: the API streams from R2 (all bytes pass through the server); use it if a client has trouble with redirects |
| `R2_SIGNED_URL_TTL_SEC` | How long a signed link works (default 6 h, max 7 days). A share link's signed URL never outlives the share itself |
| `R2_UPLOAD_CONCURRENCY` | Files uploaded at once (1–8) |
| `R2_PART_SIZE_MB` | Multipart part size (5–512) |

The containers read `.env` through `env_file`, so nothing else needs editing.

### 8.3 Turn it on (the first deploy with R2)

Migration `007_r2_storage.sql` must run **before** the new code starts (§1):

```bash
cd /home/ubuntu/link-cloud && git pull
cd backend
docker compose build                              # includes the AWS SDK packages
docker compose run --rm api npm run db:migrate    # adds the storage columns
# now edit .env as in §8.2
docker compose up -d --force-recreate
cd ../frontend && npm ci && npm run build && sudo cp -r dist/* /var/www/link-cloud/
```

Tip: deploy with `R2_ENABLED=false` but the keys filled in first. The startup
log then tells you whether the bucket is reachable (§8.4) without anything
being uploaded. Set `true` and recreate when it says "reachable".

### 8.4 Check it's working

```bash
docker compose logs --tail=40 api worker | grep -i r2
```

Healthy lines:
```
link-cloud-api     | [api] R2 bucket "link-cloud" reachable (uploads on, serve mode redirect)
link-cloud-worker  | [worker] R2 bucket "link-cloud" reachable (uploads on, serve mode redirect)
link-cloud-worker  | R2 upload worker started (concurrency 2)
```

After the next download finishes:
```
link-cloud-worker  | R2: file 42 uploaded (812.4 MB in 37s), local copy deleted
```

In the web app, the file's badge goes **Waiting for R2 → Uploading to R2 N% → R2**,
and the **Cloud storage (R2)** panel shows the totals. A video waits at
"Waiting for R2" until its seek-bar previews are made, because FFmpeg needs
the file on the server's disk.

Quick database check:
```bash
mysql -u link_cloud_user -p link_cloud -e \
  "SELECT storage_location, COUNT(*), ROUND(SUM(size_bytes)/1073741824,2) AS gb FROM files WHERE deleted_at IS NULL GROUP BY storage_location"
```

### 8.5 Moving files that were already on the server

Nothing is moved automatically. Either:

- **Web app:** a file's **Storage ▾** menu has **Move to R2** (upload, check,
  then delete the server copy) and **Copy to R2 (keep local)**. Tick several
  files for **Move/Copy selected**, or use **Move all to R2** in the Cloud
  storage panel. A file on R2 that still has a server copy gets **Delete local copy**.
- **CLI (all users, run inside the API container):**

```bash
cd /home/ubuntu/link-cloud/backend
docker compose exec api npm run r2:migrate                      # dry run: lists what would move, changes nothing
docker compose exec api npm run r2:migrate -- --move --limit 20 # move 20 files, waits and reports
docker compose exec api npm run r2:migrate -- --move            # move everything
docker compose exec api npm run r2:migrate -- --copy --user 3   # copy one user's files, keep the server copies
docker compose exec api npm run r2:migrate -- --storyboards     # previews of files on R2 still on the server disk
docker compose exec api npm run r2:migrate -- --delete-local-verified --dry-run   # list server copies that could go
```

Other options: `--ids 12,15,40`, `--no-wait` (queue and exit). `--move` and
`--copy` hand the files to the **worker**, so it must be running; the script
warns if nothing moves for 2 minutes. Files missing on the server disk are
reported and skipped, never marked as uploaded. Start with `--limit` to see
how fast your server uploads.

### 8.6 What happens when things go wrong

| Situation | What you see | What to do |
|---|---|---|
| R2 unreachable / wrong keys at startup | `R2 bucket "…" not reachable: …` in the log | Check the four keys and the token's bucket scope. Files keep working from the server disk |
| An upload fails | `R2: file N attempt 1/5 failed, will retry` | Nothing: it retries 5 times (30 s, 1, 2, 4 min). The file keeps playing from the server disk |
| It still fails after 5 tries | `R2: file N not uploaded: …`; red badge **Local · R2 upload failed** | Fix the cause, then **Retry R2 upload** in the file's menu |
| `R2_ENABLED=true but … is not set in .env` and the container exits | Keys missing | Fill them in, `docker compose up -d --force-recreate` |
| Worker restarted mid-upload | Badge stays **Waiting for R2** | Nothing: it re-queues on startup and starts that upload over |
| "Delete permanently" fails with *Could not delete the file from cloud storage* | R2 was unreachable | Try again later; the file stays in the Trash and the hourly sweep retries |
| A seek after a very long pause fails in the web player | The signed link expired | Nothing: the player reloads the stream and jumps back. Raise `R2_SIGNED_URL_TTL_SEC` if it happens often |

If you ever add a Content-Security-Policy to nginx, `media-src` must allow
`https://*.r2.cloudflarestorage.com`, or videos on R2 won't play in redirect mode.

### 8.7 Turning it off

Set `R2_ENABLED=false` and recreate. New files then stay on the server disk.
Files already on R2 **still play from R2**, so leave the keys and the bucket in
place. There is no "move back from R2" command.

---

## 9. Live updates (SSE)

The web app and the Windows player keep one open connection to
`GET /api/jobs/events`. The server pushes download progress, seek-preview
status, R2 status and **`library`** events (a file was added, renamed, trashed,
restored or deleted) through it. That is why new files show up without a
Refresh click. Design: `SSE_PLAN.md`.

- **Nothing to deploy separately:** it lives in the `api` container. The
  worker's events reach it through Redis, so Redis must be running.
- **nginx must not buffer `/api/`.** The `/api/` block needs
  `proxy_buffering off;` and `proxy_read_timeout 1h;`. Keep them if you edit
  the config (§7). The API also sends `X-Accel-Buffering: no`.
- **If the stream drops, nothing breaks.** The apps reconnect by themselves
  (the web app after 3 s; the Windows player after 3 s, doubling up to 60 s)
  and reload the file list once to catch up. The Refresh button always works.

### 9.1 Check it's working

Open the stream with your login cookie. Copy the `token` cookie from the
browser's dev tools (Application → Cookies):

```bash
# Straight to the API, skipping nginx:
curl -N -H 'Cookie: token=PASTE_TOKEN' http://127.0.0.1:9090/api/jobs/events

# Through nginx and Cloudflare, as the apps see it:
curl -N -H 'Cookie: token=PASTE_TOKEN' https://link-cloud.abuwebdev.in/api/jobs/events
```

You should see this straight away, then `: ping` every 25 s:
```
retry: 3000

event: hello
data: {"server_time":"…"}
```
Rename a file in the web app and a line like this appears at once:
```
event: library
data: {"type":"updated","file_ids":[42],"reason":"rename","user_id":3}
```

### 9.2 If live updates stop

| What you see | Likely cause | What to do |
|---|---|---|
| The first `curl` works, the second shows nothing for a long time, then everything at once | nginx or Cloudflare is buffering | Check `proxy_buffering off` in the `/api/` block, `sudo nginx -t`, reload (§7) |
| The connection drops every ~60 s | `proxy_read_timeout` too short | Set `proxy_read_timeout 1h;` in the `/api/` block |
| `curl` returns `401` | Token expired or wrong | Log in again and copy a fresh `token` |
| Uploads and renames show up live, but finished downloads or seek previews don't | The worker's events aren't reaching the API (Redis) | `docker compose ps` (Redis running?), `docker compose restart api` |
| The Windows player never updates by itself | Its connection is failing | Read `%AppData%\LinkCloudPlayer\live.log` on that PC: it logs `connected`, `disconnected (reason)`, `session renewed` and `stopped` |

While the stream is down, the Windows player checks seek-preview status every
3 s instead (every 30 s while it's connected), so previews still finish
showing.
