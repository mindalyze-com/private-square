<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import SecretToggle from './SecretToggle.vue'
import UiIcon from './UiIcon.vue'
import { relayRoomId } from './crypto.ts'
import { inviteLink, type InviteAccess } from './invite.ts'
import { messageOf } from './retry.ts'

// The QR code library loads only when a code is drawn.
const QrCode = defineAsyncComponent(() => import('./QrCode.vue'))

type Way = 'link' | 'qr'
type CopyTarget = 'link' | 'secret'
const props = defineProps<{
  roomId?: string
  inviteAccess?: InviteAccess
  revokePasses?: () => Promise<string>
  shareSecret?: string
}>()
const way = ref<Way>('link')
// Room links start reusable. QR codes keep their own single-use pass setting.
const defaults = () => ({ pass: true, secret: true })
const holds = reactive({ link: defaults(), qr: defaults() })
const reusable = ref(true), enteredKey = ref(''), checkedKey = ref(false)
const busy = ref(false), copied = ref<CopyTarget | ''>(''), revoked = ref(false), error = ref('')
const pass = ref(''), showLink = ref(false), showSecret = ref(false)
const canShare = typeof navigator.share === 'function'
let active = true
let passTimer: ReturnType<typeof setTimeout> | undefined

const MASK = '••••••••'
const QR_SECONDS = 60

const secret = computed(() => props.shareSecret ?? '')
const canInvite = computed(() => !!props.inviteAccess)
const canReuse = computed(() => canInvite.value && !props.inviteAccess?.roomOnly && !!props.roomId && way.value === 'link')
const withKey = computed(() => canReuse.value && reusable.value)
const siteKey = computed(() => props.inviteAccess?.siteKey || enteredKey.value.trim())
const withPass = computed(() => canInvite.value && !withKey.value && (!props.roomId || holds[way.value].pass))
const withSecret = computed(() => !!props.roomId && !!secret.value && holds[way.value].secret)

/** One part of the link after the #, encoded as in the copied link, or masked. */
const part = (name: string, value: string, shown: boolean) =>
  shown ? new URLSearchParams({ [name]: value }).toString() : name + '=' + MASK
const linkBase = computed(() => inviteLink({}) + (props.roomId || canInvite.value ? '#' : ''))
const linkParts = computed(() => ({
  room: props.roomId ? part('room', props.roomId, true) : '',
  access: withKey.value ? part('site-key', siteKey.value, showLink.value)
    : withPass.value ? part('invite', pass.value, showLink.value && !!pass.value) : '',
  secret: withSecret.value ? part('secret', secret.value, showLink.value) : '',
}))
const hasHidden = computed(() => !!(linkParts.value.access || linkParts.value.secret))

/** What the guest does with what the chosen way holds. */
const outcome = computed(() => {
  const verb = way.value === 'qr' ? 'scan' : 'open'
  const signIn = canInvite.value && !withPass.value && !withKey.value ? ', sign in to the site' : ''
  if (!props.roomId) return canInvite.value
    ? 'One guest can sign in within 15 minutes. Each copy creates a new pass.'
    : 'Anyone with this link can open the room access screen.'
  if (withSecret.value) return `They ${verb} it${signIn} and select Join room.`
  return `They ${verb} it${signIn} and type the room secret.`
})

function clearFeedback() {
  revoked.value = false
  copied.value = ''
  error.value = ''
}

function setHolds(name: 'pass' | 'secret' | 'reusable', value: boolean) {
  if (busy.value) return
  if (name === 'reusable') {
    reusable.value = value
    enteredKey.value = ''
    checkedKey.value = false
  } else holds[way.value][name] = value
  showSecret.value = false
  clearPass()
  clearFeedback()
  if (qrShown.value) hideQr()
}

function moveTab(event: KeyboardEvent) {
  if (busy.value) return
  if (event.key === 'Home') way.value = 'link'
  else if (event.key === 'End') way.value = 'qr'
  else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') way.value = way.value === 'link' ? 'qr' : 'link'
  else return
  event.preventDefault()
  document.getElementById('invite-tab-' + way.value)?.focus()
}

