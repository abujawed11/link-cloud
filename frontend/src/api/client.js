export async function api(path, { body, method, ...options } = {}) {
  const res = await fetch(`/api${path}`, {
    method: method || (body ? 'POST' : 'GET'),
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    ...options,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`)
    err.status = res.status
    throw err
  }
  return data
}

// ───── Seek-bar preview thumbnails ("storyboards") ─────
// See link-cloud-windows/docs/seek-preview-thumbnails.md.

/** Generate now / Retry; `force` regenerates a ready one. Returns the updated file. */
export async function generateStoryboard(fileId, force = false) {
  return (await api(`/files/${fileId}/storyboard`, { body: { force } })).file
}

/** Queues every video without a storyboard. Returns how many were queued. */
export async function generateMissingStoryboards() {
  return (await api('/files/storyboards/generate-missing', { method: 'POST' })).queued
}

/** The storyboard manifest (index.json), or null when the video has none yet. */
export async function getStoryboard(fileId) {
  try {
    return await api(`/files/${fileId}/storyboard`)
  } catch (err) {
    if (err.status === 404) return null
    throw err
  }
}

export const storyboardSheetUrl = (fileId, sheet) => `/api/files/${fileId}/storyboard/${sheet}.jpg`
