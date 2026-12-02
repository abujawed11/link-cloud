# Deploying Link Cloud to the server

Server: `https://link-cloud.abuwebdev.in`, code in `/home/ubuntu/link-cloud`.

- **Backend:** Docker Compose in `backend/` with three containers, all on the host network:
  - `link-cloud-redis`
  - `link-cloud-api` (port 9090)
  - `link-cloud-worker` (downloads and seek-bar previews)
- **Database:** MySQL runs on the host.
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

**Bad signs:**

| Log line | Meaning | Fix |
|---|---|---|
| `Unknown column '…'` | Migration not run | `docker compose run --rm api npm run db:migrate`, then `docker compose restart worker` |
| `Storyboard recovery failed: …` | Worker started before the migration | `docker compose restart worker` |
| `Storyboards: ffprobe not usable` | FFmpeg missing from the image | Check the `Dockerfile` still has `apk add --no-cache ffmpeg`, then rebuild |
| Migration says `Already up to date` but you added one | Old image (code not pulled or not rebuilt) | `git pull`, `docker compose build`, migrate again |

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
  about 3–5 MB per 3-hour film.

```bash
# Total disk space used by previews
du -sh /home/ubuntu/link-cloud/backend/storage/.storyboards

# Preview files for one video (e.g. file 5)
ls -la /home/ubuntu/link-cloud/backend/storage/.storyboards/5
```

Previews are deleted automatically when a file is deleted for good (Trash
emptied, "Delete permanently", or the 30-day Trash sweep).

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
running is retried by the queue.

---

## 7. nginx (only when its config changes)

```bash
sudo nano /etc/nginx/sites-enabled/link-cloud
sudo nginx -t                      # always test first
sudo systemctl reload nginx
```
A regex containing `{n}` (e.g. `[a-f0-9]{32}`) must be in quotes, otherwise
`nginx -t` fails.
