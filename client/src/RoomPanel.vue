<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import BuildInfo from './BuildInfo.vue'
import ConnectionSelect from './ConnectionSelect.vue'
import InviteLink from './InviteLink.vue'
import MemberAvatar from './MemberAvatar.vue'
import PrivacyInfo from './PrivacyInfo.vue'
import SecretToggle from './SecretToggle.vue'
import SheetPanel from './SheetPanel.vue'
import UiIcon from './UiIcon.vue'
import { noticeParagraphs, noticeTitle } from './disclaimer.ts'
import { cleanDisplayName, displayName } from './display-name.ts'
import { fileSize } from './download-progress.ts'
import type { InviteAccess } from './invite.ts'
import type { ConnectionMode, RoomState, RoomView } from './types.ts'

type CopyTarget = 'id' | 'secret'
const titles: Record<RoomView, string> = {
  settings: 'Room settings', people: 'People', connection: 'Connection',
  invite: 'Invite someone', 'people-invite': 'Invite someone',
}
const props = defineProps<{
  view: RoomView
  state: RoomState
  shareSecret: string
  inviteAccess?: InviteAccess
  invitedGuest?: boolean
  saved: boolean
  error: string
  rememberName: boolean
  sound: boolean
  notifications: boolean
  notificationNotice: string
}>()
const emit = defineEmits<{
  close: []; leave: []; forget: []; invite: []; back: []; mode: [mode: ConnectionMode]
  name: [value: string]; rememberName: [enabled: boolean]; sound: [enabled: boolean]; notifications: [enabled: boolean]
}>()
const nameDraft = ref(props.state.names.get(props.state.member) ?? '')
const nameEditor = ref<HTMLDetailsElement>()
const copied = ref<CopyTarget | ''>('')
const copyError = ref('')
const reveal = ref(false)
const inviteButton = ref<HTMLButtonElement | null>(null)
const connectionButton = ref<HTMLButtonElement | null>(null)
const inConnection = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | undefined

onBeforeUnmount(() => clearTimeout(copyTimer))

watch(() => props.view, async (view) => {
  if (view !== 'people') return
  await nextTick()
  inviteButton.value?.focus()
})

function hideSecret(event: Event) {
  if (!(event.currentTarget as HTMLDetailsElement).open) reveal.value = false
}

function changeNotifications(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const enabled = input.checked
  // Keep the current setting until the browser grants permission.
  input.checked = props.notifications
  emit('notifications', enabled)
}

function saveName() {
  nameDraft.value = cleanDisplayName(nameDraft.value)
  emit('name', nameDraft.value)
  if (nameEditor.value) {
    nameEditor.value.open = false
    nameEditor.value.querySelector('summary')?.focus()
  }
}

async function goBack() {
  if (!inConnection.value) return emit('back')
  inConnection.value = false
  await nextTick()
  connectionButton.value?.focus()
}

async function copy(which: CopyTarget, value: string) {
  copyError.value = ''
  try {
    await navigator.clipboard.writeText(value)
    copied.value = which
    clearTimeout(copyTimer)
    copyTimer = setTimeout(() => { copied.value = '' }, 1800)
  } catch {
    copyError.value = which === 'secret' && !reveal.value
      ? 'Clipboard unavailable. Show the secret to copy it manually.'
      : 'Clipboard unavailable. Select the text and copy it manually.'
  }
}
</script>

