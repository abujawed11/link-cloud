import { useCallback, useEffect, useRef, useState } from 'react'
import { api, getR2Summary } from '../api/client'
import UrlForm from '../components/UrlForm'
import UploadPanel from '../components/UploadPanel'
import JobList from '../components/JobList'
import FileList from '../components/FileList'
import TrashPanel from '../components/TrashPanel'
import UsageBar from '../components/UsageBar'
import StoragePanel from '../components/StoragePanel'
import useJobStream from '../hooks/useJobStream'

// SSE carries live progress. Polling runs only while the stream is down (or the
// server is too old to send visible pings); after a reconnect the page reloads
// once to catch rows that changed meanwhile. See LIVE_PROGRESS_PLAN.md part A.
const POLL_MS = 8000

export default function Dashboard({ user, onLogout, onUnauthorized }) {
  const [jobs, setJobs] = useState([])
  const [files, setFiles] = useState([])
  const [usage, setUsage] = useState(null)
  const [r2Summary, setR2Summary] = useState(null)
  // Bumped on each file-list reload, so the Trash panel reloads with it
  // (a file trashed or restored here or in another app).
  const [trashKey, setTrashKey] = useState(0)
  // False until the first `hello` from a server that sends visible pings.
  const [streamUp, setStreamUp] = useState(false)
  const doneCount = useRef(0)

  // Local vs R2 totals. A server without R2 support (404) just shows no panel.
  const loadSummary = useCallback(async () => {
    try {
      setR2Summary(await getR2Summary())
    } catch {
      setR2Summary(null)
    }
  }, [])

  const loadFiles = useCallback(async () => {
    try {
      setFiles((await api('/files')).files)
      setTrashKey((k) => k + 1)
      setUsage(await api('/jobs/usage'))
      loadSummary()
    } catch (err) {
      if (err.status === 401) onUnauthorized()
    }
  }, [onUnauthorized, loadSummary])

  const loadJobs = useCallback(async () => {
    try {
      const { jobs: list } = await api('/jobs')
      setJobs(list)
      // Refresh the file list whenever a download finishes
      const done = list.filter((j) => j.status === 'done').length
      if (done !== doneCount.current) {
        doneCount.current = done
        loadFiles()
      }
    } catch (err) {
      if (err.status === 401) onUnauthorized()
    }
  }, [loadFiles, onUnauthorized])

  // Merge a live snapshot into the job we already have.
  const applyProgress = useCallback(
    (snap) => {
      setJobs((current) => {
        const index = current.findIndex((j) => Number(j.id) === Number(snap.id))
        if (index === -1) {
          loadJobs() // a job we have not seen yet
          return current
        }
        const next = [...current]
        next[index] = { ...next[index], ...snap }
        return next
      })
      if (snap.status === 'done') loadFiles()
    },
    [loadJobs, loadFiles]
  )

  // Seek-bar preview progress: patch the file in place.
  const applyStoryboard = useCallback((snap) => {
    setFiles((current) =>
      current.map((f) =>
        Number(f.id) === Number(snap.file_id)
          ? {
              ...f,
              storyboard_status: snap.status,
              storyboard_progress: snap.progress ?? 0,
              storyboard_error: snap.error ?? null,
            }
          : f
      )
    )
  }, [])

  // R2 upload progress: patch the file in place; when one finishes or gives
  // up, reload so the totals (and r2_keep_local) are exact.
  const applyR2 = useCallback(
    (snap) => {
      setFiles((current) =>
        current.map((f) => {
          if (Number(f.id) !== Number(snap.file_id)) return f
          if (snap.status === 'uploading') {
            return {
              ...f,
              storage_location: 'uploading',
              r2_progress: snap.progress ?? 0,
              r2_speed_bps: snap.speed_bps ?? 0,
              r2_error: snap.error ?? null,
            }
          }
          return {
            ...f,
            storage_location: snap.status,
            r2_progress: undefined,
            r2_speed_bps: undefined,
            r2_error: snap.error ?? null,
          }
        })
      )
      if (snap.status === 'r2' || snap.status === 'local') loadFiles()
    },
    [loadFiles]
  )

  // Thumbnail / media info status: patch the file in place (the new
  // thumb_generated_at makes the thumbnail <img> load the new image).
  const applyMediaInfo = useCallback((snap) => {
    setFiles((current) =>
      current.map((f) => {
        if (Number(f.id) !== Number(snap.file_id)) return f
        const next = { ...f, media_status: snap.media_status, media_error: snap.error ?? null }
        if (snap.media_status === 'ready') {
          next.media_info = snap.media_info ?? null
          next.duration_ms = snap.duration_ms ?? null
          next.thumb_generated_at = snap.thumb_generated_at ?? null
        }
        return next
      })
    )
  }, [])

  // The file list changed somewhere (another browser, the Windows app, a
  // finished download/upload): reload it. Events that come close together
  // (a bulk action, Empty Trash) share one reload. The list is small and
  // re-rendered anyway, so a full reload is simpler than patching it.
  const libraryTimer = useRef(null)
  const applyLibrary = useCallback(() => {
    clearTimeout(libraryTimer.current)
    libraryTimer.current = setTimeout(loadFiles, 500)
  }, [loadFiles])
  useEffect(() => () => clearTimeout(libraryTimer.current), [])

  // The stream was down for a while and events may have been lost: catch up once.
  const onReconnect = useCallback(() => {
    loadJobs()
    loadFiles()
  }, [loadJobs, loadFiles])

  useJobStream(applyProgress, applyStoryboard, applyR2, applyMediaInfo, applyLibrary, onReconnect, setStreamUp)

  // Fallback for a dropped stream: while any file waits for or is uploading
  // to R2, refresh the list now and then so its badge can't get stuck.
  const r2Busy = files.some((f) => f.storage_location === 'queued' || f.storage_location === 'uploading')
  useEffect(() => {
    if (!r2Busy || streamUp) return undefined
    const timer = setInterval(loadFiles, POLL_MS * 2)
    return () => clearInterval(timer)
  }, [r2Busy, streamUp, loadFiles])

  // Load once on mount.
  useEffect(() => {
    loadJobs()
    loadFiles()
  }, [loadJobs, loadFiles])

  // Fallback for a dropped stream: poll the job list.
  useEffect(() => {
    if (streamUp) return undefined
    const timer = setInterval(loadJobs, POLL_MS)
    return () => clearInterval(timer)
  }, [streamUp, loadJobs])

  return (
    <main className="app">
      <header className="topbar">
        <h1>Link Cloud</h1>
        <span>
          <span className="muted">{user.email}</span>{' '}
          <button type="button" className="link" onClick={onLogout}>
            Log out
          </button>
        </span>
      </header>
      <UrlForm onCreated={loadJobs} usage={usage} />
      <UploadPanel usage={usage} onUploaded={loadFiles} onUnauthorized={onUnauthorized} />
      <UsageBar usage={usage} />
      <StoragePanel summary={r2Summary} onChanged={loadFiles} />
      <JobList jobs={jobs} onChanged={loadJobs} />
      <FileList
        files={files}
        onChanged={loadFiles}
        onFileUpdated={applyStoryboard}
        r2Configured={!!r2Summary?.r2_configured}
        onStorageChanged={loadFiles}
      />
      <TrashPanel refreshKey={trashKey} onChanged={loadFiles} />
    </main>
  )
}
