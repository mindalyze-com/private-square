<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import AppBrand from './AppBrand.vue'
import AppFooter from './AppFooter.vue'
import ThemePicker from './ThemePicker.vue'
import CheckWarning from './CheckWarning.vue'
import ChatMessage from './ChatMessage.vue'
import ConnectionSelect, { connectionLabels } from './ConnectionSelect.vue'
import ImageViewer from './ImageViewer.vue'
import RemoteFetchSheet from './RemoteFetchSheet.vue'
import RoomPanel from './RoomPanel.vue'
import SavedRooms from './SavedRooms.vue'
import PrivacyInfo from './PrivacyInfo.vue'
import SheetPanel from './SheetPanel.vue'
import TextViewer from './TextViewer.vue'
import SecretToggle from './SecretToggle.vue'
import SecretWarning from './SecretWarning.vue'
import WarningDialog from './WarningDialog.vue'
import UiIcon from './UiIcon.vue'
import { forgetPreparedKey, prepareRoomKey, randomId, roomName, validRoomId, warmKeyDerivation } from './crypto.ts'
import { fileSize } from './download-progress.ts'
import { cleanDisplayName, saveDisplayName, savedDisplayName } from './display-name.ts'
import { pickSaveFile } from './files.ts'
import { imageType, pastedFile, pastedText } from './media.ts'
import { COMMAND_NAME, commandHint, parseRemoteFetch, suggestedName } from './remote-fetch.ts'
import type { RemoteFetchRequest } from './remote-fetch.ts'
import { SEALED_LIMIT, TEXT_LIMIT, enterRoom, saveMode, savedMode, sealedTextSize, textProblem, textSize } from './room.ts'
import { forgetRoom, markRoomUsed, roomAccessStatus, rememberedRoom, type AccessStatus } from './remembered-rooms.ts'
import { readInviteLink } from './invite.ts'
import type { InviteAccess, RoomInvite } from './invite.ts'
import { wordSecret } from './secret-words.ts'
import { codeOf, messageOf, retryAfterOf, statusOf } from './retry.ts'
import { secretStrength } from './secret-strength.ts'
import { currentTheme, showRoomTheme } from './themes/theme.ts'
import type { Strength } from './secret-strength.ts'
import type { OpenStep, RoomSession } from './room.ts'
import type { ConnectionMode, FileMessage, RoomPolicy, RoomView } from './types.ts'

// The camera code loads only when someone scans a QR code.
const QrScanner = defineAsyncComponent(() => import('./QrScanner.vue'))

type IdSource = 'generated' | 'typed' | 'invite' | 'recent'
type Lobby = 'start' | 'join'
/** A file in the composer, shared when the person sends. */
interface Staged {
  id: string
  file: File
  /** Lets a reloaded page keep sharing the file. */
  handle?: FileSystemFileHandle
  /** An object URL for an image's thumbnail. */
  thumbnail?: string
}
const MAX_STAGED = 20

declare global {
  interface DataTransferItem {
    getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>
  }
}
const props = defineProps<{
  policy?: RoomPolicy
  initialInvite?: RoomInvite | null
  inviteAccess?: InviteAccess
  invitedGuest?: boolean
  remoteFetch?: boolean
  initialName?: string
}>()
const emit = defineEmits<{ 'invite-read': []; 'name-used': [] }>()

const generatedId = ref(props.initialInvite || props.invitedGuest ? '' : randomId())
const roomId = ref(generatedId.value),
  idSource = ref<IdSource>('generated'),
  /** The person left the room ID field, so a malformed ID is pointed out. */
  idTouched = ref(false),
  mode = ref<ConnectionMode>(savedMode()),
  secret = ref(props.initialInvite || props.invitedGuest ? '' : wordSecret())
const session = shallowRef<RoomSession | null>(null)
const state = computed(() => session.value?.state ?? null)
const roomPolicy = computed(() => state.value?.policy ?? props.policy)
const filesAllowed = computed(() => roomPolicy.value?.fileSharing !== false)
const quotaReached = computed(() => state.value?.messagesRemaining === 0)
const quantity = (count: number, noun: string) => count + ' ' + noun + (count === 1 ? '' : 's')
const roomLabel = computed(() => roomPolicy.value?.demoMode ? 'This demo room' : 'This room')
const expiredMessage = computed(() => {
  const minutes = roomPolicy.value?.roomLifetimeMinutes
  return roomLabel.value + ' has ended' + (minutes ? ' after ' + quantity(minutes, 'minute') : '') + '.'
})
const quotaMessage = computed(() => {
  const count = roomPolicy.value?.maxRoomMessages ?? 0
  const used = roomLabel.value + ' has used all ' + quantity(count, 'message') + '.'
  if (filesAllowed.value) return used + ' You can still share files.'
  const until = roomPolicy.value?.roomLifetimeMinutes ? ' until the room closes' : ''
  return used + ' You can read the conversation' + until + '.'
})
const policySummary = computed(() => {
  const policy = props.policy
  if (!policy) return ''
  return [
    policy.demoMode && 'Public demo',
    policy.showRoomCapacity && (policy.maxRoomMembers === 1 ? 'Up to 1 person' : 'Up to ' + policy.maxRoomMembers + ' people'),
    policy.roomLifetimeMinutes && quantity(policy.roomLifetimeMinutes, 'minute'),
    policy.maxRoomMessages && quantity(policy.maxRoomMessages, 'message'),
    !policy.fileSharing && 'Text only',
  ].filter(Boolean).join(' · ')
})
const roomAllowance = computed(() => {
  const room = state.value
  if (!room) return ''
  return [
    room.messagesRemaining !== undefined && quantity(room.messagesRemaining, 'message') + ' left',
    room.minutesRemaining !== undefined && room.minutesRemaining + ' min left',
  ].filter(Boolean).join(' · ')
})
watch(() => state.value?.expired, (expired) => {
  if (!expired) return
  panel.value = ''
  fetchRequest.value = null
  clearStaged()
  error.value = ''
})
watch(() => state.value?.theme, (theme) => { void showRoomTheme(theme) })
const name = ref(props.initialName || savedDisplayName())
const rememberName = ref(!!savedDisplayName())
const siteTitle = document.title
watch(() => state.value?.title, (title, _, onCleanup) => {
  document.title = title || siteTitle
  onCleanup(() => { document.title = siteTitle })
})
const transferring = computed(() => !!(state.value?.download || state.value?.sendingChunks || state.value?.fetch))
const hasPendingActivity = computed(() => {
  const room = state.value
  if (!room || room.ended) return false
  if (transferring.value || room.downloadPicking || room.upload || room.hashing ||
    session.value?.outgoing.bundles.some(bundle => bundle.phase !== 'expired')) return true
  for (const id of room.outstandingOffers) {
    const audience = room.audiences.get(id)
    if (!audience || !audience.members.every(member => audience.receipts.get(member)?.state === 'confirmed')) return true
  }
  return false
})

let reloadConfirmed = false
function confirmClose(event: BeforeUnloadEvent) {
  // The app's Reload button has its own confirmation.
  if (reloadConfirmed) {
    reloadConfirmed = false
    return
  }
  event.preventDefault()
  event.returnValue = 'Leave room?'
}
watch(() => !!session.value, (inRoom, _, onCleanup) => {
  if (!inRoom) return
  window.addEventListener('beforeunload', confirmClose)
  onCleanup(() => window.removeEventListener('beforeunload', confirmClose))
})

let wakeLock: WakeLockSentinel | null = null
let wakePending = false
let wakeDisposed = false
async function updateWakeLock() {
  if (!transferring.value || document.visibilityState !== 'visible') {
    void wakeLock?.release().catch(() => {})
    wakeLock = null
    return
  }
  if (wakeLock || wakePending || !navigator.wakeLock) return
  wakePending = true
  try {
    const lock = await navigator.wakeLock.request('screen')
    if (wakeDisposed || !transferring.value || document.visibilityState !== 'visible') {
      await lock.release()
      return
    }
    wakeLock = lock
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null }, { once: true })
  } catch {
    // A transfer can continue when the device declines a wake lock.
  } finally {
    wakePending = false
  }
}
watch(transferring, updateWakeLock)
document.addEventListener('visibilitychange', updateWakeLock)
onBeforeUnmount(() => {
  wakeDisposed = true
  document.removeEventListener('visibilitychange', updateWakeLock)
  void wakeLock?.release().catch(() => {})
})
const lobby = ref<Lobby>(props.invitedGuest ? 'join' : 'start')
const supportsPopover = 'showPopover' in HTMLElement.prototype
const privacyOpen = ref(false)
const admissionProblem = ref<'' | 'taken' | 'missing'>('')
const upgrade = ref<'' | 'available' | 'required'>('')
/** The step of opening a room that runs now, shown on the submit button. */
const step = ref<OpenStep>('key')
const working = ref(false),
  error = ref(''),
  show = ref(false)