async function prepareAccess() {
  const access = props.inviteAccess
  if (!access) return
  if (withKey.value && !access.siteKey && !checkedKey.value) {
    if (!siteKey.value) throw Error('Enter the site key to make a reusable link.')
    await access.checkKey(siteKey.value)
    checkedKey.value = true
  }
  // Keep a pass for a manual retry, never for a second send.
  if (withPass.value && !pass.value) {
    const issued = await access.issuePass(access.roomOnly && props.roomId ? await relayRoomId(props.roomId) : undefined)
    if (active) {
      pass.value = issued
      passTimer = setTimeout(clearPass, 15 * 60 * 1000)
    }
  }
}

async function toggleLink(shown: boolean) {
  if (busy.value) return
  clearFeedback()
  busy.value = true
  try {
    if (shown) await prepareAccess()
    if (active && !document.hidden) showLink.value = shown
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

async function fullLink() {
  await prepareAccess()
  return inviteLink({
    room: props.roomId,
    pass: withPass.value ? pass.value : undefined,
    siteKey: withKey.value ? siteKey.value : undefined,
    secret: withSecret.value ? secret.value : undefined,
  })
}

function clearPass() {
  clearTimeout(passTimer)
  pass.value = ''
  showLink.value = false
}

async function revoke() {
  if (busy.value || !props.revokePasses) return
  clearFeedback()
  busy.value = true
  try {
    await props.revokePasses()
    clearPass()
    revoked.value = true
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

async function copy(which: CopyTarget) {
  if (busy.value) return
  clearFeedback()
  busy.value = true
  try {
    const value = which === 'link' ? await fullLink() : secret.value
    if (!active) return
    try {
      await navigator.clipboard.writeText(value)
      copied.value = which
      if (which === 'link') clearPass()
    } catch {
      const shown = which === 'link' ? !hasHidden.value || showLink.value : showSecret.value
      error.value = shown
        ? `Clipboard unavailable. Select the ${which} to copy it manually.`
        : `Clipboard unavailable. Show the ${which} to copy it manually.`
    }
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

/** Opens the system share sheet with the same link that Copy gives. */
async function share() {
  clearFeedback()
  busy.value = true
  try {
    const url = await fullLink()
    if (!active) return
    try {
      await navigator.share({ url })
      clearPass()
    } catch (e) {
      // A system error can quote the private URL.
      if (e instanceof DOMException && e.name === 'AbortError') return
      error.value = 'Could not share the link. Try again or use Copy.'
    }
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

// The QR code stays covered until asked for, and covers itself again after a minute, when this
// page is hidden, or when the panel closes. The real link is drawn only while it shows.
const qrShown = ref(false), qrLeft = ref(QR_SECONDS), qrLink = ref(''), qrLarge = ref(false)
const large = ref<HTMLDialogElement | null>(null)
const revealButton = ref<HTMLButtonElement | null>(null)
const hideButton = ref<HTMLButtonElement | null>(null)
let qrTimer: ReturnType<typeof setInterval> | undefined

function hideQr() {
  const restoreFocus = qrLarge.value || !!hideButton.value?.parentElement?.contains(document.activeElement)
  clearInterval(qrTimer)
  qrShown.value = false
  clearPass()
  qrLink.value = ''
  closeLarge()
  if (restoreFocus) nextTick(() => revealButton.value?.focus())
}

async function showQr() {
  clearFeedback()
  busy.value = true
  try {
    const link = await fullLink()
    if (!active || document.hidden || way.value !== 'qr') return
    qrLink.value = link
    qrShown.value = true
    nextTick(() => hideButton.value?.focus({ preventScroll: true }))
    qrLeft.value = QR_SECONDS
    clearInterval(qrTimer)
    qrTimer = setInterval(() => {
      if (--qrLeft.value <= 0) hideQr()
    }, 1000)
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

function openLarge() {
  qrLarge.value = true
  // The large code is a dialog of its own, so Escape closes it before the panel.
  queueMicrotask(() => large.value?.showModal())
}
function closeLarge() {
  large.value?.close()
  qrLarge.value = false
}

const qrClock = computed(() => Math.floor(qrLeft.value / 60) + ':' + String(qrLeft.value % 60).padStart(2, '0'))
/** A sample code, blurred behind the cover, so the cover looks like what it hides. */
const sampleLink = 'https://private-square.invalid/#room=11111111111111111111111111111111'

function onVisibility() {
  if (document.hidden) {
    showSecret.value = false
    hideQr()
  }
}
document.addEventListener('visibilitychange', onVisibility)
watch(way, () => {
  showSecret.value = false
  hideQr()
  clearFeedback()
})
onBeforeUnmount(() => {
  active = false
  hideQr()
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <div v-if="roomId" class="invite-tabs" role="tablist" aria-label="Send the invite as" @keydown="moveTab">
    <button id="invite-tab-link" role="tab" type="button" :disabled="busy" :aria-selected="way === 'link'"
      aria-controls="invite-panel" :tabindex="way === 'link' ? 0 : -1" @click="way = 'link'"><UiIcon name="link" />Link</button>
    <button id="invite-tab-qr" role="tab" type="button" :disabled="busy" :aria-selected="way === 'qr'"
      aria-controls="invite-panel" :tabindex="way === 'qr' ? 0 : -1" @click="way = 'qr'"><UiIcon name="qr" />QR code</button>
  </div>

  <div id="invite-panel" :role="roomId ? 'tabpanel' : undefined"
    :aria-labelledby="roomId ? 'invite-tab-' + way : undefined">
    <section class="sheet-section invite-send">
      <h3 v-if="!roomId"><UiIcon name="link" /> Site invite link</h3>
      <template v-if="way === 'link'">
        <div class="link-field">
          <code id="invite-link" class="code copy-value"><span class="link-base">{{ linkBase }}</span
            ><wbr /><span v-if="linkParts.room" class="link-part">{{ linkParts.room }}</span
            ><template v-if="linkParts.access"><wbr />{{ linkParts.room ? '&' : '' }}<span class="link-part" :class="{ secret: withKey }">{{ linkParts.access }}</span></template
            ><template v-if="linkParts.secret"><wbr />&amp;<span class="link-part secret">{{ linkParts.secret }}</span></template></code>
          <SecretToggle v-if="hasHidden" :shown="showLink" label="Show keys in link" controls="invite-link"
            @update:shown="toggleLink" />
        </div>
        <div v-if="canReuse" class="hold-row">
          <label for="reuse-link"><strong>Reusable link</strong>
            <small id="reuse-hint">{{ withKey ? 'No time limit. Includes your site key.' : 'Include the site key for full site access.' }}</small></label>
          <input id="reuse-link" class="switch" type="checkbox" role="switch" aria-label="Reusable link"
            :aria-describedby="withKey ? 'reuse-warning' : 'reuse-hint'"
            :checked="reusable" :disabled="busy"
            @change="setHolds('reusable', ($event.target as HTMLInputElement).checked)" />
        </div>
        <template v-if="withKey">
          <p id="reuse-warning" class="risk" role="note"><strong>Anyone with this link gets your site key.</strong>
            They can sign in, issue invites and use remote downloads if enabled. Change the site key to stop future sign-ins.</p>
          <template v-if="!inviteAccess?.siteKey">
            <label for="invite-site-key">Re-enter the site key</label>
            <input id="invite-site-key" v-model="enteredKey" type="password" :disabled="busy"
              autocomplete="off" autocapitalize="none" spellcheck="false"
              @input="checkedKey = false; clearPass(); clearFeedback()" />
          </template>
          <p v-if="error" class="error" role="alert">{{ error }}</p>
        </template>
        <div class="copy-row">
          <button class="primary" type="button" :disabled="busy" @click="copy('link')">
            <UiIcon :name="copied === 'link' ? 'check' : 'copy'" />
            {{ withKey ? 'Copy reusable link' : roomId ? 'Copy room link' : 'Copy site invite link' }}
          </button>
          <button v-if="canShare" class="secondary" type="button" :disabled="busy" @click="share">
            <UiIcon name="share" />Share
          </button>
        </div>
        <p v-if="copied === 'link'" class="hint" role="status">Invite link copied.</p>
      </template>

      <div v-else class="qr-area">
        <div class="qr-box">
          <QrCode v-if="qrShown" :value="qrLink" role="img" aria-label="QR code of the invite" />
          <template v-else>
            <QrCode :value="sampleLink" class="qr-cover" aria-hidden="true" />
            <button ref="revealButton" class="qr-reveal" type="button" :disabled="busy" @click="showQr">
              <span class="primary">Show code</span>
              <small>Visible for 60 seconds</small>
            </button>
          </template>
        </div>
        <div v-if="qrShown" class="qr-timer">
          <span>Hides in {{ qrClock }}</span>
          <progress :value="qrLeft" :max="QR_SECONDS" aria-label="Time until the code hides"></progress>
          <button ref="hideButton" class="text-btn" type="button" @click="hideQr">Hide now</button>
          <button class="qr-enlarge" type="button" aria-label="Show larger" title="Show larger"
            aria-haspopup="dialog" @click="openLarge"><UiIcon name="expand" /></button>
        </div>
      </div>
      <p class="outcome">{{ outcome }}</p>
    </section>

    <section v-if="roomId || canInvite" class="sheet-section invite-holds">
      <template v-if="inviteAccess?.roomOnly">
        <p class="hint">One guest can use this pass within 15 minutes to join this room only. Make a new pass for each guest.</p>
        <button type="button" class="secondary" :disabled="busy" @click="revoke">Revoke my unused passes in all rooms</button>
        <p v-if="revoked" class="hint" role="status">Unused passes from this sign-in revoked.</p>
      </template>
      <div v-else-if="canInvite && roomId && !withKey" class="hold-row">
        <label for="hold-pass"><strong>Site pass</strong>
          <small>{{ withPass ? 'One sign-in within 15 minutes.' : 'They need site access.' }}</small></label>
        <input id="hold-pass" class="switch" type="checkbox" role="switch" aria-label="Include site pass"
          :checked="holds[way].pass" :disabled="busy"
          @change="setHolds('pass', ($event.target as HTMLInputElement).checked)" />
      </div>
      <template v-if="canInvite && !roomId">
        <p class="hint">Guests can use rooms for up to 12 hours. Revoking unused passes leaves signed-in guests in place.</p>
        <button type="button" class="secondary" :disabled="busy" @click="revoke">Revoke my unused site passes</button>
        <p v-if="revoked" class="hint" role="status">Unused passes from this sign-in revoked.</p>
      </template>
      <template v-if="roomId">
        <div class="hold-row">
          <label :for="secret ? 'hold-secret' : undefined"><strong>Room secret</strong>
            <small>{{ !secret ? 'You joined with saved access and cannot share the secret.'
              : withSecret ? 'Included. This secret does not expire.'
              : 'Send the secret separately.' }}</small></label>
          <input v-if="secret" id="hold-secret" class="switch" type="checkbox" role="switch" aria-label="Include room secret"
            :checked="holds[way].secret" :disabled="busy"
            @change="setHolds('secret', ($event.target as HTMLInputElement).checked)" />
        </div>
        <div v-if="secret && !withSecret" class="key-field">
          <code id="room-secret" class="code" :aria-hidden="!showSecret">{{ showSecret ? secret : '•••• •••• •••• ••••' }}</code>
          <SecretToggle v-model:shown="showSecret" label="Show secret" controls="room-secret" />
          <button class="icon-btn" type="button" aria-label="Copy secret" title="Copy secret" :disabled="busy"
            @click="copy('secret')"><UiIcon :name="copied === 'secret' ? 'check' : 'copy'" /></button>
        </div>
        <p v-if="withSecret && !withKey" class="risk" :class="{ calm: way === 'qr' }" role="note">
          <template v-if="way === 'qr'"><strong>Show this code in person.</strong> Anyone who sees it can enter. Avoid screen sharing.</template>
          <template v-else><strong>Anyone who gets this link can enter the room.</strong> Share privately or send the secret separately.</template>
        </p>
      </template>
      <p v-if="copied === 'secret'" class="hint" role="status">Secret copied.</p>
    </section>
  </div>
  <p v-if="error && !withKey" class="error" role="alert">{{ error }}</p>

  <dialog v-if="qrLarge" ref="large" class="qr-large" aria-label="Large QR code" @close="qrLarge = false"
    @click.self="closeLarge">
    <QrCode :value="qrLink" role="img" aria-label="QR code of the invite" />
    <div class="qr-large-foot">
      <span>Hides in {{ qrClock }}</span>
      <button class="secondary" type="button" autofocus @click="closeLarge">Done</button>
    </div>
  </dialog>
</template>
