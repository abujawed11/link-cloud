import { useState } from 'react'
import {
  api,
  deleteLocalCopy,
  generateMissingStoryboards,
  generateStoryboard,
  queueManyToR2,
  queueToR2,
  thumbnailUrl,
} from '../api/client'
import { fileName, formatBytes, formatDate, formatDuration, formatSpeed, summarizeSkipped } from '../utils/format'
import MediaPlayer from './MediaPlayer'

const PREVIEWABLE = /^(video|audio|image)\//
const isVideo = (f) => /^video\//.test(f.mime_type || '')

// Seek-bar previews ("storyboards"), see
// link-cloud-windows/docs/seek-preview-thumbnails.md.
function storyboardLabel(f) {
  switch (f.storyboard_status) {
    case 'processing':
      return `Generating seek previews… ${f.storyboard_progress || 0}%`
    case 'queued':
      return 'Seek previews queued'
    case 'failed':
      return 'Seek previews failed'
    case 'ready':
      return null
    default:
      return 'No seek previews'
  }
}

function storyboardAction(f) {
  switch (f.storyboard_status) {
    case 'failed':
      return { label: 'Retry previews', force: false }
    case 'ready':
      return { label: 'Regenerate previews', force: true }
    case 'queued':
    case 'processing':
      return null
    default:
      return { label: 'Generate previews', force: false }
  }
}

// Where the file lives (see R2_PLAN.md). Absent storage_location = an older
// server without R2 support: no badge.
function storageBadge(f) {
  switch (f.storage_location) {
    case 'local':
      return f.r2_error
        ? { cls: 'st-failed', text: 'Local · R2 upload failed', title: f.r2_error }
        : { cls: 'st-local', text: 'Local' }
    case 'queued':
      return { cls: 'st-uploading', text: 'Waiting for R2' }
    case 'uploading':
      return {
        cls: 'st-uploading',
        text: `Uploading to R2 ${Number(f.r2_progress || 0).toFixed(1)}%${
          formatSpeed(f.r2_speed_bps) ? ` · ${formatSpeed(f.r2_speed_bps)}` : ''
        }`,
        title: f.r2_error || undefined,
      }
    case 'r2':
      return f.r2_keep_local
        ? { cls: 'st-r2', text: 'R2 + local copy' }
        : { cls: 'st-r2', text: 'R2' }
    default:
      return null
  }
}

