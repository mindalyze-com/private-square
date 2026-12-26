// Screenshots are saved as WebP. Playwright only writes PNG or JPEG, so the browser converts
// the PNG with a canvas. This needs no extra tools.
import { writeFile } from 'node:fs/promises'

/** WebP quality from 0 to 1. Text stays sharp at 0.9 and files are a fraction of the PNG. */
export const QUALITY = 0.9

/** Converts PNG bytes to WebP bytes in a page of this browser. */
export async function toWebp(page, png, quality = QUALITY) {
  const data = await page.evaluate(async ({ png, quality }) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    canvas.getContext('2d').drawImage(bitmap, 0, 0)
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality })
    if (blob.type !== 'image/webp') throw new Error('This browser cannot write WebP')
    const out = new Uint8Array(await blob.arrayBuffer())
    let text = ''
    for (let i = 0; i < out.length; i += 0x8000) text += String.fromCharCode(...out.subarray(i, i + 0x8000))
    return btoa(text)
  }, { png: png.toString('base64'), quality })
  return Buffer.from(data, 'base64')
}

/** Takes a screenshot of a page or locator and saves it as WebP. path ends in .webp. */
export async function saveScreenshot(target, path, options = {}) {
  const page = typeof target.page === 'function' ? target.page() : target
  await writeFile(path, await toWebp(page, await target.screenshot(options)))
}
