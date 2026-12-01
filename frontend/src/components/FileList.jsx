import { useState } from 'react'
import { api } from '../api/client'
import { formatBytes, formatDate } from '../utils/format'
import MediaPlayer from './MediaPlayer'

const PREVIEWABLE = /^(video|audio|image)\//

export default function FileList({ files, onChanged }) {
  const [error, setError] = useState('')
  const [preview, setPreview] = useState(null)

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

  return (
    <section className="card">
      <h2>Files on server</h2>
      {error && <p className="err">{error}</p>}
      {files.length === 0 ? (
        <p className="muted">No files stored yet.</p>
      ) : (
        <ul className="list">
          {files.map((f) => (
            <li className="item" key={f.id}>
              <div className="item-main">
                <span className="url" title={f.original_name}>
                  {f.original_name}
                </span>
                <span className="actions">
                  {PREVIEWABLE.test(f.mime_type || '') && (
                    <button type="button" className="play-btn" onClick={() => setPreview(f)}>
                      ▶ Play
                    </button>
                  )}
                  <a className="btn" href={`/api/files/${f.id}/download`}>
                    Download
                  </a>
                  <button type="button" className="danger" onClick={() => remove(f)}>
                    Delete
                  </button>
                </span>
              </div>
              <p className="muted small">
                {formatBytes(f.size_bytes)} &middot; {formatDate(f.created_at)}
              </p>
            </li>
          ))}
        </ul>
      )}
      {preview && <MediaPlayer file={preview} onClose={() => setPreview(null)} />}
    </section>
  )
}
