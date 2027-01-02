// Hands one file the app itself holds (a stored ticket, a document, a generated GPX/.ics) to the system share or
// open sheet of the native app. A WebView cannot download blob: URLs or show PDFs, so the browser's anchor download
// does not work there. The bridge takes the bytes from the app and never reads, lists or browses device files.
import { rumboShell } from './rumboShell'

/** Larger files are refused before they cross the bridge as base64. */
export const MAX_SHARE_BYTES = 25 * 1024 * 1024

export type ShareFile = { name: string; mimeType: string; blob: Blob }

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.readAsDataURL(blob)
  })
}

/** Opens the system share/open sheet for the file. Rejects when the file is too large or the shell cannot do it. */
export async function shareFile(file: ShareFile): Promise<void> {
  if (file.blob.size > MAX_SHARE_BYTES) throw new Error('file too large')
  const data = await toBase64(file.blob)
  const { shell } = await rumboShell()
  await shell.shareFile({ filename: file.name, mimeType: file.mimeType || file.blob.type || 'application/octet-stream', data })
}