const submitLabel = computed(() => {
  if (!working.value) return lobby.value === 'start' ? 'Start room' : 'Join room'
  if (step.value === 'key') return 'Preparing encryption key…'
  return 'Entering room…'
})

const meta = (doc: Document, name: string) => doc.querySelector<HTMLMetaElement>('meta[name="ps-' + name + '"]')?.content
const builtCommit = meta(document, 'commit')
const builtProtocol = meta(document, 'protocol')
async function checkForUpdate() {
  if (upgrade.value === 'required') return
  try {
    const response = await fetch(location.pathname, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    if (!response.ok) return
    const latest = new DOMParser().parseFromString(await response.text(), 'text/html')
    const protocol = meta(latest, 'protocol'), commit = meta(latest, 'commit')
    if (protocol && protocol !== builtProtocol) upgrade.value = 'required'
    else if (commit && builtCommit && commit !== builtCommit) upgrade.value = 'available'
  } catch {
    // An offline tab can continue trying its current room.
  }
}
function reloadPage() {
  if (session.value) {
    if (!window.confirm('Reloading leaves the room and clears the conversation and draft in this tab. Reload now?')) return
    reloadConfirmed = true
  }
  location.reload()
}
const updateTimer = setInterval(() => { if (!document.hidden) void checkForUpdate() }, 5 * 60 * 1000)
onBeforeUnmount(() => clearInterval(updateTimer))
watch(() => state.value?.rejoining, (next, prior) => {
  if (next === false && prior) void checkForUpdate()
})
watch(() => state.value?.upgradeRequired, (required) => {
  if (required) upgrade.value = 'required'
})
/** A short room name typed by hand, which anyone could guess. */
const namedRoom = computed(() => !!roomName(roomId.value))
const validStartId = computed(() => namedRoom.value || (!!generatedId.value && roomId.value === generatedId.value))
/** The room field's error, shown once it looks complete or the field is left. */
const idProblem = computed(() => {
  const id = roomId.value
  if (!idTouched.value && id.length < 21) return ''
  if (lobby.value === 'start') {
    if (!id) return 'Enter a room name or select Generate.'
    return validStartId.value ? '' : 'Use up to 16 letters, digits, hyphens or underscores.'
  }
  return id && !validRoomId(id) ? 'Enter an invite link, a room ID or a room name.' : ''
})
/** The invite the form was filled from, and whether it holds everything needed to enter. */
const invite = shallowRef<RoomInvite | null>(null)
const fullInvite = computed(() => idSource.value === 'invite' && !!invite.value?.secret &&
  roomId.value === invite.value.room && secret.value === invite.value.secret)
/** A secret this form generated, which is made of words. */
const generated = ref(secret.value)
/** The camera can read a QR code only on a protected page in a browser that offers it. */
const canScan = window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function'
const scanning = ref(false)
const roomInput = ref<HTMLInputElement | null>(null)
const secretInput = ref<HTMLInputElement | null>(null)
const credentialsButton = ref<HTMLButtonElement | null>(null)
const secretWarning = ref<{ action: 'create' | 'reopen'; unrated: boolean } | null>(null)
watch([roomId, secret, lobby], () => { secretWarning.value = null })
/** The strength of the secret in the form, once the estimator has rated it. */
const strength = ref<Strength | null>(null)
const strengthText = computed(() => ({
  weak: 'Weak secret, easy to guess',
  fair: 'Fair secret, could be longer',
  good: 'Good secret',
  strong: 'Strong secret',
})[strength.value ?? 'weak'])
let rating: ReturnType<typeof setTimeout> | undefined
watch(secret, (value) => {
  clearTimeout(rating)
  strength.value = null
  if (!value) return
  if (value === generated.value) {
    strength.value = 'strong'
    return
  }
  rating = setTimeout(async () => {
    try {
      const rated = await secretStrength(value)
      if (secret.value === value) strength.value = rated
    } catch {
      // Creation checks again on submit. Joining needs no rating.
    }
  }, 150)
}, { immediate: true })
onBeforeUnmount(() => clearTimeout(rating))
const remember = ref(false),
  savedRoomLabel = ref(''),
  accessStatus = ref<AccessStatus>(),
  savedRoom = computed(() => accessStatus.value === 'saved'),
  savedInRoom = ref(false)
watch(remember, enabled => { if (!enabled) savedRoomLabel.value = '' })
const chat = ref(''),
  composer = ref<HTMLTextAreaElement | null>(null),
  pasteNotice = ref(''),
  stream = ref<HTMLElement | null>(null),
  timelineElement = ref<HTMLElement | null>(null),
  picker = ref<HTMLInputElement | null>(null)
const panel = ref<RoomView | ''>('')
const roomInviteButton = ref<HTMLButtonElement | null>(null)
const aloneHintDismissed = ref(false)
let panelTrigger: HTMLElement | null = null

function dismissAloneHint() {
  aloneHintDismissed.value = true
  roomInviteButton.value?.focus()
}

function openRoomPanel(view: RoomView, event: Event) {
  if (panel.value === view) {
    closeRoomPanel()
    return
  }
  panelTrigger = event.currentTarget as HTMLElement
  panel.value = view
}

function closeRoomPanel() {
  const trigger = panelTrigger
  panelTrigger = null
  panel.value = ''
  nextTick(() => {
    if (panel.value) return
    const target = trigger?.isConnected ? trigger : roomInviteButton.value
    target?.focus()
  })
}

const staged = ref<Staged[]>([])
const reselecting = shallowRef<FileMessage | null>(null)
/** The image open in the viewer, and whether files are dragged over the room. */
const viewing = shallowRef<FileMessage | null>(null),
  viewText = shallowRef<string | null>(null),
  dropping = ref(false)
let dragDepth = 0
const workspace = ref<HTMLElement | null>(null)
/** A remote download waiting for confirmation, and whether it is being started. */
const fetchRequest = shallowRef<RemoteFetchRequest | null>(null),
  fetchAccepted = ref(false),
  fetchNotice = ref('')

function storedSetting(key: string) {
  try { return localStorage.getItem('private-square/' + key) === '1' } catch { return false }
}
function storeSetting(key: string, enabled: boolean) {
  try {
    if (enabled) localStorage.setItem('private-square/' + key, '1')
    else localStorage.removeItem('private-square/' + key)
  } catch {
    // The setting then lasts for this tab.
  }
}

const unread = ref(0)
const notifySound = ref(storedSetting('sound'))
const notifyDesktop = ref(storedSetting('notifications'))
const notificationNotice = ref('')
let audio: AudioContext | undefined

async function prepareAudio() {
  if (!notifySound.value || !window.AudioContext) return
  audio ??= new AudioContext()
  await audio.resume().catch(() => {})
}

function setSound(enabled: boolean) {
  notifySound.value = enabled
  storeSetting('sound', enabled)
  if (enabled) void prepareAudio().catch(() => {})
}

async function setDesktop(enabled: boolean) {
  notificationNotice.value = ''
  let allowed = false
  if (enabled) {
    try { allowed = 'Notification' in window && await Notification.requestPermission() === 'granted' } catch {}
    if (!allowed) notificationNotice.value = 'Desktop notifications are unavailable in this browser.'
  }
  notifyDesktop.value = allowed
  storeSetting('notifications', allowed)
}

const atEnd = () => !stream.value || stream.value.scrollHeight - stream.value.scrollTop - stream.value.clientHeight < 64
function clearUnread() {
  if (!document.hidden && atEnd()) unread.value = 0
}
function showNew() {
  const log = stream.value
  if (!log) return
  log.scrollTop = log.scrollHeight
  clearUnread()
  log.focus()
}
function incoming(kind: 'text' | 'file', title: string) {
  if (!document.hidden && atEnd()) return
  unread.value = Math.min(unread.value + 1, 9999)
  if (notifySound.value && audio?.state === 'running') {
    const tone = audio.createOscillator(), volume = audio.createGain()
    tone.frequency.value = 520
    volume.gain.setValueAtTime(0.06, audio.currentTime)
    volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.14)
    tone.connect(volume).connect(audio.destination)
    tone.start()
    tone.stop(audio.currentTime + 0.15)
    tone.onended = () => { tone.disconnect(); volume.disconnect() }
  }
  if (document.hidden && notifyDesktop.value && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification('New ' + (kind === 'file' ? 'file' : 'message') + ' in ' + title, { tag: 'private-square-room' }) } catch {}
  }
}
document.addEventListener('visibilitychange', clearUnread)
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', clearUnread)
  void audio?.close().catch(() => {})
})

