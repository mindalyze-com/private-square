// Images shared in a room show inline. The sender seals a small preview, the image type and its
// dimensions in the file offer, so everyone sees the picture at once; the original travels as
// an ordinary encrypted file and is fetched only when someone opens it.
import type { ImageDetails } from './types.ts'

/** Image types every current browser shows. SVG is left out: it is a document, not a picture. */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'])
const EXTENSIONS: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp',
}
/** The preview's encoded size; it stays in the relay's event memory as long as the offer. */
const PREVIEW_BYTES = 12 * 1024
/** The longest preview edges tried, largest first. */
const PREVIEW_EDGES = [480, 360, 240, 160]
const PREVIEW_QUALITY = [0.72, 0.55, 0.4]
/** Larger files are shared without a preview rather than decoded in the page. */
const DECODE_LIMIT = 64 * 1024 * 1024
const MAX_EDGE = 100000
/** A base64 data URL of at most PREVIEW_BYTES, with room for its prefix. */
const PREVIEW_URL = /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/
const PREVIEW_CHARS = 64 + Math.ceil(PREVIEW_BYTES / 3) * 4

/** The image type of a file, from its type or else its name; empty for other files. */
export function imageType(file: Pick<File, 'type' | 'name'>) {
  if (IMAGE_TYPES.has(file.type)) return file.type
  if (file.type) return ''
  return EXTENSIONS[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? ''
}

/** Checks the image details of a received offer. Anything unexpected shows the file as a file. */
export function readImage(value: unknown): ImageDetails | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { type, width, height, preview } = value as Record<string, unknown>
  const edge = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= MAX_EDGE
  if (typeof type !== 'string' || !IMAGE_TYPES.has(type) || !edge(width) || !edge(height) ||
      typeof preview !== 'string' || preview.length > PREVIEW_CHARS || !PREVIEW_URL.test(preview))
    return undefined
  return { type, width: width as number, height: height as number, preview }
}

function canvasOf(width: number, height: number) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

function encode(canvas: OffscreenCanvas | HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type, quality }).catch(() => null)
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality))
}

async function dataUrl(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return 'data:' + blob.type + ';base64,' + btoa(binary)
}

/**
 * Makes the sealed details of an image: its type, dimensions and a preview of at most 12 KiB.
 * Returns nothing for other files and for images this browser cannot decode.
 */
export async function describeImage(file: File): Promise<ImageDetails | undefined> {
  const type = imageType(file)
  if (!type || !file.size || file.size > DECODE_LIMIT) return undefined
  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(file)
    const { width, height } = bitmap
    if (!width || !height || width > MAX_EDGE || height > MAX_EDGE) return undefined
    for (const edge of PREVIEW_EDGES) {
      const scale = Math.min(1, edge / Math.max(width, height))
      const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale))
      const canvas = canvasOf(w, h)
      const context = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null
      if (!context) return undefined
      context.drawImage(bitmap, 0, 0, w, h)
      for (const quality of PREVIEW_QUALITY) {
        let blob = await encode(canvas, 'image/webp', quality)
        // Browsers without a WebP encoder return PNG; JPEG is smaller then, over a white
        // background for transparent images.
        if (blob?.type !== 'image/webp') {
          context.globalCompositeOperation = 'destination-over'
          context.fillStyle = '#fff'
          context.fillRect(0, 0, w, h)
          context.globalCompositeOperation = 'source-over'
          blob = await encode(canvas, 'image/jpeg', quality)
        }
        if (blob && blob.size <= PREVIEW_BYTES && (blob.type === 'image/webp' || blob.type === 'image/jpeg'))
          return { type, width, height, preview: await dataUrl(blob) }
      }
    }
    return undefined
  } catch {
    return undefined
  } finally {
    bitmap?.close()
  }
}

const stamp = (date: Date) => {
  const two = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ` +
    `${two(date.getHours())}.${two(date.getMinutes())}.${two(date.getSeconds())}`
}

/** Pasted text too long for a message, as a text file named with the time. */
export function pastedText(text: string, now = new Date()) {
  return new File([text], 'Pasted text ' + stamp(now) + '.txt', { type: 'text/plain', lastModified: now.getTime() })
}

/**
 * Names a pasted file. Browsers call every pasted screenshot image.png; give it the time
 * instead, so several pasted images can be told apart and saved side by side.
 */
export function pastedFile(file: File, index: number, now = new Date()) {
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file
  const type = imageType(file)
  const extension = Object.entries(EXTENSIONS).find(([, t]) => t === type)?.[0] ?? 'png'
  const name = 'Pasted image ' + stamp(now) + (index ? ' (' + (index + 1) + ')' : '') + '.' + extension
  return new File([file], name, { type: file.type, lastModified: file.lastModified })
}
