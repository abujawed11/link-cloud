import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import { formatBytes, formatEta, formatSpeed } from '../utils/format'

// Uploads files from this device in resumable pieces (see backend
// services/uploadService.js). One file at a time; a dropped connection is
// retried automatically and continues from the last byte the server has.
// An upload interrupted by closing the page shows under "Unfinished": choosing
// the same file again continues it.

const MAX_RETRIES = 8
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let nextId = 1

// One piece with XHR (fetch can't report upload progress).
function putPiece(key, offset, blob, onProgress, xhrRef) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhrRef.current = xhr
    xhr.open('PUT', `/api/uploads/${key}/chunk?offset=${offset}`)
    xhr.withCredentials = true
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = (e) => onProgress(e.loaded)
    xhr.onload = () => {
      let data = {}
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data)
      reject(Object.assign(new Error(data.error || `Upload failed (${xhr.status})`), { status: xhr.status, offset: data.offset }))
    }
    xhr.onerror = () => reject(Object.assign(new Error('Connection lost'), { status: 0 }))
    xhr.onabort = () => reject(Object.assign(new Error('Cancelled'), { cancelled: true }))
    xhr.send(blob)
  })
}

// Worth retrying: no connection, a timeout, or a server/proxy hiccup.
const retryable = (err) => err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500