function setRememberName(enabled: boolean) {
  rememberName.value = enabled
  if (!enabled) saveDisplayName('')
  else if (state.value) saveDisplayName(state.value.names.get(state.value.member) ?? '')
}

async function setRoomName(value: string) {
  const normalized = cleanDisplayName(value)
  if (rememberName.value) saveDisplayName(normalized)
  await fileAction(s => s.setName(normalized))
}

// Some mobile keyboards resize only the visual viewport.
watch(workspace, (room, _, onCleanup) => {
  const viewport = window.visualViewport
  if (!room || !viewport) return
  let frame = 0
  const fitRoom = () => {
    frame = 0
    if (viewport.scale === 1 && viewport.height < document.documentElement.clientHeight - 1) {
      room.style.setProperty('--room-height', viewport.height + 'px')
      room.style.setProperty('--composer-safe-bottom', '0px')
      room.style.top = Math.max(0, viewport.offsetTop) + 'px'
    } else {
      room.style.removeProperty('--room-height')
      room.style.removeProperty('--composer-safe-bottom')
      room.style.removeProperty('top')
    }
  }
  const scheduleFit = () => {
    if (!frame) frame = requestAnimationFrame(fitRoom)
  }
  fitRoom()
  viewport.addEventListener('resize', scheduleFit)
  viewport.addEventListener('scroll', scheduleFit)
  onCleanup(() => {
    cancelAnimationFrame(frame)
    viewport.removeEventListener('resize', scheduleFit)
    viewport.removeEventListener('scroll', scheduleFit)
  })
})
let shareSecret = ''

let pendingInvite: RoomInvite | null = null
function applyInvite(next: RoomInvite) {
  lobby.value = 'join'
  invite.value = next
  roomId.value = next.room
  idSource.value = 'invite'
  idTouched.value = true
  secret.value = next.secret
  generated.value = ''
  remember.value = false
  show.value = false
  error.value = ''
  admissionProblem.value = ''
  // An invite without the secret waits for it to be typed.
  if (!next.secret) nextTick(() => secretInput.value?.focus())
}
watch(() => props.initialInvite, (next) => {
  if (!next) return
  if (session.value || working.value) {
    pendingInvite = next
    error.value = 'An invite was opened. Leave this room to use it.'
  } else applyInvite(next)
  emit('invite-read')
}, { immediate: true })

function selectLobby(next: Lobby, keepInputs = false) {
  if (working.value || (lobby.value === next && keepInputs)) return
  lobby.value = next
  admissionProblem.value = ''
  error.value = ''
  if (keepInputs) return
  invite.value = null
  roomId.value = generatedId.value = next === 'start' ? randomId() : ''
  idSource.value = 'generated'
  idTouched.value = false
  secret.value = generated.value = next === 'start' ? wordSecret() : ''
  show.value = false
  remember.value = false
}

function activateLobbyPopover(event: MouseEvent) {
  const button = event.currentTarget as HTMLButtonElement
  const dialog = document.getElementById(button.getAttribute('popovertarget') ?? '')
  if (!(dialog instanceof HTMLDialogElement)) return
  // Keep focus inside the editor on phones. Desktop popovers stay anchored to their buttons.
  if (supportsPopover && !dialog.open && (dialog.matches(':popover-open') || matchMedia('(width > 680px)').matches)) return
  event.preventDefault()
  if (button.getAttribute('popovertargetaction') === 'hide') dialog.close()
  else dialog.showModal()
}

function enterLink() {
  scanning.value = false
  nextTick(() => roomInput.value?.focus())
}

/** Uses what a QR code or a pasted text holds: an invite link to this site, or a room ID. */
function useInviteText(text: string) {
  const read = readInviteLink(text)
  if (read && 'invite' in read) {
    applyInvite(read.invite)
    return true
  }
  if (read) {
    error.value = `This invite is for another site, ${read.otherSite}. Open it there.`
    return true
  }
  return false
}

function scanned(text: string) {
  scanning.value = false
  error.value = ''
  if (useInviteText(text)) return
  const id = text.trim()
  if (validRoomId(id)) {
    lobby.value = 'join'
    invite.value = null
    roomId.value = id
    idSource.value = 'typed'
    idTouched.value = true
    secret.value = ''
    admissionProblem.value = ''
  } else error.value = 'This QR code is not a private-square invite.'
}

// Keep only a hint in the lobby. Joining always reads the credential again.
const accessRevision = ref(0)
let accessChanges: BroadcastChannel | undefined
try {
  accessChanges = new BroadcastChannel('private-square-room-access')
  accessChanges.onmessage = () => { accessRevision.value++ }
} catch {
  // Some browsers restrict cross-tab messaging. Submit still checks storage.
}
onBeforeUnmount(() => accessChanges?.close())
function accessChanged() {
  accessRevision.value++
  accessChanges?.postMessage(null)
}
watch([roomId, idSource, lobby, secret, session, accessRevision], async ([id, source, form, value, active], _, onCleanup) => {
  accessStatus.value = undefined
  if (active && !savedInRoom.value) return
  if (!active && (value || form !== 'join' || source === 'generated' || !validRoomId(id))) return
  let current = true
  onCleanup(() => { current = false })
  try {
    const status = await roomAccessStatus(id)
    if (!current) return
    if (active) savedInRoom.value = status === 'saved'
    else accessStatus.value = status
  } catch {
    // A browser without persistent storage can still join with a typed secret.
  }
}, { flush: 'sync', immediate: true })

// Load the key derivation code while the form is open, and derive the key once an ID and a
// secret are filled in, so joining usually waits only for the relay.
// A page that goes away leaves its room but does not need the worker.
let unloading = false
watch(state, (inRoom) => { if (!inRoom && !unloading) warmKeyDerivation() }, { immediate: true })
let preparing: ReturnType<typeof setTimeout> | undefined
watch([roomId, secret, savedRoom, session], () => {
  clearTimeout(preparing)
  if (session.value || working.value) return
  forgetPreparedKey()
  if (savedRoom.value || !secret.value || !validRoomId(roomId.value)) return
  preparing = setTimeout(() => {
    if (session.value || working.value) return
    prepareRoomKey(roomId.value, secret.value)
    warmKeyDerivation()
  }, 250)
})
onBeforeUnmount(() => {
  clearTimeout(preparing)
  forgetPreparedKey()
})

const lobbyError = ref<HTMLElement | null>(null)
async function joinSavedRoom(id: string) {
  selectLobby('join')
  roomId.value = id
  idSource.value = 'recent'
  await openRoom('join')
  await nextTick()
  lobbyError.value?.focus()
}

const roomToForget = shallowRef<{ id: string; description: string } | null>(null)
watch([roomId, session], () => { roomToForget.value = null })

function askToForget(id = state.value?.id || roomId.value, description = id) {
  roomToForget.value = { id, description }
}

async function forgetSavedRoom(id: string) {
  roomToForget.value = null
  try {
    await forgetRoom(id)
    if (state.value?.id === id) savedInRoom.value = false
    accessChanged()
  } catch {
    error.value = 'Could not remove saved room access.'
  }
}

// A page that goes away keeps its offers and partial downloads briefly, so a reload can continue.
function onPageHide() {
  if (!session.value) return
  unloading = true
  leave(true)
}
// A page restored from the back-forward cache shows the form again.
function onPageShow() {
  unloading = false
  accessRevision.value++
  if (!session.value) warmKeyDerivation()
}
window.addEventListener('pagehide', onPageHide)
window.addEventListener('pageshow', onPageShow)
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', onPageHide)
  window.removeEventListener('pageshow', onPageShow)
  if (state.value?.theme) void showRoomTheme()
  session.value?.leave()
})

function typedId() {
  error.value = ''
  admissionProblem.value = ''
  if (lobby.value === 'join' && useInviteText(roomId.value)) return
  invite.value = null
  idSource.value = roomId.value ? 'typed' : 'generated'
}

function generateRoomId() {
  error.value = ''
  admissionProblem.value = ''
  roomId.value = generatedId.value = randomId()
  idSource.value = 'generated'
  idTouched.value = false
}

function generateSecret(words: 7 | 12) {
  error.value = ''
  secret.value = generated.value = wordSecret(words)
}

watch(secret, () => { admissionProblem.value = '' })

function checkId() {
  if (fullInvite.value) idSource.value = 'typed'
  admissionProblem.value = ''
  error.value = ''
  nextTick(() => roomInput.value?.focus())
}

function editSecret() {
  secretWarning.value = null
  nextTick(() => {
    credentialsButton.value?.click()
    secretInput.value?.select()
  })
}

function acceptSecret() {
  const warning = secretWarning.value
  if (!warning) return
  secretWarning.value = null
  void openRoom(warning.action, true)
}