<template>
  <SheetPanel dock :title="inConnection ? titles.connection : titles[view]"
    :back="inConnection ? titles.settings : view === 'people-invite' ? titles.people : undefined"
    @close="emit('close')" @back="goBack">
    <div v-if="view === 'settings'" :hidden="inConnection">
      <details class="sheet-disclosure" @toggle="hideSecret">
        <summary><UiIcon name="lock" />Room access<UiIcon name="chevron" class="disclosure-arrow" /></summary>
        <div class="disclosure-body room-access">
          <section>
            <h3>Room ID</h3>
            <div class="id-row">
              <code class="code">{{ state.id }}</code>
              <button class="icon-btn" type="button" aria-label="Copy room ID" title="Copy room ID" @click="copy('id', state.id)">
                <UiIcon :name="copied === 'id' ? 'check' : 'copy'" />
              </button>
            </div>
          </section>
          <section>
            <h3>Room secret</h3>
            <template v-if="shareSecret">
              <div class="key-field">
                <code id="room-secret" class="code" :aria-hidden="!reveal">{{ reveal ? shareSecret : '•••• •••• •••• ••••' }}</code>
                <SecretToggle v-model:shown="reveal" label="Show secret" controls="room-secret" />
                <button class="icon-btn" type="button" aria-label="Copy secret" title="Copy secret" @click="copy('secret', shareSecret)">
                  <UiIcon :name="copied === 'secret' ? 'check' : 'copy'" />
                </button>
              </div>
            </template>
            <p v-else class="hint">You joined with saved access. Ask someone for the room secret.</p>
          </section>
          <button v-if="saved" class="text-btn" type="button" aria-haspopup="dialog" @click="emit('forget')">Forget saved room access</button>
        </div>
      </details>
      <details class="sheet-disclosure">
        <summary><UiIcon name="bell" />Notifications<UiIcon name="chevron" class="disclosure-arrow" /></summary>
        <div class="disclosure-body">
          <label class="remember">
            <input :checked="sound" type="checkbox" @change="emit('sound', ($event.target as HTMLInputElement).checked)" />
            Play a sound
          </label>
          <label class="remember">
            <input :checked="notifications" type="checkbox" @change="changeNotifications" />
            Desktop notifications
          </label>
          <p v-if="notificationNotice" class="hint" role="status">{{ notificationNotice }}</p>
        </div>
      </details>
      <details class="sheet-disclosure">
        <summary><UiIcon name="eye" />Privacy and encryption<UiIcon name="chevron" class="disclosure-arrow" /></summary>
        <div class="disclosure-body"><PrivacyInfo :remote-fetch="state.remoteFetch" /></div>
      </details>
      <details class="sheet-disclosure">
        <summary><UiIcon name="warning" />{{ noticeTitle }}<UiIcon name="chevron" class="disclosure-arrow" /></summary>
        <div class="disclosure-body disclaimer">
          <p v-for="paragraph in noticeParagraphs" :key="paragraph">{{ paragraph }}</p>
        </div>
      </details>
      <details class="sheet-disclosure">
        <summary><UiIcon name="info" />App info<UiIcon name="chevron" class="disclosure-arrow" /></summary>
        <div class="disclosure-body about">
          <BuildInfo />
          <dl class="app-info">
            <div>
              <dt>Maximum file size</dt>
              <dd v-if="state.policy?.fileSharing === false">File sharing disabled</dd>
              <dd v-else-if="state.maxFileSize !== undefined" :title="state.maxFileSize.toLocaleString() + ' bytes'">
                {{ fileSize(state.maxFileSize) }}
              </dd>
              <dd v-else>Unknown</dd>
            </div>
            <div>
              <dt>Active connection</dt>
              <dd>
                <button ref="connectionButton" class="text-btn" type="button" aria-haspopup="dialog"
                  :aria-label="`${state.channel ?? 'Unavailable'}, open connection settings`" @click="reveal = false; inConnection = true">
                  {{ state.channel ?? 'Unavailable' }}
                </button>
              </dd>
            </div>
          </dl>
        </div>
      </details>
      <div class="sheet-section room-actions">
        <slot />
        <button class="leave" type="button" @click="emit('leave')"><UiIcon name="leave" />Leave room</button>
      </div>
    </div>

    <div v-else-if="view === 'people' || view === 'people-invite'" :hidden="view !== 'people'" class="room-people">
      <ul class="people" aria-label="People in the room">
        <li v-for="id in state.members" :key="id">
          <MemberAvatar :member="id" :name="state.names.get(id)" />
          <bdi>{{ displayName(state.names, id) }}</bdi> <small v-if="id === state.member">You</small>
        </li>
      </ul>
      <details v-if="state.profiles" ref="nameEditor" class="sheet-disclosure">
        <summary><UiIcon name="user" />Edit your name<UiIcon name="chevron" class="disclosure-arrow" /></summary>
        <form class="disclosure-body" @submit.prevent="saveName">
          <label for="room-guest-name">Your name (optional)</label>
          <input id="room-guest-name" v-model="nameDraft" autocomplete="nickname" maxlength="128" aria-describedby="name-hint" />
          <p id="name-hint" class="hint">Up to 32 characters. Clear this field to use your guest name.</p>
          <label class="remember">
            <input :checked="rememberName" type="checkbox"
              @change="emit('rememberName', ($event.target as HTMLInputElement).checked)" />
            Remember my name on this device
          </label>
          <button class="primary" type="submit">Save name</button>
        </form>
      </details>
      <button v-if="!invitedGuest" ref="inviteButton" type="button" class="primary people-invite" @click="emit('invite')">
        <UiIcon name="invite" />Invite someone
      </button>
    </div>

    <div v-if="view === 'connection' || inConnection" class="sheet-section">
      <p class="connection-card" role="status">
        <strong class="status" :class="{ offline: state.connection !== 'Connected' }">{{ state.connection }}</strong>
        <span>{{ state.channel ?? 'No active connection' }}</span>
      </p>
      <ConnectionSelect id="connection-mode" label="Connection mode" :mode="state.mode" @change="emit('mode', $event)" />
    </div>

    <InviteLink v-if="!invitedGuest && (view === 'invite' || view === 'people-invite')" :room-id="state.id"
      :invite-access="inviteAccess" :revoke-passes="inviteAccess?.revokePasses" :share-secret="shareSecret" />
    <p v-if="copyError || error" class="error" role="alert">{{ copyError || error }}</p>
    <span class="sr-only" role="status">{{ copied ? 'Copied to clipboard' : '' }}</span>
  </SheetPanel>
</template>
