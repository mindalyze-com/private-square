<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { fileSize, timeLeft } from './download-progress.ts'
import { readable } from './files.ts'
import { displayName } from './display-name.ts'
import { downloadState, offerState } from './transfer-state.ts'
import MemberAvatar from './MemberAvatar.vue'
import UiIcon from './UiIcon.vue'
import type { FileMessage, RoomEvent, RoomState } from './types.ts'

const props = defineProps<{ event: RoomEvent; state: RoomState; showSender: boolean }>()
const emit = defineEmits<{
  expand: []
  download: [event: FileMessage]
  remove: [id: string]
  cancel: []
  continue: [event: FileMessage]
  stop: [event: FileMessage]
  shareAgain: [event: FileMessage]
  retry: [id: string]
  discard: [id: string]
  open: [event: FileMessage]
}>()

/** A message longer than this many lines shows collapsed, with a control to show all of it. */
const LINES = 5
const article = ref<HTMLElement | null>(null), body = ref<HTMLElement | null>(null)
const long = ref(false), expanded = ref(false)
/**
 * Decides whether the text needs collapsing at the current width. A collapsed text is long
 * while it overflows its lines; otherwise the inline text's height counts its lines.
 */
function measure() {
  const el = body.value
  if (!el || expanded.value) return
  if (long.value) {
    long.value = el.scrollHeight > el.clientHeight + 1
    return
  }
  const line = parseFloat(getComputedStyle(el).lineHeight) || 21
  long.value = el.getBoundingClientRect().height > line * (LINES + 0.5)
}
// The article spans the conversation's width, so it resizes when the window does.
let resized: ResizeObserver | undefined
onMounted(() => {
  if (props.event.kind !== 'text' || !article.value) return
  measure()
  resized = new ResizeObserver(() => requestAnimationFrame(measure))
  resized.observe(article.value)
})
onBeforeUnmount(() => resized?.disconnect())

async function toggle() {
  expanded.value = !expanded.value
  if (expanded.value) return emit('expand')
  await nextTick()
  // Showing less keeps the message in view when the reader was at its end.
  article.value?.scrollIntoView({ block: 'nearest' })
  measure()
}

// A file's checksum stays folded under the footer until the reader asks for it.
const checksumShown = ref(false)
const checksumId = 'checksum-' + props.event.id
const clock = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' })
const transfer = computed(() => props.state.download?.id === props.event.id ? props.state.download : null)
const downloadPhase = computed(() => props.event.kind === 'file' ? downloadState(props.event, props.state) : '')
const offerPhase = computed(() => props.event.kind === 'file' ? offerState(props.event, props.state) : '')
const audience = computed(() => props.state.audiences.get(props.event.id))
const confirmed = computed(() => [...audience.value?.receipts.values() ?? []].filter((r) => r.state === 'confirmed').length)
const downloading = computed(() => [...audience.value?.receipts.entries() ?? []]
  .filter(([id, receipt]) => receipt.state === 'started' && props.state.members.includes(id)).length)
const newcomers = computed(() => audience.value ? props.state.members
  .filter((id) => id !== props.state.member && !audience.value?.members.includes(id)).length : 0)
// The bar moves with every byte; the label shows whole percent.
const fraction = computed(() => {
  if (!transfer.value || props.event.kind !== 'file') return 0
  return transfer.value.phase === 'finishing' || transfer.value.phase === 'checksum' ? 100 :
    100 * transfer.value.received / (props.event.value.size || 1)
})
const percent = computed(() => Math.floor(fraction.value))
const phaseLabel = computed(() => {
  switch (downloadPhase.value) {
    case 'saving': return 'Finishing download…'
    case 'waiting-checksum': return 'Waiting for checksum…'
    case 'waiting-connection': return 'Reconnecting…'
    case 'waiting-sender': return transfer.value?.stalled === 'sender' ? 'Waiting for the sender to reconnect…' : 'Waiting for sender'
    default: return 'Downloading…'
  }
})
/** Fit the full image within 300 by 320 pixels, with a minimum tap area. */
const frame = computed(() => {
  const image = props.event.kind === 'file' ? props.event.value.image : undefined
  if (!image) return undefined
  const scale = Math.min(1, 300 / image.width, 320 / image.height)
  const width = Math.max(48, Math.round(image.width * scale))
  const height = Math.max(48, Math.round(image.height * scale))
  return { width: width + 'px', aspectRatio: width + ' / ' + height }
})
const estimate = computed(() => {
  if (!transfer.value || props.event.kind !== 'file') return ''
  const { received, speed, phase } = transfer.value
  if (!speed || phase !== 'receiving') return ''
  return timeLeft((props.event.value.size - received) / speed)
})
</script>

