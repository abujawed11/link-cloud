import { useEffect, useRef } from 'react'

/**
 * Subscribe to /api/jobs/events (Server-Sent Events) for live download progress,
 * and - as `storyboard` events on the same stream - seek-bar preview progress
 * ({ file_id, status, progress, error }).
 * The browser reconnects on its own; polling stays in place as a fallback, so a
 * dropped stream only means slower updates, never a stuck progress bar.
 */
export default function useJobStream(onProgress, onStoryboard) {
  const handler = useRef(onProgress)
  const storyboardHandler = useRef(onStoryboard)

  useEffect(() => {
    handler.current = onProgress
    storyboardHandler.current = onStoryboard
  }, [onProgress, onStoryboard])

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
    return () => source.close()
  }, [])
}