async function openRoom(
  action: 'create' | 'join' | 'reopen' = lobby.value === 'start' ? 'create' : 'join',
  secretConfirmed = false,
) {
  if (working.value || secretWarning.value) return
  void prepareAudio().catch(() => {})
  clearTimeout(preparing)
  working.value = true
  try {
    const starting = action === 'create'
    const id = roomId.value
    if (!(starting ? validStartId.value : validRoomId(id))) {
      idTouched.value = true
      throw Error(starting ? 'Enter or generate a room ID or name.' : 'Enter an invite link, a room ID or a room name.')
    }
    const value = secret.value
    const saved = !starting && !value ? await rememberedRoom(id).catch(() => null) : null
    if (!saved) accessStatus.value = undefined
    if (!saved && !value) throw Error(starting ? 'Enter or generate a room secret.' : 'Enter a room secret.')
    if (action !== 'reopen') error.value = ''
    if (action !== 'join' && !saved && value !== generated.value && !secretConfirmed) {
      const rating = await secretStrength(value).catch(() => null)
      if (rating !== 'good' && rating !== 'strong') {
        secretWarning.value = { action, unrated: !rating }
        return
      }
    }
    error.value = ''
    admissionProblem.value = ''
    // Saved room access needs no key derivation.
    step.value = saved ? 'relay' : 'key'
    const result = await enterRoom({
      id, secret: value, rememberedRoot: saved?.root, action, mode: mode.value,
      theme: currentTheme.value,
      displayName: name.value, onIncoming: incoming,
      onStep: (next) => { step.value = next },
    })
    shareSecret = value
    roomId.value = id
    secret.value = ''
    show.value = false
    savedInRoom.value = !!saved
    aloneHintDismissed.value = false
    session.value = result
    if (rememberName.value) saveDisplayName(name.value)
    emit('name-used')
    invite.value = null
    generated.value = ''
    // A room just started here has nobody to talk to yet, so the invite opens at once.
    if (starting && result.state.created) panel.value = 'invite'
    if (saved) {
      // Updating the list is optional. A storage error must not interrupt the room.
      void markRoomUsed(id).then(accessChanged).catch(() => {})
    } else if (remember.value) {
      try {
        await result.saveAccess(savedRoomLabel.value)
        if (session.value === result) {
          savedInRoom.value = true
          accessChanged()
        }
      } catch {
        if (session.value === result) error.value = 'Could not save room access on this device.'
      }
    }
  } catch (e) {
    error.value = messageOf(e)
    switch (codeOf(e)) {
      case 'site_full':
        error.value = props.policy?.demoMode ? 'The public demo is full.' : error.value
        break
      case 'creator_active_limit':
        if (props.policy) error.value = 'You already have ' + quantity(props.policy.maxCreatedRooms, 'active room') + '.'
        break
      case 'creator_hourly_limit': {
        const seconds = retryAfterOf(e)
        if (seconds > 0) {
          const wait = seconds < 60 ? quantity(seconds, 'second') : quantity(Math.ceil(seconds / 60), 'minute')
          error.value = 'You can create another room in ' + wait + '.'
        }
        break
      }
      case 'room_expired':
        if (props.policy?.roomLifetimeMinutes) error.value = expiredMessage.value
        if (action === 'join') admissionProblem.value = 'missing'
        break
      case 'secret_mismatch':
        if (fullInvite.value && !savedRoom.value) {
          idSource.value = 'typed'
          show.value = false
          nextTick(() => secretInput.value?.select())
        }
        break
    }
    if (statusOf(e) === 426) upgrade.value = 'required'
    if (action === 'create' && statusOf(e) === 409) admissionProblem.value = 'taken'
    if (action === 'join' && (statusOf(e) === 404 || error.value === 'Room ID or secret is incorrect.'))
      admissionProblem.value = 'missing'
  } finally {
    working.value = false
    if (!session.value && pendingInvite) {
      applyInvite(pendingInvite)
      pendingInvite = null
    }
  }
}

function leave(unload = false) {
  const active = session.value
  if (!active) return
  active.leave({ unload })
  lobby.value = 'join'
  roomId.value = active.state.id
  idSource.value = 'recent'
  session.value = null
  shareSecret = ''
  remember.value = false
  savedInRoom.value = false
  chat.value = ''
  name.value = savedDisplayName()
  rememberName.value = !!name.value
  unread.value = 0
  pasteNotice.value = ''
  clearStaged()
  reselecting.value = null
  viewing.value = null
  panel.value = ''
  panelTrigger = null
  fetchRequest.value = null
  fetchNotice.value = ''
  error.value = ''
  admissionProblem.value = ''
  show.value = false
  if (pendingInvite) {
    applyInvite(pendingInvite)
    pendingInvite = null
  }
}

function startNewRoom() {
  leave()
  selectLobby('start')
  void openRoom('create')
}

// A long draft shows its size from three quarters of the limit; one over the limit cannot be sent.
const textLimit = computed(() => state.value?.textLimit ?? TEXT_LIMIT)
const sealedLimit = computed(() => roomPolicy.value?.maxMessageBytes ?? SEALED_LIMIT)
const draftProblem = computed(() => chat.value.trim() ? textProblem(chat.value, textLimit.value, sealedLimit.value) : '')
const draftTooLong = computed(() => !!draftProblem.value)
const draftNote = computed(() => {
  const textBytes = textSize(chat.value)
  const encrypted = sealedLimit.value !== SEALED_LIMIT && textBytes <= textLimit.value
  const size = encrypted ? sealedTextSize(chat.value) : textBytes
  const limit = encrypted ? sealedLimit.value : textLimit.value
  if (size < limit * 0.75) return draftProblem.value
  const label = encrypted ? size + ' of ' + limit + ' bytes encrypted'
    : (size / 1024).toFixed(1) + ' KB of ' + limit / 1024 + ' KB'
  return draftTooLong.value ? label + '. Shorten the message to send it.' : label
})
const showComposer = computed(() => !state.value?.expired &&
  (!quotaReached.value || filesAllowed.value || state.value?.remoteFetch))
const sendDisabled = computed(() => {
  if (state.value?.ended || state.value?.rejoining) return true
  const text = chat.value.trim()
  if (quotaReached.value) {
    if (state.value?.remoteFetch && text) return !parseRemoteFetch(text)
    return !staged.value.length
  }
  return (!text && !staged.value.length) || draftTooLong.value
})

/** The `/remote-fetch` suggestion or usage line, where this site offers the command. */
const hint = computed(() => state.value?.remoteFetch && !staged.value.length ? commandHint(chat.value) : '')

/** Completes the suggested command and leaves the caret after it, ready for the address. */
async function completeCommand() {
  chat.value = COMMAND_NAME + ' '
  await nextTick()
  const field = composer.value
  field?.focus()
  field?.setSelectionRange(chat.value.length, chat.value.length)
}

function completeOnTab(event: KeyboardEvent) {
  if (hint.value !== 'suggest') return
  event.preventDefault()
  void completeCommand()
}

// The composer clears at once. A message the relay did not accept stays in the conversation,
// marked as not sent, so a newer draft in the composer is never replaced.
async function send() {
  const s = session.value
  if (!s || sendDisabled.value) return
  const text = quotaReached.value && !s.state.remoteFetch ? '' : chat.value
  // `/remote-fetch` never goes to the room, not even with a mistyped address.
  const command = text.trim() ? parseRemoteFetch(text) : null
  if (command) {
    error.value = ''
    fetchNotice.value = ''
    if ('error' in command) error.value = command.error
    else if (!s.state.remoteFetch) error.value = 'Remote fetch is not available on this site.'
    else if (s.state.fetch) error.value = 'A remote download is already running.'
    else {
      fetchAccepted.value = false
      fetchRequest.value = command
    }
    return
  }
  // A message that cannot go out stays in the composer, with its attachments.
  const problem = text ? draftProblem.value : ''
  if (problem) {
    error.value = problem
    return
  }
  const files = staged.value
  if (files.length) {
    try {
      s.outgoing.submit(files.map(({ file, handle }) => ({ file, handle })), text)
    } catch (e) {
      error.value = messageOf(e)
      return
    }
  }
  chat.value = ''
  pasteNotice.value = ''
  staged.value = []
  error.value = ''
  discard(files)
  if (files.length) return
  try {
    await s.sendText(text)
  } catch (e) {
    if (session.value === s && !(e instanceof Error && e.name === 'AbortError')) error.value = messageOf(e)
  }
}

function discard(items: Staged[]) {
  for (const item of items) if (item.thumbnail) URL.revokeObjectURL(item.thumbnail)
}

