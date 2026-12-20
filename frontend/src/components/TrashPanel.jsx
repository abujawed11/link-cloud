import { useCallback, useEffect, useState } from 'react'
import { deleteForever, emptyTrash, getTrash, restoreFile } from '../api/client'
import { fileName, formatBytes, formatDate } from '../utils/format'

// Files moved to the Trash (Delete in the file list, here or in the Windows
// app). Restore puts one back; Delete forever and Empty Trash remove files
// for good. The server also deletes them after retention_days.
//
// `refreshKey` changes whenever the library may have changed (a delete here,
// a restore from the Windows app, ...), so the list reloads with it.
export default function TrashPanel({ refreshKey, onChanged }) {
  const [files, setFiles] = useState([])
  const [retentionDays, setRetentionDays] = useState(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    try {
      const data = await getTrash()
      setFiles(data.files || [])
      setRetentionDays(data.retention_days ?? null)
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load, refreshKey])

  async function run(action) {
    setError('')
    setNotice('')
    setBusy(true)
    try {
      await action()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
      load()
    }
  }

  const restore = (file) =>
    run(async () => {
      await restoreFile(file.id)
      setNotice(`Restored "${fileName(file)}".`)
      onChanged()
    })

  const removeForever = (file) =>
    run(async () => {
      if (!window.confirm(`Delete "${fileName(file)}" forever?

This can't be undone.`)) return
      await deleteForever(file.id)
      onChanged()
    })

  const emptyAll = () =>
    run(async () => {
      if (!window.confirm(`Delete all ${files.length} file(s) in the Trash forever?

This can't be undone.`)) return
      const deleted = await emptyTrash()
      setNotice(`Deleted ${deleted} file(s) for good.`)
      onChanged()
    })

  const totalBytes = files.reduce((sum, f) => sum + Number(f.size_bytes || 0), 0)

  return (
    <section className="card">
      <div className="card-head">
        <h2>
          Trash{' '}
          <span className="muted small">
            ({files.length}
            {files.length > 0 && <> &middot; {formatBytes(totalBytes)}</>})
          </span>
        </h2>
        <span className="actions">
          {files.length > 0 && (
            <button type="button" className="btn btn-secondary" onClick={() => setOpen((o) => !o)}>
              {open ? 'Hide' : 'Show'}
            </button>
          )}
          {files.length > 0 && (
            <button type="button" className="danger" disabled={busy} onClick={emptyAll}>
              Empty Trash
            </button>
          )}
        </span>
      </div>
      {error && <p className="err">{error}</p>}
      {notice && <p className="muted small">{notice}</p>}
      {files.length === 0 ? (
        <p className="muted">The Trash is empty.</p>
      ) : (
        retentionDays != null && (
          <p className="muted small">Files in the Trash are deleted for good after {retentionDays} days.</p>
        )
      )}
      {open && files.length > 0 && (
        <ul className="list">
          {files.map((f) => (
            <li className="item" key={f.id}>
              <div className="item-main">
                <span className="url" title={f.original_name}>
                  {fileName(f)}
                </span>
                <span className="actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => restore(f)}>
                    Restore
                  </button>
                  <button type="button" className="danger" disabled={busy} onClick={() => removeForever(f)}>
                    Delete forever
                  </button>
                </span>
              </div>
              <p className="muted small">
                {formatBytes(f.size_bytes)} &middot; deleted {formatDate(f.deleted_at)}
                {f.purge_at && <> &middot; gone for good {formatDate(f.purge_at)}</>}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
