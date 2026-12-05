// Usage: npm run r2:migrate -- [options]
// Moves files that already exist to Cloudflare R2, for all users (admin tool).
// See R2_PLAN.md section 8. With no action flag it only LISTS what it would do.
//
//   --dry-run                 list what would be done, change nothing (the default)
//   --copy                    upload + verify, keep local copies
//   --move                    upload + verify, then delete local copies
//   --storyboards             move storyboards of files already on R2 that are still local
//   --delete-local-verified   delete local copies of files verified on R2
//   --ids 12,15,40            only these files
//   --user 3                  only this user's files
//   --limit 50                at most N files per action
//   --no-wait                 queue the uploads and exit, without waiting for them
//
// --copy and --move hand the files to the R2 upload worker (the same one that
// handles new files), so the worker process must be running. The script then
// waits and reports until every queued file is on R2 or has failed.
const migration = require('../services/r2Migration');
const pool = require('../config/db');

const USAGE = `Usage: npm run r2:migrate -- [--dry-run] [--copy | --move] [--storyboards]
       [--delete-local-verified] [--ids 1,2,3] [--user N] [--limit N] [--no-wait]`;

function parseArgs(argv) {
  const opts = { dryRun: false, copy: false, move: false, storyboards: false, deleteLocal: false, wait: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) fail(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case '--dry-run': opts.dryRun = true; break;
      case '--copy': opts.copy = true; break;
      case '--move': opts.move = true; break;
      case '--storyboards': opts.storyboards = true; break;
      case '--delete-local-verified': opts.deleteLocal = true; break;
      case '--no-wait': opts.wait = false; break;
      case '--ids': {
        opts.ids = value().split(',').map(Number);
        if (!opts.ids.length || opts.ids.some((n) => !Number.isInteger(n) || n <= 0)) fail('--ids must be positive numbers, e.g. 12,15,40');
        break;
      }
      case '--user': {
        opts.userId = Number(value());
        if (!Number.isInteger(opts.userId) || opts.userId <= 0) fail('--user must be a user id');
        break;
      }
      case '--limit': {
        opts.limit = Number(value());
        if (!Number.isInteger(opts.limit) || opts.limit <= 0) fail('--limit must be a positive number');
        break;
      }
      case '--help': case '-h': console.log(USAGE); process.exit(0); break;
      default: fail(`Unknown option ${arg}`);
    }
  }
  if (opts.copy && opts.move) fail('Choose --copy or --move, not both');
  // Nothing asked for: only show what --move/--copy would do.
  if (!opts.copy && !opts.move && !opts.storyboards && !opts.deleteLocal) opts.dryRun = true;
  return opts;
}

function fail(message) {
  console.error(`${message}\n${USAGE}`);
  process.exit(1);
}

const mb = (bytes) => `${(Number(bytes) / 1048576).toFixed(1)} MB`;
const gb = (bytes) => `${(Number(bytes) / 1073741824).toFixed(2)} GB`;
const name = (f) => (f.display_name || f.original_name || '').slice(0, 60);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function uploads(opts) {
  const files = await migration.localFiles(opts);
  const verb = opts.move ? 'move' : opts.copy ? 'copy' : 'move/copy';
  if (files.length === 0) {
    console.log('No local files to upload.');
    return;
  }

  if (opts.dryRun) {
    console.log(`Would ${verb} ${files.length} local file(s) to R2:`);
    let total = 0;
    let missing = 0;
    for (const f of files) {
      const exists = await migration.localFileExists(f.stored_name);
      if (exists) total += Number(f.size_bytes);
      else missing += 1;
      console.log(`  #${f.id}  user ${f.user_id}  ${mb(f.size_bytes).padStart(10)}  ${exists ? '' : '[LOCAL FILE MISSING] '}${name(f)}`);
    }
    console.log(`Total ${gb(total)}${missing ? `, ${missing} missing on disk (would be skipped)` : ''}.`);
    return;
  }

  migration.assertConfigured();
  const result = await migration.queueFiles(files.map((f) => f.id), { keepLocal: opts.copy });
  console.log(`Queued ${result.queued.length} file(s) to ${verb} to R2.`);
  for (const s of result.skipped) console.log(`  skipped #${s.id}: ${s.reason}`);
  if (!opts.wait || result.queued.length === 0) return;
  await waitFor(result.queued);
}

// Polls the rows until none is waiting or uploading, printing a line as they change.
async function waitFor(ids) {
  const { r2UploadQueue } = require('../queues/r2UploadQueue');
  console.log('Waiting for the worker (Ctrl+C stops waiting; the uploads carry on)...');
  let last = '';
  let idleSince = Date.now();
  for (;;) {
    const [rows] = await pool.query(
      'SELECT id, storage_location, r2_error FROM files WHERE id IN (?)',
      [ids]
    );
    const count = (loc) => rows.filter((r) => r.storage_location === loc).length;
    const pending = count('queued') + count('uploading');
    const line = `  on R2 ${count('r2')}/${ids.length}, uploading ${count('uploading')}, waiting ${count('queued')}, failed ${count('local')}`;
    if (line !== last) {
      console.log(line);
      last = line;
      idleSince = Date.now();
    } else if (Date.now() - idleSince > 2 * 60 * 1000) {
      const counts = await r2UploadQueue.getJobCounts('active');
      if (!counts.active) console.warn('  Nothing has changed for 2 minutes and no upload is running. Is the worker running (npm run worker / PM2)?');
      idleSince = Date.now();
    }
    if (pending === 0) {
      for (const r of rows.filter((x) => x.storage_location === 'local')) {
        console.log(`  #${r.id} failed: ${r.r2_error || 'unknown error'}`);
      }
      return;
    }
    await sleep(3000);
  }
}

async function storyboards(opts) {
  if (!opts.dryRun) migration.assertConfigured();
  const result = await migration.moveStoryboards({ ...opts, log: (m) => console.log(`  ${m}`) });
  if (opts.dryRun) console.log(`Would move ${result.candidates} storyboard(s) of files on R2 from local disk to R2.`);
  else console.log(`Storyboards: ${result.moved} moved, ${result.failed} failed (of ${result.candidates}).`);
}

async function deleteLocalCopies(opts) {
  const files = await migration.filesWithLocalCopy(opts);
  const total = files.reduce((sum, f) => sum + Number(f.size_bytes), 0);
  if (opts.dryRun) {
    console.log(`Would delete ${files.length} local cop${files.length === 1 ? 'y' : 'ies'} of files on R2 (${gb(total)}), each after checking the R2 copy:`);
    for (const f of files) console.log(`  #${f.id}  user ${f.user_id}  ${mb(f.size_bytes).padStart(10)}  ${name(f)}`);
    return;
  }
  let deleted = 0;
  for (const f of files) {
    try {
      await migration.deleteLocalCopy(f);
      deleted += 1;
      console.log(`  #${f.id}: local copy deleted`);
    } catch (err) {
      console.log(`  #${f.id}: kept (${err.message})`);
    }
  }
  console.log(`Deleted ${deleted} of ${files.length} local copies.`);
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.dryRun) console.log('DRY RUN: nothing will be changed.\n');

  if (opts.copy || opts.move || (opts.dryRun && !opts.storyboards && !opts.deleteLocal)) await uploads(opts);
  if (opts.storyboards) await storyboards(opts);
  if (opts.deleteLocal) await deleteLocalCopies(opts);

  process.exit(0);
})().catch((err) => {
  console.error('r2:migrate failed:', err.message);
  process.exit(1);
});