/** Adds files to the composer; they are shared when the person sends. */
function stage(files: File[], handles: (FileSystemFileHandle | undefined)[] = []) {
  if (!filesAllowed.value) {
    if (files.length) pasteNotice.value = roomLabel.value + ' is text only.'
    return
  }
  const room = MAX_STAGED - staged.value.length
  if (files.length > room) error.value = 'Attach up to ' + MAX_STAGED + ' files at a time.'
  for (const [index, file] of files.slice(0, Math.max(0, room)).entries()) {
    staged.value.push({
      id: randomId(8), file, handle: handles[index],
      thumbnail: imageType(file) ? URL.createObjectURL(file) : undefined,
    })
  }
}

watch(() => staged.value.length, (count) => {
  if (!count) pasteNotice.value = ''
})

function unstage(item: Staged) {
  discard([item])
  staged.value = staged.value.filter((other) => other.id !== item.id)
}

function clearStaged() {
  discard(staged.value)
  staged.value = []
}

/**
 * A pasted screenshot or copied files go to the composer. Text pasted from an office app may
 * come with a picture of itself, named like a screenshot; that paste stays text. Text that
 * would make the message too long goes to the composer as a text file instead.
 */
function onPaste(event: ClipboardEvent) {
  const data = event.clipboardData
  if (!data || (event.target instanceof Element && event.target.closest('dialog'))) return
  if (!session.value) {
    if (!working.value && event.target !== secretInput.value && useInviteText(data.getData('text/plain'))) event.preventDefault()
    return
  }
  if (viewing.value || fetchRequest.value) return
  const files = [...data.files], text = data.getData('text/plain')
  const generic = files.every((file) => imageType(file) && /^image\.\w+$/i.test(file.name))
  if (!files.length || (generic && text.trim())) {
    const field = composer.value
    if (event.target !== field || !field || !text.trim()) return
    const draft = chat.value.slice(0, field.selectionStart) + text + chat.value.slice(field.selectionEnd)
    if (!filesAllowed.value || !textProblem(draft, textLimit.value, sealedLimit.value)) return
    event.preventDefault()
    stage([pastedText(text)])
    pasteNotice.value = sealedLimit.value === SEALED_LIMIT
      ? 'The pasted text is longer than ' + textLimit.value / 1024 + ' KB, so it will be shared as a file.'
      : 'The pasted text exceeds the message limit, so it will be shared as a file.'
    return
  }
  event.preventDefault()
  stage(files.map((file, index) => pastedFile(file, index)))
}
window.addEventListener('paste', onPaste)
onBeforeUnmount(() => window.removeEventListener('paste', onPaste))

const carriesFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')
function onDragEnter(event: DragEvent) {
  if (!carriesFiles(event)) return
  event.preventDefault()
  dragDepth++
  if (!filesAllowed.value && !state.value?.ended) pasteNotice.value = roomLabel.value + ' is text only.'
  dropping.value = filesAllowed.value && !state.value?.ended
}
function onDragOver(event: DragEvent) {
  if (!carriesFiles(event)) return
  event.preventDefault()
  event.dataTransfer!.dropEffect = state.value?.ended || !filesAllowed.value ? 'none' : 'copy'
}
function onDragLeave(event: DragEvent) {
  if (!carriesFiles(event)) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dropping.value = false
}
async function onDrop(event: DragEvent) {
  if (!carriesFiles(event)) return
  event.preventDefault()
  dragDepth = 0
  dropping.value = false
  if (state.value?.ended) return
  const files = [...event.dataTransfer!.files]
  if (!filesAllowed.value) {
    stage(files)
    return
  }
  // Lasting handles must be asked for while the drop event runs.
  const pending = [...event.dataTransfer!.items].filter((item) => item.kind === 'file')
    .map((item) => item.getAsFileSystemHandle?.().catch(() => null))
  const handles = await Promise.all(pending)
  const usable = handles.length === files.length
    ? handles.map((h) => h?.kind === 'file' ? h as FileSystemFileHandle : undefined) : []
  // A dropped folder has no type and cannot be read as a file.
  const keep = files.map((file, index) => ({ file, handle: usable[index] }))
    .filter(({ file, handle }) => handle || file.type || file.size)
  stage(keep.map(({ file }) => file), keep.map(({ handle }) => handle))
}

/**
 * Starts the confirmed remote download once. Where the browser has a save dialog, it opens
 * first, from the same click; canceling it starts nothing. The draft stays until then.
 */
async function acceptFetch() {
  const s = session.value, request = fetchRequest.value
  if (!s || !request || fetchAccepted.value) return
  fetchAccepted.value = true
  let picked: FileSystemFileHandle | undefined
  try {
    picked = await pickSaveFile(suggestedName(request.url))
  } catch {
    // The person canceled the save dialog: nothing starts.
    fetchRequest.value = null
    return
  }
  fetchRequest.value = null
  if (session.value !== s) return
  if (chat.value.trim() && parseRemoteFetch(chat.value)) chat.value = ''
  error.value = ''
  fetchNotice.value = ''
  try {
    const done = await s.remoteFetch(request, picked)
    if (session.value === s) fetchNotice.value = done.name + ' downloaded through the server. SHA-256 verified.'
  } catch (e) {
    if (session.value === s && !(e instanceof Error && e.name === 'AbortError')) error.value = messageOf(e)
  }
}

const fetchPercent = computed(() => {
  const job = state.value?.fetch
  return job?.size ? Math.min(100, Math.floor(100 * job.received / job.size)) : 0
})
const fetchLabel = computed(() => {
  const job = state.value?.fetch
  if (!job) return ''
  if (job.phase === 'connecting') return 'Contacting ' + job.host + '…'
  if (job.phase === 'finishing') return 'Checking ' + job.name + '…'
  return 'Downloading ' + job.name + ' through the server'
})

async function retryText(id: string) {
  const s = session.value
  if (!s) return
  error.value = ''
  try {
    await s.retryText(id)
  } catch (e) {
    if (session.value === s && !(e instanceof Error && e.name === 'AbortError')) error.value = messageOf(e)
  }
}

function attach(event: Event) {
  if (!(event.target instanceof HTMLInputElement)) return
  const files = [...event.target.files ?? []], original = reselecting.value
  reselecting.value = null
  if (original && files[0]) void fileAction(s => s.continueSharing(original, files[0]))
  else if (!original) stage(files)
  event.target.value = ''
}

function recoverFile(event: FileMessage) {
  if (event.restore === 'handle') void fileAction(s => s.continueSharing(event))
  else {
    reselecting.value = event
    picker.value?.click()
  }
}

// Where the browser offers file handles, a reloaded page can keep sharing the same files.
async function chooseFile() {
  reselecting.value = null
  if (!window.showOpenFilePicker) return picker.value?.click()
  let handles: FileSystemFileHandle[]
  try {
    handles = await window.showOpenFilePicker({ multiple: true })
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') return
    return picker.value?.click()
  }
  try {
    stage(await Promise.all(handles.map((handle) => handle.getFile())), handles)
  } catch (e) {
    error.value = messageOf(e)
  }
}

/**
 * Opens an image or a text file in the viewer. An image's original and another person's text
 * are fetched if they are not here yet.
 */
async function openFile(event: FileMessage) {
  viewing.value = event
  error.value = ''
  if (event.value.image) {
    if (!event.view) await fileAction((s) => s.openFile(event))
    return
  }
  viewText.value = null
  await fileAction(async (s) => {
    let text = await s.textOf(event)
    if (text === null) {
      await s.openFile(event)
      text = await s.textOf(event)
    }
    if (viewing.value === event) viewText.value = text
  })
}

function changeMode(next: ConnectionMode) {
  mode.value = next
  saveMode(next)
  session.value?.setMode(next)
}

async function fileAction(run: (s: RoomSession) => Promise<unknown>) {
  const s = session.value
  if (!s) return
  error.value = ''
  try {
    await run(s)
  } catch (e) {
    if (session.value === s && !(e instanceof Error && e.name === 'AbortError')) error.value = messageOf(e)
  }
}

async function download(event: FileMessage) {
  const s = session.value
  if (!s) return
  error.value = ''
  try {
    await s.download(event)
  } catch (e) {
    if (session.value === s && !(e instanceof Error && e.name === 'AbortError')) error.value = messageOf(e)
  }
}


