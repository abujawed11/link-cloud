import { useEffect, useRef } from 'react'

/**
 * Subscribe to /api/jobs/events (Server-Sent Events) for live download progress,
 * plus more event types on the same stream:
 *  - `storyboard`: seek-bar preview progress ({ file_id, status, progress, error })
 *  - `r2`: R2 upload progress ({ file_id, status: 'uploading' | 'r2' | 'local', progress, error })
 *  - `media-info`: thumbnail / media info status
 *    ({ file_id, media_status, media_info, duration_ms, thumb_generated_at, error })
 *  - `library`: the file list changed
 *    ({ type: 'added' | 'updated' | 'removed', file_ids, reason }), see SSE_PLAN.md
 *  - `hello`: sent by the server on every (re)connect. The first one is the
 *    initial connection; any later one means the stream was down and events may
 *    have been missed, so `onReconnect` is called to let the page catch up.
 * The browser reconnects on its own; polling stays in place as a fallback, so a
 * dropped stream only means slower updates, never a stuck progress bar.
 */
export default function useJobStream(onProgress, onStoryboard, onR2, onMediaInfo, onLibrary, onReconnect) {
  const handler = useRef(onProgress)
  const storyboardHandler = useRef(onStoryboard)
  const r2Handler = useRef(onR2)
  const mediaInfoHandler = useRef(onMediaInfo)
  const libraryHandler = useRef(onLibrary)
  const reconnectHandler = useRef(onReconnect)

  useEffect(() => {
    handler.current = onProgress
    storyboardHandler.current = onStoryboard
    r2Handler.current = onR2
    mediaInfoHandler.current = onMediaInfo
    libraryHandler.current = onLibrary
    reconnectHandler.current = onReconnect
  }, [onProgress, onStoryboard, onR2, onMediaInfo, onLibrary, onReconnect])

  useEffect(() => {
    let source
    try {
      source = new EventSource('/api/jobs/events', { withCredentials: true })
    } catch {
      return undefined
    }
    const listen = (name, ref) =>
      source.addEventListener(name, (e) => {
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

    let connectedBefore = false
    source.addEventListener('hello', () => {
      if (connectedBefore) reconnectHandler.current?.()
      connectedBefore = true
    })
    return () => source.close()
  }, [])
}
