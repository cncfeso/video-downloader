import path from 'node:path'
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises'
import type { Job } from '../../shared/contracts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const previewFiles = new Set(['video.mp4', 'audio.m4a', 'preview.mp4'])
const day = 24 * 60 * 60 * 1000

async function directoryInfo(directory: string) {
  const info = await lstat(directory).catch(() => undefined)
  return info?.isDirectory() && !info.isSymbolicLink() ? info : undefined
}

// Never recurse through a user-selected folder, a junction, or a directory with
// unexpected contents. A busy file is left in place for the next cleanup pass.
async function removeKnownFiles(directory: string, allowed: (name: string) => boolean): Promise<boolean> {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    if (entries.some(entry => !entry.isFile() || !allowed(entry.name))) return false
    for (const entry of entries) await unlink(path.join(directory, entry.name))
    await rmdir(directory)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export async function clearCancelledFiles(job: Job): Promise<boolean> {
  if (job.status !== 'cancelled' || job.namingVersion !== 2 || !uuid.test(job.id) || !path.isAbsolute(job.directory)) return false
  const root = path.join(job.directory, '.galaxy')
  const directory = path.join(root, job.id)
  if (!await directoryInfo(root) || !await directoryInfo(directory) || job.status !== 'cancelled') return false
  const removed = await removeKnownFiles(directory, name => /^media[.-][\w.-]+$/.test(name))
  if (removed) await rmdir(root).catch(() => {})
  return removed
}

export async function clearStalePreviews(userData: string, now = Date.now()): Promise<void> {
  const entries = await readdir(userData, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^preview-[A-Za-z0-9]{6}$/.test(entry.name)) continue
    const directory = path.join(userData, entry.name)
    const info = await directoryInfo(directory)
    if (info && info.mtimeMs <= now - day) await removeKnownFiles(directory, name => previewFiles.has(name))
  }
}