export default function FileList({ files, onChanged, onFileUpdated, r2Configured, onStorageChanged }) {
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  // The open file is looked up by id, so it picks up live storyboard progress.
  const [previewId, setPreviewId] = useState(null)
  const preview = files.find((f) => f.id === previewId) || null
  // Multi-select for the bulk R2 actions; ids of files no longer listed drop out.
  const [selected, setSelected] = useState(() => new Set())
  const selectedIds = files.filter((f) => selected.has(f.id)).map((f) => f.id)
  const [busy, setBusy] = useState(false)

  const missing = files.filter((f) => isVideo(f) && ['none', 'failed', undefined].includes(f.storyboard_status))

  function toggle(id) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleAll() {
    setSelected(selectedIds.length === files.length ? new Set() : new Set(files.map((f) => f.id)))
  }

  async function run(action) {
    setError('')
    setNotice('')
    try {
      await action()
    } catch (err) {
      setError(err.message)
    }
  }

  const remove = (file) =>
    run(async () => {
      // DELETE moves the file to the Trash (restorable from the Trash panel
      // or the Windows app); it is deleted for good after 30 days.
      if (!window.confirm(`Move "${fileName(file)}" to the Trash?

It will be permanently deleted after 30 days.`)) return
      await api(`/files/${file.id}`, { method: 'DELETE' })
      onChanged()
    })

  const generate = (file, force) =>
    run(async () => {
      const updated = await generateStoryboard(file.id, force)
      onFileUpdated?.({
        file_id: updated.id,
        status: updated.storyboard_status,
        progress: updated.storyboard_progress,
        error: updated.storyboard_error,
      })
    })

  const generateMissing = () =>
    run(async () => {
      const queued = await generateMissingStoryboards()
      setNotice(queued === 0 ? 'Every video already has seek previews.' : `Queued seek previews for ${queued} video(s).`)
      onChanged() // pick up the new 'queued' statuses
    })

  // ───── R2 ─────

  const toR2 = (file, deleteLocal) =>
    run(async () => {
      await queueToR2(file.id, deleteLocal)
      onStorageChanged()
    })

  const dropLocal = (file) =>
    run(async () => {
      if (!window.confirm(`Delete the server-disk copy of "${fileName(file)}"?

The file stays on R2 and keeps working. This only frees space on the server.`)) return
      await deleteLocalCopy(file.id)
      onStorageChanged()
    })

  const bulkToR2 = (deleteLocal) =>
    run(async () => {
      const ids = selectedIds
      if (deleteLocal && !window.confirm(`Move ${ids.length} file(s) to R2?

Each one is uploaded and checked, then its copy on the server disk is deleted.`)) return
      setBusy(true)
      try {
        const { queued, skipped } = await queueManyToR2(ids, deleteLocal)
        setNotice(
          `Queued ${queued.length} file(s) to ${deleteLocal ? 'move' : 'copy'} to R2.` +
            (skipped.length ? ` Skipped ${skipped.length}: ${summarizeSkipped(skipped)}.` : '')
        )
        setSelected(new Set())
        onStorageChanged()
      } finally {
        setBusy(false)
      }
    })

  return (
    <section className="card">
      <div className="card-head">
        <h2>Files on server</h2>
        {missing.length > 0 && (
          <button type="button" className="btn" onClick={generateMissing}>
            Generate all missing previews ({missing.length})
          </button>
        )}
      </div>
      {r2Configured && files.length > 0 && (
        <div className="bulk-bar">
          <label className="small">
            <input
              type="checkbox"
              checked={selectedIds.length > 0 && selectedIds.length === files.length}
              onChange={toggleAll}
            />{' '}
            {selectedIds.length ? `${selectedIds.length} selected` : 'Select all'}
          </label>
          {selectedIds.length > 0 && (
            <span className="actions">
              <button type="button" className="btn" disabled={busy} onClick={() => bulkToR2(true)}>
                Move selected to R2
              </button>
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => bulkToR2(false)}>
                Copy selected to R2
              </button>
              <button type="button" className="link" onClick={() => setSelected(new Set())}>
                Clear
              </button>
            </span>
          )}
        </div>
      )}
      {error && <p className="err">{error}</p>}
      {notice && <p className="muted small">{notice}</p>}
      {files.length === 0 ? (
        <p className="muted">No files stored yet.</p>
      ) : (
        <ul className="list">
          {files.map((f) => {
            const sbLabel = isVideo(f) ? storyboardLabel(f) : null
            const sbAction = isVideo(f) ? storyboardAction(f) : null
            const badge = storageBadge(f)
            return (
              <li className="item" key={f.id}>
                <div className="item-main">
                  {r2Configured && (
                    <input
                      type="checkbox"
                      className="item-check"
                      checked={selected.has(f.id)}
                      onChange={() => toggle(f.id)}
                      aria-label={`Select ${fileName(f)}`}
                    />
                  )}
                  <Thumbnail file={f} />
                  <span className="url" title={f.display_name ? `${f.display_name}\n(file: ${f.original_name})` : f.original_name}>
                    {fileName(f)}
                  </span>
                  <span className="actions">
                    {PREVIEWABLE.test(f.mime_type || '') && (
                      <button type="button" className="play-btn" onClick={() => setPreviewId(f.id)}>
                        ▶ Play
                      </button>
                    )}
                    <a className="btn" href={`/api/files/${f.id}/download`}>
                      Download
                    </a>
                    {sbAction && (
                      <button type="button" className="btn" onClick={() => generate(f, sbAction.force)}>
                        {sbAction.label}
                      </button>
                    )}
                    {r2Configured && (
                      <StorageMenu file={f} onMove={toR2} onDeleteLocal={dropLocal} />
                    )}
                    <button type="button" className="danger" onClick={() => remove(f)}>
                      Delete
                    </button>
                  </span>
                </div>
                <p className="muted small">
                  {formatBytes(f.size_bytes)}
                  {f.duration_ms > 0 && <> &middot; {formatDuration(f.duration_ms / 1000)}</>}
                  {f.media_info?.height > 0 && <> &middot; {f.media_info.width}×{f.media_info.height}</>}
                  {' '}&middot; {formatDate(f.created_at)}
                  {badge && (
                    <>
                      {' '}
                      &middot;{' '}
                      <span className={`st-badge ${badge.cls}`} title={badge.title}>
                        {badge.text}
                      </span>
                    </>
                  )}
                  {sbLabel && (
                    <>
                      {' '}
                      &middot;{' '}
                      <span
                        className={`sb-status sb-${f.storyboard_status || 'none'}`}
                        title={f.storyboard_error || undefined}
                      >
                        {sbLabel}
                      </span>
                    </>
                  )}
                </p>
                {f.storyboard_status === 'processing' && (
                  <div className="sb-progress">
                    <div style={{ width: `${f.storyboard_progress || 0}%` }} />
                  </div>
                )}
                {f.storage_location === 'uploading' && (
                  <div className="sb-progress st-progress">
                    <div style={{ width: `${f.r2_progress || 0}%` }} />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {preview && <MediaPlayer file={preview} onClose={() => setPreviewId(null)} />}
    </section>
  )
}

// Library thumbnail (made by the server once per file). Video and audio
// files get a fixed-size box, so rows line up while thumbnails are still
// being made; other files get none.
function Thumbnail({ file }) {
  const [broken, setBroken] = useState(null)
  if (!/^(video|audio)\//.test(file.mime_type || '')) return null
  const url = thumbnailUrl(file)
  const busy = file.media_status === 'queued' || file.media_status === 'processing'
  return (
    <span className={`thumb${busy ? ' thumb-busy' : ''}`} title={busy ? 'Making thumbnail…' : undefined}>
      {url && broken !== url ? (
        <img src={url} alt="" loading="lazy" onError={() => setBroken(url)} />
      ) : (
        <span className="thumb-icon" aria-hidden="true">
          {/^audio\//.test(file.mime_type || '') ? '♪' : '▶'}
        </span>
      )}
    </span>
  )
}

// The per-file R2 actions, in a small drop-down so the row stays readable.
function StorageMenu({ file, onMove, onDeleteLocal }) {
  const items = []
  if (file.storage_location === 'local') {
    if (file.r2_error) {
      // Retry with the same choice as before.
      items.push({ label: 'Retry R2 upload', run: () => onMove(file, !file.r2_keep_local) })
    }
    items.push({ label: 'Move to R2', run: () => onMove(file, true) })
    items.push({ label: 'Copy to R2 (keep local)', run: () => onMove(file, false) })
  } else if (file.storage_location === 'r2' && file.r2_keep_local) {
    items.push({ label: 'Delete local copy', run: () => onDeleteLocal(file) })
  }
  if (items.length === 0) return null

  return (
    <details className="menu">
      <summary className="btn btn-secondary">Storage ▾</summary>
      <div className="menu-items">
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={(e) => {
              e.currentTarget.closest('details').open = false
              item.run()
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </details>
  )
}
