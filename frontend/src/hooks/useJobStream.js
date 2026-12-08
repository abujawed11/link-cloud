import { useEffect, useRef } from 'react'

const RETRY_MIN_MS = 3000
const RETRY_MAX_MS = 30000

/**
 * Subscribe to /api/jobs/events (Server-Sent Events) for live download progress,
 * plus more event types on the same stream:
 *  - `storyboard`: seek-bar preview progress ({ file_id, status, progress, error })
 *  - `r2`: R2 upload progress ({ file_id, status: 'uploading' | 'r2' | 'local',
 *    progress, error, bytes_uploaded, bytes_total, speed_bps })
 *  - `media-info`: thumbnail / media info status
 *    ({ file_id, media_status, media_info, duration_ms, thumb_generated_at, error })
 *  - `library`: the file list changed
 *    ({ type: 'added' | 'updated' | 'removed', file_ids, reason }), see SSE_PLAN.md
 *  - `hello`: sent by the server on every (re)connect. The first one is the
 *    initial connection; any later one means the stream was down and events may
 *    have been missed, so `onReconnect` is called to let the page catch up.
 *  - `ping`: a heartbeat every `ping_ms` (given in `hello`).
 *
 * `onStatus(live)` says whether the page can rely on the stream (see
 * LIVE_PROGRESS_PLAN.md A2): true after `hello` from a server that sends visible
 * pings, false when the stream errors or the watchdog finds it silent. The page
 * polls only while it is false. A watchdog of 3 × ping_ms catches a stream that
 * looks open but is dead: it closes it and opens a new one. An older server
 * without `ping_ms` only sends comment pings the page cannot see, so the
 * watchdog stays off and `live` stays false (the page keeps polling, as before).
 */
export default function useJobStream(onProgress, onStoryboard, onR2, onMediaInfo, onLibrary, onReconnect, onStatus) {
  const handler = useRef(onProgress)
  const storyboardHandler = useRef(onStoryboard)
  const r2Handler = useRef(onR2)
  const mediaInfoHandler = useRef(onMediaInfo)
  const libraryHandler = useRef(onLibrary)
  const reconnectHandler = useRef(onReconnect)
  const statusHandler = useRef(onStatus)

  useEffect(() => {
    handler.current = onProgress
    storyboardHandler.current = onStoryboard
    r2Handler.current = onR2
    mediaInfoHandler.current = onMediaInfo
    libraryHandler.current = onLibrary
    reconnectHandler.current = onReconnect
    statusHandler.current = onStatus
  }, [onProgress, onStoryboard, onR2, onMediaInfo, onLibrary, onReconnect, onStatus])

  useEffect(() => {
    let source = null
    let stopped = false
    let pingMs = 0
    let watchdog = null
    let retryTimer = null
    let retryMs = RETRY_MIN_MS
    let connectedBefore = false

    const setStatus = (live) => statusHandler.current?.(live)

    // Close this stream and open a new one after a delay (backing off while
    // the server keeps refusing). Its `hello` then counts as a reconnect.
    const restart = () => {
      clearTimeout(watchdog)
      clearTimeout(retryTimer)
      source?.close()
      setStatus(false)
      if (stopped) return
      retryTimer = setTimeout(open, retryMs)
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS)
    }

    // Any event proves the stream is alive.
    const alive = () => {
      clearTimeout(watchdog)
      if (pingMs > 0) watchdog = setTimeout(restart, pingMs * 3)
    }

    function open() {
      if (stopped) return
      try {
        source = new EventSource('/api/jobs/events', { withCredentials: true })
      } catch {
        setStatus(false)
        return
      }
      const listen = (name, ref) =>
        source.addEventListener(name, (e) => {
          alive()
          try {
            ref.current?.(JSON.parse(e.data))
          } catch {
            /* ignore malformed frames */
          }
        })
      listen('progress', handler)
      listen('storyboard', storyboardHandler)
      listen('r2', r2Handler)
      listen('media-info', mediaInfoHandler)
      listen('library', libraryHandler)
      source.addEventListener('ping', alive)

      source.addEventListener('hello', (e) => {
        let data = {}
        try {
          data = JSON.parse(e.data) || {}
        } catch {
          /* no data: treat as an older server */
        }
        pingMs = Number(data.ping_ms) || 0
        retryMs = RETRY_MIN_MS
        alive()
        if (connectedBefore) reconnectHandler.current?.()
        connectedBefore = true
        setStatus(pingMs > 0)
      })

      source.onerror = () => {
        clearTimeout(watchdog)
        setStatus(false)
        // CONNECTING: the browser retries by itself. CLOSED: it has given up
        // (an HTTP error, for example), so start a new stream ourselves.
        if (source.readyState === EventSource.CLOSED) restart()
      }
    }

    open()
    return () => {
      stopped = true
      clearTimeout(watchdog)
      clearTimeout(retryTimer)
      source?.close()
    }
  }, [])
}