const calendar = new Intl.DateTimeFormat([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
const timeline = computed(() => {
  const room = state.value
  if (!room) return []
  return [
    ...room.events.map((event, index) => ({ id: event.id, event, index, received: event.received })),
    ...room.notices.map(notice => ({ id: notice.id, note: notice.text, received: notice.received })),
  ].sort((a, b) => a.received - b.received)
})
function startsDay(index: number) {
  const events = state.value?.events
  return !events || index === 0 || new Date(events[index].received).toDateString() !== new Date(events[index - 1].received).toDateString()
}
function dayLabel(received: number) {
  return new Date(received).toDateString() === new Date().toDateString() ? 'Today' : calendar.format(received)
}
function sendOnEnter(event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  if (hint.value === 'suggest') void completeCommand()
  else send()
}
// Remember the reader's position before the keyboard, a side panel or a new font reflows chat.
let followLatest = false
watch([stream, timelineElement], ([log, messages], _, onCleanup) => {
  if (!log) return
  const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 2
  followLatest = atBottom()
  let messageHeight = messages?.offsetHeight
  let viewportHeight = log.clientHeight
  const trackEnd = () => {
    // A browser can adjust scrollTop during reflow, before the resize callback.
    if (messageHeight === messages?.offsetHeight && viewportHeight === log.clientHeight) followLatest = atBottom()
  }
  log.addEventListener('scroll', trackEnd)
  const observer = new ResizeObserver(() => {
    if (followLatest) log.scrollTop = log.scrollHeight
    messageHeight = messages?.offsetHeight
    viewportHeight = log.clientHeight
    followLatest = atBottom()
  })
  observer.observe(log)
  if (messages) observer.observe(messages)
  onCleanup(() => {
    observer.disconnect()
    log.removeEventListener('scroll', trackEnd)
  })
})
watch(
  () => [state.value?.events.at(-1)?.id, state.value?.notices.at(-1)?.id, session.value?.outgoing.bundles.at(-1)?.id],
  async () => {
    const log = stream.value
    if (!log) return
    const atBottom = log.scrollHeight - log.clientHeight - log.scrollTop < 64
    if (atBottom || state.value?.events.at(-1)?.own) {
      await nextTick()
      log.scrollTop = log.scrollHeight
      clearUnread()
    }
  }
)
</script>

<template>
  <header v-if="!state" class="top">
    <div class="top-inner">
      <AppBrand />
      <div class="top-tools">
        <ThemePicker />
        <slot />
      </div>
    </div>
  </header>

  <main v-if="!state" class="lobby">
    <section class="intro">
      <AppBrand symbol-only class="entry-emblem" aria-hidden="true" />
      <h1>Room access</h1>
      <p>End-to-end encrypted<span class="intro-activity">{{ filesAllowed ? ' chat and file sharing.' : ' chat.' }}</span></p>
      <p v-if="policySummary" class="policy-summary">{{ policySummary }}</p>
      <SavedRooms v-if="!invitedGuest && idSource !== 'invite'" :revision="accessRevision" :busy="working"
        @join="joinSavedRoom" @forget="askToForget" @renamed="accessChanged" />
    </section>
    <section class="entry" aria-label="Room access form">
      <CheckWarning />
      <p v-if="invitedGuest" class="hint">Your guest pass works only in the room you were invited to.</p>
      <div v-else class="lobby-choices" role="group" aria-label="Room action">
        <button type="button" class="secondary" :aria-pressed="lobby === 'start'" :disabled="working"
          @click="lobby !== 'start' && selectLobby('start')"><UiIcon name="plus" />Start a room</button>
        <button type="button" class="secondary" :aria-pressed="lobby === 'join'" :disabled="working"
          @click="lobby !== 'join' && selectLobby('join')"><UiIcon name="join" />Join a room</button>
      </div>
      <form @submit.prevent="openRoom()">
        <fieldset :disabled="working">
          <div v-if="lobby === 'start'" class="lobby-start">
            <p v-if="namedRoom" class="hint">
              Room name <strong>{{ roomId }}</strong>. Invite people with a link or QR code.
            </p>
            <p v-else class="hint">
              {{ secret === generated ? 'We generate a room ID and secret.' : 'Use a random room ID with your own secret.' }}
              Invite people with a link or QR code.
            </p>
            <button ref="credentialsButton" class="text-btn lobby-custom" type="button"
              aria-haspopup="dialog" aria-controls="room-credentials" popovertarget="room-credentials"
              @click="activateLobbyPopover">
              <UiIcon name="key" />Choose a room name or secret <UiIcon name="chevron" />
            </button>
          </div>
          <component :is="lobby === 'start' ? 'dialog' : 'div'" id="room-credentials"
            :class="lobby === 'start' ? 'lobby-popover' : 'lobby-fields'"
            :aria-labelledby="lobby === 'start' ? 'room-credentials-title' : undefined"
            :popover="lobby === 'start' && supportsPopover ? 'auto' : undefined"
            @close="show = false" @toggle.self="show = false">
          <header v-if="lobby === 'start'" class="lobby-popover-head">
            <h2 id="room-credentials-title">Room name and secret</h2>
            <button class="text-btn" type="button" popovertarget="room-credentials" popovertargetaction="hide"
              @click="activateLobbyPopover">Done</button>
          </header>
          <div v-if="fullInvite && invite" class="invite-card" role="status">
            <strong>This invite has everything you need</strong>
            <p><UiIcon name="check" />Room <code>{{ invite.room }}</code></p>
            <p v-if="invite.siteAccess"><UiIcon name="check" />Signed in to the site</p>
            <p><UiIcon name="check" />Room secret included</p>
          </div>
          <template v-else>
            <div v-if="idSource === 'invite' && !savedRoom" class="invite-note" role="status">
              <strong>From your invite</strong>
              Enter the room secret you received separately.
            </div>
            <div class="field-label">
              <label for="room">{{ lobby === 'start' ? 'Room ID or name' : 'Invite link, room ID or name' }}</label>
              <button v-if="lobby === 'start'" class="text-btn" type="button" aria-label="Generate room ID"
                aria-controls="room" @click="generateRoomId"><UiIcon name="refresh" />Generate</button>
              <button v-else-if="canScan" class="text-btn scan-btn" type="button" aria-haspopup="dialog"
                @click="scanning = true"><UiIcon name="scan" />Scan QR</button>
            </div>
            <input
              id="room"
              ref="roomInput"
              v-model.trim="roomId"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              aria-describedby="room-hint"
              :aria-invalid="!!idProblem || undefined"
              @input="typedId"
              @blur="idTouched = true"
            />
            <p v-if="idProblem" id="room-hint" class="hint problem">{{ idProblem }}</p>
            <p v-else-if="namedRoom && lobby === 'start'" id="room-hint" class="hint caution">
              <strong>Hand-picked room name.</strong> Someone else may pick it or guess it. Protect the room with a long secret.
            </p>
            <p v-else-if="lobby === 'start'" id="room-hint" class="hint">
              You can choose your own name. Names are easier to guess.
            </p>
          </template>
          <template v-if="accessStatus">
            <p v-if="savedRoom" class="hint" role="status">Room access is saved on this device.</p>
            <p v-else class="hint" role="status">Encryption has changed. Enter the room secret and save access again.</p>
            <button class="small" type="button" aria-haspopup="dialog" @click="askToForget()">Forget saved room access</button>
          </template>
          <template v-if="!savedRoom">
            <template v-if="!fullInvite">
              <div class="field-label">
                <label for="secret">Room secret</label>
                <button v-if="lobby === 'start'" class="text-btn" type="button" aria-label="Generate room secret"
                  aria-controls="secret" @click="generateSecret(7)"><UiIcon name="refresh" />7 words</button>
                <button v-if="lobby === 'start'" class="text-btn" type="button" aria-label="Generate 12 words"
                  aria-controls="secret" @click="generateSecret(12)">12 words</button>
              </div>
              <div class="secret-field">
                <input
                  id="secret"
                  ref="secretInput"
                  v-model.trim="secret"
                  :type="show ? 'text' : 'password'"
                  autocomplete="off"
                  autocapitalize="none"
                  spellcheck="false"
                  maxlength="1024"
                /><SecretToggle v-model:shown="show" label="Show secret" controls="secret" />
              </div>
              <!-- The row keeps its one line while empty, so the form does not move as ratings change. -->
              <p v-if="lobby === 'start'" class="strength" :class="{ unrated: !strength || !secret }" :data-level="strength"
                aria-live="polite">
                <span class="meter" aria-hidden="true"><i v-for="n in 4" :key="n"></i></span>
                <span v-if="strength && secret" class="strength-text">{{ strengthText }}</span>
              </p>
              <p v-if="lobby === 'start'" class="hint secret-note">Type any text or generate a secret with 7 or 12 words.</p>
            </template>
          </template>
          </component>
          <div v-if="!savedRoom" class="remember-room">
            <label class="remember">
              <input v-model="remember" type="checkbox" :aria-describedby="remember ? 'remember-risk' : undefined" />
              Remember this room on this device
            </label>
            <p v-if="remember" id="remember-risk" class="hint caution" role="status">
              Anyone with site access in this browser profile can see the room and join without its secret.
            </p>
            <template v-if="remember && !invitedGuest">
              <label for="saved-room-label">Saved room name (optional)</label>
              <input id="saved-room-label" v-model="savedRoomLabel" maxlength="32" autocomplete="off"
                aria-describedby="saved-room-label-hint" />
              <p id="saved-room-label-hint" class="hint">Only shown in Saved rooms in this browser profile.</p>
            </template>
          </div>
          <details class="lobby-name">
            <summary><UiIcon name="user" />Display name<bdi>{{ name.trim() || 'Guest' }}</bdi><UiIcon name="chevron" /></summary>
            <label for="guest-name">Your name (optional)</label>
            <input id="guest-name" v-model="name" autocomplete="nickname" maxlength="128" placeholder="Up to 32 characters" />
            <label class="remember">
              <input :checked="rememberName" type="checkbox" @change="setRememberName(($event.target as HTMLInputElement).checked)" />
              Remember my name on this device
            </label>
          </details>
          <button class="room-options" type="button" aria-label="Connection options" aria-describedby="mode-value"
            aria-haspopup="dialog" aria-controls="room-connection"
            popovertarget="room-connection" @click="activateLobbyPopover">
            <UiIcon name="signal" />Connection options
            <span id="mode-value" class="mode-value">{{ connectionLabels[mode] }}</span><UiIcon name="chevron" />
          </button>
          <dialog id="room-connection" class="lobby-popover" aria-labelledby="room-connection-title"
            :popover="supportsPopover ? 'auto' : undefined">
            <header class="lobby-popover-head">
              <h2 id="room-connection-title">Connection options</h2>
              <button class="text-btn" type="button" popovertarget="room-connection" popovertargetaction="hide"
                @click="activateLobbyPopover">Done</button>
            </header>
            <ConnectionSelect id="connection" label="Connection" :mode="mode" @change="changeMode" />
            <p class="hint">This choice only affects this browser.</p>
          </dialog>
          <p v-if="error" ref="lobbyError" role="alert" tabindex="-1" class="error">{{ error }}</p>
          <button v-if="upgrade" type="button" class="secondary" @click="reloadPage">Reload app</button>
          <div v-if="admissionProblem && !invitedGuest" class="admission-actions">
            <button v-if="admissionProblem === 'taken'" type="button" class="primary"
              @click="selectLobby('join', true)">Join it instead</button>
            <template v-else>
              <button type="button" class="secondary" @click="checkId">Check the ID</button>
              <button type="button" class="primary" @click="openRoom('reopen')">Open it again</button>
            </template>
          </div>
          <button class="submit" :class="admissionProblem ? 'secondary' : 'primary'" type="submit">
            <span aria-live="polite">{{ submitLabel }}</span
            ><UiIcon name="arrow" />
          </button>
          <button v-if="!invitedGuest && idSource === 'invite'" class="text-btn other-room" type="button" @click="selectLobby('join')">
            Use another room instead
          </button>
        </fieldset>
      </form>
      <button class="text-btn lobby-privacy" type="button" aria-haspopup="dialog" @click="privacyOpen = true">
        <UiIcon name="lock" />Privacy and encryption
      </button>
    </section>
    <SecretWarning v-if="secretWarning" :reopening="secretWarning.action === 'reopen'" :unrated="secretWarning.unrated"
      :named="namedRoom" @close="secretWarning = null" @edit="editSecret" @accept="acceptSecret" />
    <SheetPanel v-if="privacyOpen" title="Privacy and encryption" @close="privacyOpen = false">
      <PrivacyInfo :remote-fetch="remoteFetch" />
    </SheetPanel>
    <QrScanner v-if="scanning" @close="scanning = false" @manual="enterLink" @found="scanned" />
  </main>
  <AppFooter v-if="!state" />

  <main v-else ref="workspace" class="workspace" :class="{ 'with-room-panel': panel }" @dragenter="onDragEnter" @dragover="onDragOver"
    @dragleave="onDragLeave" @drop="onDrop">
    <header class="room-head">
      <AppBrand class="room-brand" />
      <div class="room-title">
        <h1 :title="state.title">{{ state.title }}</h1>
        <div class="presence">
          <button type="button" class="secondary room-shortcut room-count" aria-haspopup="dialog"
            :aria-expanded="panel === 'people' || panel === 'people-invite'" @click="openRoomPanel('people', $event)">
            <UiIcon name="people" />
            <span v-if="roomPolicy?.showRoomCapacity">{{ state.members.length }} of {{ roomPolicy.maxRoomMembers }}<span class="count-unit"> people</span></span>
            <span v-else>{{ state.members.length }}<span class="count-unit">{{ state.members.length === 1 ? ' person' : ' people' }}</span></span>
            <UiIcon name="chevron" class="shortcut-arrow" />
          </button>
          <button type="button" class="secondary room-shortcut connection-status" aria-haspopup="dialog"
            :aria-expanded="panel === 'connection'" @click="openRoomPanel('connection', $event)">
            <span class="status" :class="{ offline: state.connection !== 'Connected' }">{{ state.connection }}</span>
            <span v-if="state.channel" class="connection-channel">{{ state.channel }}</span>
            <UiIcon name="chevron" class="shortcut-arrow" />
          </button>
        </div>
        <p v-if="roomAllowance && !state.expired" class="room-allowance">{{ roomAllowance }}</p>
      </div>
      <span class="sr-only" role="status">Connection: {{ state.connection }}{{ state.channel ? ' · ' + state.channel : '' }}</span>
      <div class="room-tools">
        <ThemePicker />
        <button v-if="!invitedGuest" ref="roomInviteButton" type="button" class="secondary invite-btn" aria-label="Invite someone" title="Invite someone"
          :disabled="state.expired"
          aria-haspopup="dialog" :aria-expanded="panel === 'invite'" @click="openRoomPanel('invite', $event)">
          <UiIcon name="invite" /><span>Invite</span>
        </button>
        <button type="button" class="secondary room-settings-btn" aria-label="Room settings" title="Room settings" aria-haspopup="dialog"
          :aria-expanded="panel === 'settings'" @click="openRoomPanel('settings', $event)">
          <UiIcon name="settings" /><span>Room settings</span>
        </button>
      </div>
    </header>

    <div ref="stream" class="stream" role="log" aria-label="Conversation" aria-live="polite" tabindex="0" @scroll="clearUnread">
      <p v-if="state.reopened" class="room-note reopen-note" role="status">The room opened again with the same ID and secret.</p>
      <div v-if="!invitedGuest && !state.expired && !state.events.length && state.created && state.members.length === 1" class="empty">
        <div class="empty-art" aria-hidden="true"><i></i><b></b></div>
        <h2>{{ state.reopened ? 'Room opened again' : 'New room created' }}</h2>
        <p>Invite someone with a link or QR code.</p>
        <button v-if="panel !== 'invite'" class="primary" type="button" aria-haspopup="dialog" @click="openRoomPanel('invite', $event)">
          <UiIcon name="invite" />Send an invite
        </button>
      </div>
      <div v-else-if="!state.expired && !state.events.length" class="empty">
        <div class="empty-art" aria-hidden="true"><i></i><b></b></div>
        <h2>{{ state.created ? 'No messages yet' : 'You joined the room' }}</h2>
        <p v-if="state.created">{{ filesAllowed ? 'Send a message or attach a file to begin.' : 'Send a message to begin.' }}</p>
        <p v-else>Messages sent before you arrived are not shown. {{ filesAllowed ? 'Send a message or attach a file.' : 'Send a message.' }}</p>
      </div>
      <div v-if="timeline.length" ref="timelineElement" class="timeline">
        <template v-for="row in timeline" :key="row.id">
          <template v-if="'event' in row">
            <div v-if="startsDay(row.index)" class="date-line">{{ dayLabel(row.received) }}</div>
            <ChatMessage :event="row.event" :state="state"
              :show-sender="startsDay(row.index) || state.events[row.index - 1].from !== row.event.from"
              @expand="followLatest = false"
              @download="download" @open="openFile" @remove="session?.removeTemporary($event)"
              @cancel="session?.cancelDownload()" @retry="retryText" @discard="session?.discardText($event)"
              @continue="recoverFile"
              @stop="fileAction(s => s.stopSharing($event))"
              @share-again="fileAction(s => s.shareAgain($event))" />
          </template>
          <p v-else class="presence-note">{{ row.note }}</p>
        </template>
      </div>
      <section v-for="bundle in session?.outgoing.bundles" :key="bundle.id" class="send-bundle"
        aria-label="Attachment send">
        <strong>{{ bundle.phase === 'sending' ? 'Sending attachments…' : 'Attachment send incomplete' }}</strong>
        <p v-if="bundle.accepted < bundle.names.length">{{ bundle.names.slice(bundle.accepted).join(', ') }}</p>
        <p v-if="bundle.caption" class="bundle-caption">{{ bundle.caption }}</p>
        <p v-if="bundle.error" class="error" role="alert">{{ bundle.error }}</p>
        <button v-if="bundle.phase === 'failed'" type="button" class="secondary" :disabled="state.rejoining || state.ended"
          @click="session?.outgoing.retry(bundle.id)">Retry</button>
        <button v-if="bundle.phase !== 'sending'" type="button" class="text-btn" @click="session?.outgoing.discard(bundle.id)">
          Discard
        </button>
      </section>
    </div>

    <footer class="composer">
      <div class="compose-inner">
        <div class="compose-updates">
          <CheckWarning />
          <button v-if="unread" class="secondary new-messages" type="button" @click="showNew">New messages ({{ unread }})</button>
          <div v-if="upgrade" class="notice connection-suggestion">
            <span role="status">{{ upgrade === 'required' ? 'Reload to reconnect.' : 'An app update is available.' }}</span>
            <button type="button" class="secondary" @click="reloadPage">Reload app</button>
          </div>
          <div v-if="state.suggestAutomatic && !state.ended" class="notice connection-suggestion">
            <span role="status">WebSocket has failed several times.</span>
            <button type="button" class="secondary" @click="changeMode('auto')">Use Automatic</button>
          </div>
          <p v-if="state.warning" class="notice" role="status">{{ state.warning }}</p>
          <div v-if="state.expired" class="notice connection-suggestion">
            <span role="status">{{ expiredMessage }}</span>
            <button v-if="!invitedGuest" type="button" class="secondary" @click="startNewRoom">Start a new room</button>
          </div>
          <p v-else-if="quotaReached" class="notice" role="status">{{ quotaMessage }}</p>
          <p v-if="error && !panel && !viewing" role="alert" class="error">{{ error }}</p>
          <div v-if="!aloneHintDismissed && (!state.created || state.events.length) && state.members.length === 1 && !state.rejoining && !state.ended"
            class="notice connection-suggestion alone-notice">
            <span>Nobody else is connected right now.</span>
            <button v-if="!invitedGuest" type="button" class="secondary" aria-haspopup="dialog" @click="openRoomPanel('invite', $event)">Invite</button>
            <button type="button" class="icon-btn" aria-label="Dismiss hint" title="Dismiss hint" @click="dismissAloneHint">
              <UiIcon name="close" />
            </button>
          </div>
          <p v-if="state.upload" class="notice" role="status">{{ state.upload }}</p>
          <p v-if="state.hashing" class="notice" role="status">{{ state.hashing }}</p>
          <p v-if="fetchNotice && !state.fetch" class="notice" role="status">{{ fetchNotice }}</p>
          <p v-if="pasteNotice" class="notice" role="status">{{ pasteNotice }}</p>
          <p v-if="hasPendingActivity" class="notice" role="status">
            Keep this tab open until transfers finish.
          </p>
          <div v-if="state.fetch" class="fetch-progress download-progress" role="group" aria-label="Remote download">
            <div class="download-summary">
              <span role="status">{{ fetchLabel }}</span>
              <span v-if="state.fetch.size" aria-hidden="true">{{ fetchPercent }}%</span>
            </div>
            <progress v-if="state.fetch.size" :aria-label="'Downloading ' + state.fetch.name"
              :value="fetchPercent" max="100"></progress>
            <progress v-else :aria-label="'Downloading ' + state.fetch.name"></progress>
            <small class="download-stats">
              <span>{{ fileSize(state.fetch.received) }}{{ state.fetch.size !== null
                ? ' of ' + fileSize(state.fetch.size) : ' received' }}</span>
              <span>Only you see this download</span>
            </small>
            <button v-if="state.fetch.phase !== 'finishing'" class="text-btn" type="button"
              @click="session?.cancelRemoteFetch()">Cancel download</button>
          </div>
          <ul v-if="staged.length" class="tray" aria-label="Attachments to send">
            <li v-for="item in staged" :key="item.id" class="tray-item">
              <img v-if="item.thumbnail" :src="item.thumbnail" alt="" />
              <span v-else class="file-icon"><UiIcon name="file" /></span>
              <span class="tray-name"><span>{{ item.file.name }}</span><small>{{ fileSize(item.file.size) }}</small></span>
              <button class="icon-btn tray-remove" type="button" :aria-label="'Remove ' + item.file.name"
                :title="'Remove ' + item.file.name" @click="unstage(item)"><UiIcon name="close" /></button>
            </li>
          </ul>
          <div v-if="hint === 'suggest'" id="command-hint" class="command-hint">
            <button type="button" class="command-option" @mousedown.prevent @click="completeCommand">
              <code>{{ COMMAND_NAME }} <span>https://…</span></code>
              <small>Download a file from a website through the server, for you only</small>
            </button>
            <small class="command-keys" aria-hidden="true">Tab or Enter</small>
          </div>
          <p v-else-if="hint === 'usage'" id="command-hint" class="command-hint command-usage">
            Paste one <code>https://</code> address and press Enter. You see exactly what will be
            requested and confirm before the server downloads it. Only you get the file.
          </p>
          <p v-if="showComposer && draftNote && !quotaReached" id="draft-size" class="draft-size" :class="{ over: draftTooLong }">{{ draftNote }}</p>
        </div>
        <div v-if="showComposer" class="compose-row">
          <input v-if="filesAllowed" ref="picker" type="file" aria-label="Choose file" :multiple="!reselecting" hidden
            @change="attach" @cancel="reselecting = null" />
          <button v-if="filesAllowed" class="icon-btn attach" aria-label="Attach file" title="Attach files, or paste or drop them here"
            :disabled="state.ended || state.rejoining" @click="chooseFile">
            <UiIcon name="plus" />
          </button>
          <textarea v-if="!quotaReached || state.remoteFetch" ref="composer" v-model="chat" aria-label="Message" rows="1"
            :placeholder="quotaReached ? '/ for commands' : staged.length ? 'Add a message…' : state.remoteFetch ? 'Message, or / for commands' : 'Write a message…'" :disabled="state.ended"
            :aria-describedby="[hint && 'command-hint', draftNote && !quotaReached && 'draft-size'].filter(Boolean).join(' ') || undefined" :aria-invalid="draftTooLong || undefined"
            @keydown.enter.exact="sendOnEnter" @keydown.tab.exact="completeOnTab"></textarea>
          <button class="send-btn" aria-label="Send" title="Send"
            :disabled="sendDisabled" @click="send">
            <UiIcon name="send" />
          </button>
        </div>
      </div>
    </footer>

    <div v-if="dropping" class="drop-zone" aria-hidden="true">
      <div><UiIcon name="plus" /><p>Drop files to share</p></div>
    </div>

    <ImageViewer v-if="viewing?.value.image" :event="viewing" :state="state" :error="error" @close="viewing = null"
      @save="download" @load="openFile" />
    <TextViewer v-else-if="viewing" :event="viewing" :state="state" :text="viewText" :error="error"
      @close="viewing = null; viewText = null" @save="download" @load="openFile" />

    <RemoteFetchSheet v-if="fetchRequest" :request="fetchRequest" :busy="fetchAccepted"
      @close="fetchRequest = null" @accept="acceptFetch" />

    <RoomPanel v-if="panel" :key="panel === 'people-invite' ? 'people' : panel" :view="panel" :state="state" :saved="savedInRoom"
      :share-secret="shareSecret" :invited-guest="invitedGuest" :invite-access="inviteAccess" :error="error"
      :remember-name="rememberName" :sound="notifySound" :notifications="notifyDesktop" :notification-notice="notificationNotice"
      @close="closeRoomPanel" @invite="panel = 'people-invite'" @back="panel = 'people'" @forget="askToForget" @leave="leave()"
      @mode="changeMode" @name="setRoomName" @remember-name="setRememberName"
      @sound="setSound" @notifications="setDesktop">
      <slot :in-room="true" />
    </RoomPanel>
  </main>

  <WarningDialog v-if="roomToForget" title="Forget room access?" @close="roomToForget = null">
    <p>This removes saved access to <strong><bdi>{{ roomToForget.description }}</bdi></strong> from this browser.</p>
    <p class="hint"><template v-if="state">You’ll stay connected. </template>You’ll need the room secret to join again.</p>
    <template #actions>
      <button class="secondary" type="button" autofocus @click="roomToForget = null">Cancel</button>
      <button class="primary forget-access" type="button" @click="forgetSavedRoom(roomToForget.id)">Forget access</button>
    </template>
  </WarningDialog>
</template>