<template>
  <article ref="article" class="message" :class="{ own: event.own, 'group-start': showSender, pending: event.kind === 'text' && event.pending,
    failed: event.kind === 'text' && event.failed }">
    <div v-if="showSender" class="byline">
      <MemberAvatar v-if="!event.own" :member="event.from" :name="state.names.get(event.from)" />
      <bdi>{{ event.own ? 'You' : displayName(state.names, event.from) }}</bdi>
    </div>
    <div class="bubble" :class="{ attachment: event.kind === 'file', 'image-bubble': frame }">
      <template v-if="event.kind === 'text'">
        <span ref="body" class="message-text" :class="{ clamped: long && !expanded }">{{ event.value.text }}</span>
        <button v-if="long" class="text-btn show-more" type="button" :aria-expanded="expanded"
          @click="toggle">{{ expanded ? 'Show less' : 'Show more' }}</button>
      </template>
      <template v-else>
        <button v-if="event.value.image" class="image-open" type="button" :style="frame"
          :aria-label="'Open image ' + event.value.name" @click="$emit('open', event)">
          <img :src="event.view || event.value.image.preview" alt="" decoding="async" />
        </button>
        <div class="file-heading">
          <span v-if="!event.value.image" class="file-icon"><UiIcon name="file" /></span>
          <div><strong class="file-name">{{ event.value.name }}</strong>
            <small>{{ fileSize(event.value.size) }}<template v-if="!event.own && event.available && !event.kept">
              · Sender must stay online</template></small></div>
        </div>
        <p v-if="event.own && event.available && audience" class="restore-note">
          <template v-if="audience.members.length">
            Shared with {{ audience.members.length }} · {{ confirmed }} of {{ audience.members.length }} confirmed
            <template v-if="downloading"> · {{ downloading }} downloading</template>
          </template>
          <template v-else>Shared with nobody</template>
        </p>
        <div v-if="transfer" class="download-progress" aria-live="off">
          <div class="download-summary">
            <span role="status" :class="{ 'sr-only': estimate }">{{ phaseLabel }}</span>
            <span v-if="estimate">{{ estimate }}</span>
            <span aria-hidden="true">{{ percent }}%</span>
          </div>
          <progress :aria-label="'Downloading ' + event.value.name" :value="fraction" max="100"></progress>
          <small class="download-stats">
            <span>{{ fileSize(transfer.received) }} received</span>
            <span v-if="estimate"><UiIcon name="download" /> {{ fileSize(transfer.speed) }}/s</span>
          </small>
          <button class="text-btn cancel-download" type="button" @click="$emit('cancel')">Cancel download</button>
        </div>
        <template v-else-if="offerPhase === 'awaiting-selection'">
          <small class="restore-note">Shared before this page reloaded</small>
          <div class="file-actions">
            <button class="file-action" :disabled="state.ended" @click="$emit('continue', event)">
              <UiIcon name="attach" /> {{ event.restore === 'handle' ? 'Continue sharing' : 'Choose the file again' }}</button>
            <button class="text-btn" type="button" @click="$emit('stop', event)">Stop sharing</button>
          </div>
        </template>
        <template v-else>
          <small v-if="event.resumeFrom" class="restore-note">{{ fileSize(event.resumeFrom) }} kept from before the page reloaded</small>
          <small v-if="!event.own && event.kept && (!event.available || !state.members.includes(event.from))"
            class="restore-note">This page still has a verified copy.</small>
          <small v-else-if="!event.available" class="restore-note">This file offer ended.</small>
          <small v-else-if="!event.own && offerPhase === 'away'" class="restore-note">The sender is away and may return.</small>
          <small v-else-if="downloadPhase === 'canceled'" class="restore-note">Download canceled.</small>
          <small v-else-if="downloadPhase === 'failed'" class="restore-note">Download failed. You can try again.</small>
          <small v-else-if="downloadPhase === 'choosing'" class="restore-note">Choose where to save the file.</small>
          <small v-if="event.own && event.available && newcomers" class="restore-note">
            {{ newcomers }} {{ newcomers === 1 ? 'person here cannot' : 'people here cannot' }} receive this offer.
          </small>
          <div v-if="!event.own || (readable(event.value) && !event.resumeFrom)" class="file-options">
            <button v-if="readable(event.value) && !event.resumeFrom" class="file-action" type="button"
              :disabled="!event.kept && (state.ended || !event.available ||
                (!event.own && (!!state.download || !state.members.includes(event.from))))"
              :aria-label="'Open ' + event.value.name" @click="$emit('open', event)">
              <UiIcon name="file" /> Open</button>
            <button v-if="!event.own" class="file-action"
              :disabled="!!state.download || !!state.downloadPicking ||
                (!event.kept && (state.ended || !event.available || !state.members.includes(event.from)))"
              @click="$emit('download', event)">
              <UiIcon name="download" />
              {{ event.resumeFrom ? 'Resume download' : event.kept ? 'Save' : 'Download' }}
            </button>
          </div>
          <div v-if="event.own && event.available" class="file-actions">
            <button v-if="audience && (newcomers || audience.operation)" class="file-action" type="button"
              :disabled="state.ended || state.rejoining || audience.sharing"
              @click="$emit('shareAgain', event)">{{ audience.operation && !audience.sharing ? 'Retry share' : 'Share again' }}</button>
            <button class="text-btn" type="button" :disabled="state.ended || state.rejoining" @click="$emit('stop', event)">
              Stop sharing
            </button>
          </div>
        </template>
        <button v-if="state.temporaryId === event.id" class="file-action" @click="$emit('remove', event.id)">Remove temporary copy</button>
        <!-- One footer row: what is known about the file's integrity on the left, the time on the right. -->
        <div class="file-footer">
          <small v-if="event.verified" class="verified" role="status"><UiIcon name="check" /> SHA-256 verified</small>
          <button v-if="event.value.sha256" class="checksum-toggle" type="button" :aria-expanded="checksumShown"
            :aria-controls="checksumId" @click="checksumShown = !checksumShown">
            {{ event.verified ? 'Checksum' : 'SHA-256 checksum' }}<UiIcon name="chevron" /></button>
          <small v-else class="checksum-pending">Checksum follows</small>
          <time :datetime="new Date(event.received).toISOString()">{{ clock.format(event.received) }}</time>
        </div>
        <code v-if="event.value.sha256" v-show="checksumShown" :id="checksumId" class="code checksum">{{ event.value.sha256 }}</code>
      </template>
      <span v-if="event.kind === 'text' && event.pending" class="sr-only">Sending</span>
      <span v-if="event.kind === 'text' && event.failed" class="send-failed">
        <small>Not sent</small>
        <button v-if="event.retryable !== false" class="text-btn retry" type="button" :disabled="state.ended || state.rejoining"
          @click="$emit('retry', event.id)">Retry</button>
        <button class="text-btn" type="button" @click="$emit('discard', event.id)">Discard</button>
      </span>
      <time v-if="event.kind === 'text'" :datetime="new Date(event.received).toISOString()">{{ clock.format(event.received) }}</time>
    </div>
  </article>
</template>
