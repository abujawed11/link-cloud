# Database Setup (MySQL)

Steps to create the database and a dedicated user for Link Cloud, fill in `.env`, and create the tables.

## 1. Create database and user

Run in MySQL Workbench (new query tab, then run the whole script with the lightning-bolt icon). Change the password first.

```sql
CREATE DATABASE IF NOT EXISTS link_cloud
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

CREATE USER IF NOT EXISTS 'link_cloud_user'@'localhost' IDENTIFIED BY 'ChangeThisStrongPassword!';

GRANT ALL PRIVILEGES ON link_cloud.* TO 'link_cloud_user'@'localhost';

FLUSH PRIVILEGES;
```

The user only has access to the `link_cloud` database, which is safer than using `root`.

## 2. Fill in `backend/.env`

Copy `.env.example` to `.env` if you haven't, then set:

```env
DB_HOST=localhost
DB_PORT=3306
DB_USER=link_cloud_user
DB_PASSWORD=ChangeThisStrongPassword!
DB_NAME=link_cloud
```

- If the password contains special characters like `#` or `$`, wrap it in quotes: `DB_PASSWORD="my#pass"`.
- Never commit `.env` (it is in `.gitignore`).

## 3. Create the tables

From the `backend/` folder:

```
npm run db:init
```

This runs `src/db/schema.sql`, which creates the `users`, `files`, and `jobs` tables (all `IF NOT EXISTS`, so it is safe to re-run).

**If it fails** with a permission error on the first statement (`CREATE DATABASE`), because the new user has no global `CREATE` privilege, use one of these:
- Open `src/db/schema.sql` in Workbench and run it directly.
- Or delete the first two lines of `schema.sql` (`CREATE DATABASE ...` and `USE link_cloud;`) and run `npm run db:init` again.

## 3a. Upgrading an existing database (migrations)

When new code adds columns, it ships a file in `src/db/migrations/` (e.g. `007_r2_storage.sql`). Apply any new ones from `backend/`:

```
npm run db:migrate
```

- Each file runs once, in filename order, and is recorded in the `schema_migrations` table. Running it again is safe: applied ones are skipped ("Already up to date").
- `npm run db:init` on a fresh database already includes every migration's result (it marks them all as applied), so a new install doesn't need `db:migrate`.
- Run it **before** starting new code that needs the columns; otherwise you get `Unknown column ...` errors. On the server, use the order in `DEPLOY.md` §1.

## 3b. Create the admin account (optional)

Instead of using the sign-up form, you can seed the admin from `backend/`:

```
npm run db:seed-admin -- admin@example.com "StrongPassword123"
```

- Password must be at least 8 characters.
- If the email already exists, its password is reset and its role is set to `admin`, so this also works as a **password reset**.
- Registration closes automatically once any user exists (unless `ALLOW_REGISTRATION=true`).
- You can also pass `ADMIN_EMAIL` and `ADMIN_PASSWORD` as environment variables instead of arguments.

## 4. Verify

1. Start the API: `npm run dev`
2. Open `http://localhost:4000/api/health`. You should see `"db":"ok"`.
3. Optional check in Workbench: `USE link_cloud; SHOW TABLES;` should list `files`, `jobs`, and `users`.

## Storage columns (Cloudflare R2)

Migration `007_r2_storage.sql` adds these to `files`. See `R2_PLAN.md` and `DEPLOY.md` §8.

| Column | Meaning |
|---|---|
| `storage_location` | Where the file's bytes are: `local` (on the server disk, every file from before R2), `queued` (still local, waiting to upload; a video waits for its seek-bar previews first), `uploading` (still served from the disk while the upload runs), `r2` (served from R2) |
| `r2_key` | The object's key in the bucket: `files/<id>/<random>.<ext>`. Never contains the file's name. Can be set on a `local` row after a failed upload |
| `r2_uploaded_at` | When the upload was verified |
| `r2_error` | Why the last upload failed (shown in the apps, cleared on success) |
| `r2_keep_local` | Keep the server copy after uploading ("Copy to R2"). On an `r2` row: a spare copy is still on the disk |
| `storyboard_location` | Where the seek-bar preview images are: `local` (`storage/.storyboards/<id>/`), `r2`, or NULL (none, or made before migration 007, which means local) |
| `storyboard_prefix` | Their R2 key prefix, `storyboards/<id>/<generatedAt>/`, when on R2 |
| `storyboard_manifest` | The preview index (JSON) that used to be read from `index.json` on disk |

`stored_name` stays for every row; for a file on R2 without a spare it just no longer points at anything on disk.

Useful checks:

```sql
-- Files (not in the Trash) per location, with sizes
SELECT storage_location, COUNT(*) AS files, ROUND(SUM(size_bytes) / 1073741824, 2) AS gb
FROM files WHERE deleted_at IS NULL GROUP BY storage_location;

-- Uploads that gave up, and why
SELECT id, user_id, original_name, r2_error FROM files
WHERE storage_location = 'local' AND r2_error IS NOT NULL;

-- Files on R2 that still have a copy on the server disk
SELECT id, original_name, size_bytes FROM files
WHERE storage_location = 'r2' AND r2_keep_local = 1;
```

Don't change `storage_location` or `r2_key` by hand: the app deletes server copies based on them. To move files, use the web app or `npm run r2:migrate` (`DEPLOY.md` §8.5).

## VPS / production notes

- Use a **different, strong password** on the VPS. Never reuse the dev one.
- Keep MySQL bound to `localhost` (the default `bind-address=127.0.0.1`) and do not open port 3306 in the firewall.
- Back up regularly, for example with `mysqldump -u link_cloud_user -p link_cloud > backup.sql`.
- With R2 in use, the database is the only record of which object belongs to which file (`r2_key`). Back it up as carefully as the files themselves.

## Reset (dev only, deletes all data)

```sql
DROP DATABASE link_cloud;
```

Then repeat step 1 (the `CREATE DATABASE` part) and step 3.
