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

// ───── Library thumbnails + media info ─────
// Made once per file by the server, see link-cloud-windows/docs/library-thumbnails.md.

/** The file's thumbnail URL, or null when it has none. `v` makes each version cacheable for good. */
export const thumbnailUrl = (file) =>
  file.thumb_generated_at
    ? `/api/files/${file.id}/thumbnail?v=${encodeURIComponent(file.thumb_generated_at)}`
    : null

// ───── Trash ─────
// DELETE /files/:id moves a file to the Trash; the server deletes it for
// good after retention_days.

/** { files: [... with deleted_at, purge_at], retention_days } */
export async function getTrash() {
  return api('/files/trash')
}

/** Puts a file back in the library. Returns the file. */
export async function restoreFile(fileId) {
  return (await api(`/files/${fileId}/restore`, { method: 'POST' })).file
}

/** Deletes one file for good (from the library or the Trash). */
export async function deleteForever(fileId) {
  return api(`/files/${fileId}?permanent=1`, { method: 'DELETE' })
}

/** Deletes everything in the Trash for good. Returns how many files were deleted. */
export async function emptyTrash() {
  return (await api('/files/trash', { method: 'DELETE' })).deleted
}

// ───── Cloudflare R2 storage ─────
// See R2_PLAN.md. Move = upload, verify, delete the local copy;
// Copy = upload, verify, keep the local copy. The worker does the upload;
// these calls queue it.

/** Move (deleteLocal true) or Copy one file to R2. Also used as Retry. Returns the updated file. */
export async function queueToR2(fileId, deleteLocal) {
  return (await api(`/files/${fileId}/r2`, { body: { deleteLocal } })).file
}

/** Move or Copy several files. Returns { queued: [ids], skipped: [{ id, reason }] }. */
export async function queueManyToR2(ids, deleteLocal) {
  return api('/files/r2/bulk', { body: { ids, deleteLocal } })
}

/** Every file still on local disk. Returns { queued, skipped }. */
export async function queueAllLocalToR2(deleteLocal) {
  return api('/files/r2/all-local', { body: { deleteLocal } })
}

/** Deletes the local spare of a file verified on R2. Returns the updated file. */
export async function deleteLocalCopy(fileId) {
  return (await api(`/files/${fileId}/local`, { method: 'DELETE' })).file
}

/** { local: {count, bytes, failed}, uploading: {count, bytes}, r2: {count, bytes, with_local_copy}, r2_configured } */
export async function getR2Summary() {
  return api('/files/r2/summary')
}