export default function UploadPanel({ usage, onUploaded, onUnauthorized }) {
  const [items, setItems] = useState([])
  const [unfinished, setUnfinished] = useState([])
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef(null)
  const xhrRef = useRef(null)
  const cancelRef = useRef(null) // id of the item the user cancelled
  const runningRef = useRef(false)
  // The queue runner reads the latest list from here (state is a render behind
  // inside an async loop); every change to `items` goes through setQueue.
  const itemsRef = useRef(items)
  const setQueue = useCallback((change) => {
    setItems((list) => {
      const next = change(list)
      itemsRef.current = next
      return next
    })
  }, [])

  const update = useCallback(
    (id, patch) => setQueue((list) => list.map((it) => (it.id === id ? { ...it, ...patch } : it))),
    [setQueue]
  )

  const loadUnfinished = useCallback(async () => {
    try {
      setUnfinished((await api('/uploads')).uploads)
    } catch (err) {
      if (err.status === 401) onUnauthorized()
    }
  }, [onUnauthorized])

  useEffect(() => {
    loadUnfinished()
  }, [loadUnfinished])

  // Leaving the page mid-upload: ask first (it can be continued later, but still).
  const uploading = items.some((it) => it.status === 'uploading')
  useEffect(() => {
    if (!uploading) return undefined
    const warn = (e) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [uploading])

  const uploadOne = useCallback(
    async (item) => {
      const { file, id } = item
      update(id, { status: 'uploading', error: '' })
      const { upload } = await api('/uploads', { body: { name: file.name, size: file.size, type: file.type } })
      update(id, { key: upload.key, sent: upload.offset, resumed: upload.offset > 0 })
      let offset = upload.offset
      let retries = 0
      const samples = [{ at: Date.now(), bytes: offset }]

      while (offset < file.size) {
        if (cancelRef.current === id) throw Object.assign(new Error('Cancelled'), { cancelled: true })
        const piece = file.slice(offset, offset + upload.chunkSize)
        try {
          const result = await putPiece(
            upload.key,
            offset,
            piece,
            (loaded) => {
              const now = Date.now()
              const sent = offset + loaded
              samples.push({ at: now, bytes: sent })
              while (samples.length > 2 && now - samples[0].at > 5000) samples.shift()
              const span = (now - samples[0].at) / 1000
              update(id, { sent, speed: span > 0.3 ? (sent - samples[0].bytes) / span : 0 })
            },
            xhrRef
          )
          offset = result.upload.offset
          retries = 0
          update(id, { sent: offset, waiting: '' })
          if (result.file) return result.file
        } catch (err) {
          if (err.cancelled || cancelRef.current === id) throw Object.assign(new Error('Cancelled'), { cancelled: true })
          if (err.status === 401) {
            onUnauthorized()
            throw err
          }
          if (err.status === 409 && err.offset != null) {
            offset = err.offset // the server knows better where we are
            continue
          }
          if (!retryable(err) || retries >= MAX_RETRIES) throw err
          retries += 1
          const delay = Math.min(30, 2 ** retries)
          update(id, { waiting: `${err.message}, retrying in ${delay}s…`, speed: 0 })
          await sleep(delay * 1000)
          // Ask where the server got to before sending again.
          try {
            offset = (await api(`/uploads/${upload.key}`)).upload.offset
          } catch {
            /* still offline: the next attempt will tell */
          }
        }
      }
      return null
    },
    [update, onUnauthorized]
  )

  // Works through the queue, one file at a time.
  const run = useCallback(async () => {
    if (runningRef.current) return
    runningRef.current = true
    try {
      for (;;) {
        const item = itemsRef.current.find((it) => it.status === 'waiting')
        if (!item) break
        try {
          await uploadOne(item)
          update(item.id, { status: 'done', speed: 0, waiting: '' })
          onUploaded()
        } catch (err) {
          if (err.cancelled) update(item.id, { status: 'cancelled', speed: 0, waiting: '' })
          else update(item.id, { status: 'failed', error: err.message, speed: 0, waiting: '' })
        }
        await sleep(0) // let React apply the status change before picking the next file
      }
    } finally {
      runningRef.current = false
      loadUnfinished()
    }
  }, [uploadOne, update, onUploaded, loadUnfinished])

  function addFiles(fileList) {
    const max = usage?.max_file_bytes
    const added = Array.from(fileList).map((file) => ({
      id: nextId++,
      file,
      status: max && file.size > max ? 'failed' : 'waiting',
      error: max && file.size > max ? `Larger than the ${formatBytes(max)} limit` : '',
      sent: 0,
      speed: 0,
      waiting: '',
    }))
    if (!added.length) return
    setQueue((list) => [...list, ...added])
    setTimeout(run, 0)
  }

  async function cancel(item) {
    if (item.status === 'waiting') {
      update(item.id, { status: 'cancelled' })
      return
    }
    cancelRef.current = item.id
    xhrRef.current?.abort()
    // Free the server space too (it would expire on its own after a day). The
    // server is still finishing the aborted piece for a moment, so try twice.
    if (item.key) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await sleep(600)
        const ok = await api(`/uploads/${item.key}`, { method: 'DELETE' }).then(() => true, (err) => err.status === 404)
        if (ok) break
      }
    }
    loadUnfinished()
  }

  function retry(item) {
    cancelRef.current = null
    update(item.id, { status: 'waiting', error: '' })
    setTimeout(run, 0)
  }

  async function discard(upload) {
    await api(`/uploads/${upload.key}`, { method: 'DELETE' }).catch(() => {})
    loadUnfinished()
  }

  const clearFinished = () => setQueue((list) => list.filter((it) => !['done', 'cancelled'].includes(it.status)))
  // Unfinished uploads that aren't already being continued right now.
  const activeKeys = new Set(items.filter((it) => it.status === 'uploading').map((it) => it.key))
  const leftovers = unfinished.filter((u) => !activeKeys.has(u.key))

  return (
    <section className="card">
      <div className="item-main">
        <h2>Upload from this device</h2>
        {items.some((it) => ['done', 'cancelled'].includes(it.status)) && (
          <button type="button" className="link" onClick={clearFinished}>
            Clear finished
          </button>
        )}
      </div>

      <div
        className={`dropzone ${dragging ? 'dragging' : ''}`}
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          addFiles(e.dataTransfer.files)
        }}
        onClick={() => inputRef.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && inputRef.current?.click()}
      >
        <p>
          <strong>Drop files here</strong> or <span className="linklike">choose files</span>
        </p>
        <p className="muted small">
          Big files are fine: they go up in pieces and continue where they stopped if the connection drops.
          {usage?.max_file_bytes ? ` Up to ${formatBytes(usage.max_file_bytes)} per file.` : ''}
        </p>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles(e.target.files)
            e.target.value = ''
          }}
        />
      </div>

      {leftovers.length > 0 && (
        <div className="unfinished">
          <p className="muted small">Unfinished uploads: choose the same file again to continue.</p>
          <ul className="list">
            {leftovers.map((u) => (
              <li key={u.key} className="item">
                <div className="item-main">
                  <span className="url">{u.name}</span>
                  <span className="actions">
                    <span className="muted small">
                      {formatBytes(u.offset)} / {formatBytes(u.size)}
                    </span>
                    <button type="button" className="link" onClick={() => discard(u)}>
                      Discard
                    </button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {items.length > 0 && (
        <ul className="list">
          {items.map((it) => {
            const pct = it.file.size ? Math.min(100, Math.floor((it.sent / it.file.size) * 100)) : 0
            const showBar = it.status === 'uploading' || (it.status === 'failed' && it.sent > 0)
            return (
              <li key={it.id} className="item">
                <div className="item-main">
                  <span className="url" title={it.file.name}>
                    {it.file.name}
                  </span>
                  <span className="actions">
                    <span className={`badge ${it.status === 'uploading' ? 'downloading' : it.status}`}>
                      {it.status === 'waiting' ? 'queued' : it.status}
                    </span>
                    {it.status === 'failed' && (
                      <button type="button" className="btn" onClick={() => retry(it)}>
                        Retry
                      </button>
                    )}
                    {(it.status === 'uploading' || it.status === 'waiting') && (
                      <button type="button" className="danger" onClick={() => cancel(it)}>
                        Cancel
                      </button>
                    )}
                  </span>
                </div>
                {showBar && (
                  <div className="progress">
                    <div className="bar" style={{ width: `${pct}%` }} />
                    <span className="progress-text">
                      {formatBytes(it.sent)} / {formatBytes(it.file.size)} ({pct}%)
                      {it.status === 'uploading' && formatSpeed(it.speed) ? ` · ${formatSpeed(it.speed)}` : ''}
                      {it.status === 'uploading' && formatEta(it.sent, it.file.size, it.speed)
                        ? ` · ${formatEta(it.sent, it.file.size, it.speed)} left`
                        : ''}
                      {it.resumed && it.status === 'uploading' ? ' · continued' : ''}
                    </span>
                  </div>
                )}
                {it.status === 'done' && <p className="muted small">{formatBytes(it.file.size)} · added to your files</p>}
                {it.waiting && <p className="muted small">{it.waiting}</p>}
                {it.status === 'failed' && <p className="err small">{it.error}</p>}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
