import { useState } from 'react'
import { api, generateMissingStoryboards, generateStoryboard } from '../api/client'
import { formatBytes, formatDate } from '../utils/format'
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

export default function FileList({ files, onChanged, onFileUpdated }) {
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  // The open file is looked up by id, so it picks up live storyboard progress.
  const [previewId, setPreviewId] = useState(null)
  const preview = files.find((f) => f.id === previewId) || null

  const missing = files.filter((f) => isVideo(f) && ['none', 'failed', undefined].includes(f.storyboard_status))

  async function remove(file) {
    // DELETE moves the file to the Trash (restorable from the Windows app);
    // it is deleted for good after 30 days.
    if (!window.confirm(`Move "${file.display_name || file.original_name}" to the Trash?

It will be permanently deleted after 30 days.`)) return
    setError('')
    try {
      await api(`/files/${file.id}`, { method: 'DELETE' })
      onChanged()
    } catch (err) {
      setError(err.message)
    }
  }

  async function generate(file, force) {
    setError('')
    setNotice('')
    try {
      const updated = await generateStoryboard(file.id, force)
      onFileUpdated?.({
        file_id: updated.id,
        status: updated.storyboard_status,
        progress: updated.storyboard_progress,
        error: updated.storyboard_error,
      })
    } catch (err) {
      setError(err.message)
    }
  }

  async function generateMissing() {
    setError('')
    setNotice('')
    try {
      const queued = await generateMissingStoryboards()
      setNotice(queued === 0 ? 'Every video already has seek previews.' : `Queued seek previews for ${queued} video(s).`)
      onChanged() // pick up the new 'queued' statuses
    } catch (err) {
      setError(err.message)
    }
  }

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
      {error && <p className="err">{error}</p>}
      {notice && <p className="muted small">{notice}</p>}
      {files.length === 0 ? (
        <p className="muted">No files stored yet.</p>
      ) : (
        <ul className="list">
          {files.map((f) => {
            const sbLabel = isVideo(f) ? storyboardLabel(f) : null
            const sbAction = isVideo(f) ? storyboardAction(f) : null
            return (
              <li className="item" key={f.id}>
                <div className="item-main">
                  <span className="url" title={f.original_name}>
                    {f.original_name}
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
                    <button type="button" className="danger" onClick={() => remove(f)}>
                      Delete
                    </button>
                  </span>
                </div>
                <p className="muted small">
                  {formatBytes(f.size_bytes)} &middot; {formatDate(f.created_at)}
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
              </li>
            )
          })}
        </ul>
      )}
      {preview && <MediaPlayer file={preview} onClose={() => setPreviewId(null)} />}
    </section>
  )
}
