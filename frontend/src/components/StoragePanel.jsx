import { useState } from 'react'
import { queueAllLocalToR2 } from '../api/client'
import { formatBytes, summarizeSkipped } from '../utils/format'

// Where the user's files live: local disk vs Cloudflare R2 (see R2_PLAN.md).
// Hidden when the server has no R2 keys, so local development looks as before.
export default function StoragePanel({ summary, onChanged }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  if (!summary || !summary.r2_configured) return null
  const { local, uploading, r2 } = summary

  async function moveAll() {
    const ok = window.confirm(
      `Move ${local.count} file(s) (${formatBytes(local.bytes)}) to R2?\n\n` +
        'Each file is uploaded and checked, then its copy on the server disk is deleted. ' +
        'Files keep playing normally the whole time.'
    )
    if (!ok) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const { queued, skipped } = await queueAllLocalToR2(true)
      setNotice(
        `Queued ${queued.length} file(s).` + (skipped.length ? ` Skipped ${skipped.length}: ${summarizeSkipped(skipped)}.` : '')
      )
      onChanged()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>Cloud storage (R2)</h2>
        {local.count > 0 && (
          <button type="button" className="btn" onClick={moveAll} disabled={busy}>
            Move all to R2
          </button>
        )}
      </div>
      <div className="storage-grid">
        <div>
          <span className="st-badge st-local">Local</span> {local.count} file(s), {formatBytes(local.bytes)}
        </div>
        {uploading.count > 0 && (
          <div>
            <span className="st-badge st-uploading">Uploading</span> {uploading.count} file(s), {formatBytes(uploading.bytes)}
          </div>
        )}
        <div>
          <span className="st-badge st-r2">R2</span> {r2.count} file(s), {formatBytes(r2.bytes)}
        </div>
      </div>
      {local.failed > 0 && (
        <p className="err small">
          {local.failed} upload(s) failed. Use Retry R2 on those files below.
        </p>
      )}
      {r2.with_local_copy > 0 && (
        <p className="muted small">
          {r2.with_local_copy} file(s) on R2 still have a spare copy on the server disk (Delete local copy frees it).
        </p>
      )}
      {error && <p className="err small">{error}</p>}
      {notice && <p className="muted small">{notice}</p>}
    </section>
  )
}
