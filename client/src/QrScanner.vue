<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import SheetPanel from './SheetPanel.vue'

/**
 * Reads a QR code with this device's camera. The pictures stay in the browser: the browser's own
 * barcode reader gets the first try. A local decoder can also read codes the browser misses.
 */
const emit = defineEmits<{ close: []; manual: []; found: [text: string] }>()
const video = ref<HTMLVideoElement | null>(null)
const status = ref('Starting the camera…'), problem = ref('')
let stream: MediaStream | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let stopped = false

type LocalReader = (frame: HTMLVideoElement) => string | null
interface Detector { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> }
declare const BarcodeDetector: {
  new (options: { formats: string[] }): Detector
  getSupportedFormats(): Promise<string[]>
} | undefined

async function makeLocalReader(): Promise<LocalReader> {
  const { default: jsQR } = await import('jsqr')
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  return (frame) => {
    if (!context || !frame.videoWidth) return null
    // A smaller picture decodes faster and is still sharp enough for a code held up to the camera.
    const scale = Math.min(1, 640 / Math.max(frame.videoWidth, frame.videoHeight))
    canvas.width = Math.round(frame.videoWidth * scale)
    canvas.height = Math.round(frame.videoHeight * scale)
    context.drawImage(frame, 0, 0, canvas.width, canvas.height)
    const image = context.getImageData(0, 0, canvas.width, canvas.height)
    return jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })?.data ?? null
  }
}

async function makeReader() {
  let detector: Detector | undefined
  try {
    if (typeof BarcodeDetector !== 'undefined' && (await BarcodeDetector.getSupportedFormats()).includes('qr_code'))
      detector = new BarcodeDetector({ formats: ['qr_code'] })
  } catch {
    // Some browsers expose the API even when the detector is unavailable.
  }
  if (!detector) return makeLocalReader()
  let local: LocalReader | undefined
  return async (frame: HTMLVideoElement) => {
    if (local) return local(frame)
    // A native detector can stop replying even though the camera is still streaming.
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        detector.detect(frame),
        new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 1000) }),
      ])
      if (result) return result[0]?.rawValue ?? null
    } catch {
      // The local decoder can still use this frame.
    } finally {
      clearTimeout(timeout)
    }
    if (stopped) return null
    local = await makeLocalReader()
    return local(frame)
  }
}

function stop() {
  stopped = true
  clearTimeout(timer)
  stream?.getTracks().forEach((track) => track.stop())
  stream = null
}

onMounted(async () => {
  try {
    const media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
    if (stopped) {
      media.getTracks().forEach((track) => track.stop())
      return
    }
    stream = media
    const view = video.value!
    view.srcObject = media
    const [, read] = await Promise.all([view.play(), makeReader()])
    if (stopped) return
    status.value = 'Hold the QR code up to the camera.'
    const look = async () => {
      if (stopped) return
      try {
        const text = await read(view)
        if (text && !stopped) {
          stop()
          emit('found', text)
          return
        }
      } catch {
        // A frame that could not be read is skipped; the next one may work.
      }
      timer = setTimeout(look, 150)
    }
    look()
  } catch (e) {
    stop()
    status.value = ''
    problem.value = e instanceof DOMException && e.name === 'NotAllowedError'
      ? 'The camera is blocked. Allow it for this site in the browser settings, then try again.'
      : e instanceof DOMException && e.name === 'NotFoundError'
        ? 'This device has no camera.'
        : 'The camera could not be started.'
  }
})
onBeforeUnmount(stop)
</script>

<template>
  <SheetPanel title="Scan a QR code" class="scan-sheet" @close="emit('close')">
    <section class="sheet-section scan">
      <div v-if="!problem" class="scan-view">
        <video ref="video" muted playsinline aria-label="Camera picture"></video>
        <span class="scan-frame" aria-hidden="true"></span>
      </div>
      <p v-if="status" class="hint" role="status">{{ status }}</p>
      <p v-if="problem" class="error" role="alert">{{ problem }}</p>
      <p v-else class="hint">The camera image stays on this device.</p>
      <button class="secondary" type="button" @click="emit('manual')">Enter an invite link instead</button>
    </section>
  </SheetPanel>
</template>
