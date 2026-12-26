<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, ref } from 'vue'
import AppBrand from './AppBrand.vue'
import AppFooter from './AppFooter.vue'
import ThemePicker from './ThemePicker.vue'
import CheckWarning from './CheckWarning.vue'
import InviteLink from './InviteLink.vue'
import SecretToggle from './SecretToggle.vue'
import SheetPanel from './SheetPanel.vue'
import UiIcon from './UiIcon.vue'
import { cleanDisplayName, saveDisplayName, savedDisplayName } from './display-name.ts'
import { codeOf, messageOf, relayFailure, statusOf } from './retry.ts'
import { inviteFragment, roomFromInvite } from './invite.ts'
import type { InviteAccess, RoomInvite } from './invite.ts'
import type { RoomPolicy } from './types.ts'

const loadRoomApp = () => import('./App.vue')
const RoomApp = defineAsyncComponent(loadRoomApp)
// Fetch the room code while the session check runs, so signing in needs no further round trip.
void loadRoomApp().catch(() => {})
interface SiteAccess { open: boolean; roomOnly?: boolean; invites?: InviteAccess; remoteFetch?: boolean; policy?: RoomPolicy }
const access = ref<SiteAccess | null>(null),
  checking = ref(true),
  busy = ref(false)
const password = ref(''),
  showKey = ref(false),
  remember = ref(false),
  roomInvite = ref<RoomInvite | null>(null)
const message = ref('')
const displayName = ref(savedDisplayName())
const rememberName = ref(!!displayName.value)
const siteInviteOpen = ref(false)
const siteMenu = ref<HTMLDetailsElement>()
function closeSiteMenu() {
  if (!siteMenu.value?.open) return
  siteMenu.value.open = false
  siteMenu.value.querySelector('summary')?.focus()
}
function leaveSiteMenu(event: FocusEvent) {
  const menu = siteMenu.value
  if (menu && event.relatedTarget && !menu.contains(event.relatedTarget as Node)) menu.open = false
}
function outsideMenu(event: PointerEvent) {
  const menu = siteMenu.value
  if (menu?.open && !menu.contains(event.target as Node)) menu.open = false
}
document.addEventListener('pointerdown', outsideMenu)
let pendingSignIn: { key: string; singleUse: boolean } | undefined
/**
 * Over plain HTTP from another machine, anyone on the way could read the site key, and the
 * browser would not keep the sign-in cookie anyway. This device's own addresses, such as
 * http://localhost, count as protected.
 */
const UNPROTECTED = 'This connection is not protected, so the site key was not sent. Open this site over HTTPS to sign in.'

function readFragment() {
  if (!location.hash) return
  const parts = inviteFragment(location.hash)
  history.replaceState(null, '', location.pathname + location.search)
  const room = roomFromInvite(parts)
  if (room) roomInvite.value = room
  const key = parts.pass ?? parts.siteKey
  if (key && !access.value) {
    pendingSignIn = { key, singleUse: !!parts.pass }
    useInvite()
  }
}
readFragment()
window.addEventListener('hashchange', readFragment)

async function api(route: 'session' | 'password' | 'check-key' | 'pass' | 'redeem' | 'revoke' | 'logout', method = 'GET', body?: string, persist = false, room?: string) {
  const headers: Record<string, string> = { 'X-Room-Protocol': '2' }
  if (method === 'POST') headers['X-Private-Square'] = '1'
  if (room) headers['X-Invite-Room'] = room
  if (persist) headers['X-Remember-Device'] = '1'
  const response = await fetch('/api/access/' + route, {
    method,
    body,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  })
  if (!response.ok) {
    throw relayFailure(response.status, await response.text(), Number(response.headers.get('Retry-After')) || 0)
  }
  return response
}

function reset() {
  access.value = null
  password.value = ''
  showKey.value = false
  remember.value = false
  siteInviteOpen.value = false
  message.value = 'Your site session ended. Sign in again.'
}
function sessionEnded() {
  if (access.value) reset()
}
window.addEventListener('site-access-ended', sessionEnded)
// A WebSocket sends no cookies after its handshake. Check the session over HTTP now and then,
// so a remembered device's cookie is renewed while a chat-only tab stays active.
const keepAlive = setInterval(() => {
  if (!access.value || access.value.open) return
  api('session').catch((e) => {
    if (statusOf(e) === 401) reset()
  })
}, 30 * 60 * 1000)
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', outsideMenu)
  clearInterval(keepAlive)
  window.removeEventListener('site-access-ended', sessionEnded)
  window.removeEventListener('hashchange', readFragment)
})

async function check(siteKey = '') {
  const response = await api('session')
  const accessState = await response.json() as SiteAccess
  const roomOnly = response.headers.get('X-Private-Square-Room-Invites') === '1'
  accessState.roomOnly = roomOnly
  // Only this page knows a key used to sign in here. Never put it in browser storage.
  accessState.invites = response.headers.get('X-Private-Square-Invites') === '1'
    ? { issuePass, siteKey: roomOnly ? '' : siteKey, checkKey, roomOnly, revokePasses } : undefined
  accessState.remoteFetch = location.protocol === 'https:' &&
    (accessState.policy?.remoteFetch ?? response.headers.get('X-Private-Square-Remote-Fetch') === '1')
  access.value = accessState
}
check()
  .catch((e) => {
    if (statusOf(e) !== 401) message.value = messageOf(e)
  })
  .finally(() => {
    checking.value = false
    useInvite()
  })

function useInvite() {
  if (checking.value || busy.value || !pendingSignIn) return
  const { key, singleUse } = pendingSignIn
  pendingSignIn = undefined
  if (!access.value) signIn(key, false, singleUse)
}

async function signIn(key: string, persist = false, singleUse = false) {
  if (busy.value) return
  if (!window.isSecureContext) {
    message.value = UNPROTECTED
    return
  }
  busy.value = true
  message.value = ''
  try {
    await api(singleUse ? 'redeem' : 'password', 'POST', key, persist)
    displayName.value = cleanDisplayName(displayName.value)
    if (rememberName.value) saveDisplayName(displayName.value)
    password.value = ''
    showKey.value = false
    await check(singleUse ? '' : key)
  } catch (e) {
    message.value = messageOf(e)
  } finally {
    busy.value = false
    useInvite()
  }
}

async function manageInvites(route: 'pass' | 'revoke' | 'check-key', key?: string, room?: string) {
  if (!window.isSecureContext) throw Error(UNPROTECTED)
  try {
    return await (await api(route, 'POST', key, false, room)).text()
  } catch (e) {
    if (statusOf(e) === 401 && codeOf(e) !== 'site_key_incorrect') reset()
    throw e
  }
}

const issuePass = (room?: string) => manageInvites('pass', undefined, room)
async function checkKey(key: string) {
  await manageInvites('check-key', key)
}
const revokePasses = () => manageInvites('revoke')

async function signOut() {
  busy.value = true
  message.value = ''
  try {
    await api('logout', 'POST')
    reset()
    message.value = ''
  } catch (e) {
    message.value = messageOf(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main v-if="!access" class="sign-in-page">
    <ThemePicker />
    <section class="site-entry panel" aria-labelledby="sign-in-heading">
      <header class="sign-in-banner">
        <AppBrand class="entry-emblem" />
      </header>
      <div class="sign-in-fields">
        <h1 id="sign-in-heading">Site access</h1>
        <CheckWarning />
        <p v-if="checking" class="hint" role="status">Checking access…</p>
        <form v-else @submit.prevent="signIn(password, remember)">
          <div class="site-key-fields">
            <label for="site-password">Site key</label>
            <div class="secret-field">
              <input
                id="site-password"
                v-model.trim="password"
                :type="showKey ? 'text' : 'password'"
                autocomplete="current-password"
                autocapitalize="none"
                spellcheck="false"
                required
                @input="message = ''"
              /><SecretToggle v-model:shown="showKey" label="Show site key" controls="site-password" />
            </div>
            <p v-if="message" class="error" role="alert">{{ message }}</p>
            <label class="remember">
              <input v-model="remember" type="checkbox" :disabled="busy" />
              Keep me signed in on this device
            </label>
          </div>
          <div class="site-name-fields">
            <label for="site-name">Your name (optional)</label>
            <input id="site-name" v-model="displayName" autocomplete="nickname" maxlength="128" :disabled="busy" />
            <label class="remember">
              <input v-model="rememberName" type="checkbox" :disabled="busy"
                @change="!rememberName && saveDisplayName('')" />
              Remember my name on this device
            </label>
          </div>
          <button class="primary submit" type="submit" :disabled="busy">{{ busy ? 'Signing in…' : 'Sign in' }}</button>
        </form>
      </div>
    </section>
    <AppFooter />
  </main>
  <RoomApp v-else v-slot="{ inRoom }" :initial-invite="roomInvite" :remote-fetch="access.remoteFetch" :policy="access.policy" :initial-name="displayName"
    @name-used="displayName = savedDisplayName(); rememberName = !!displayName"
    :invited-guest="access.roomOnly && !access.invites" :invite-access="access.invites" @invite-read="roomInvite = null">
    <template v-if="!access.open && inRoom">
      <p v-if="message" class="error" role="alert">{{ message }}</p>
      <button v-if="access.invites && !access.roomOnly" class="text-btn" type="button" :disabled="busy" aria-haspopup="dialog"
        @click="siteInviteOpen = true"><UiIcon name="link" />Invite to site</button>
      <button class="text-btn" :disabled="busy" @click="signOut"><UiIcon name="leave" />Sign out of site</button>
    </template>
    <details v-else-if="!access.open" ref="siteMenu" class="site-menu" @keydown.esc="closeSiteMenu"
      @focusout="leaveSiteMenu">
      <summary aria-label="Site access"><span>Site<span class="site-extra"> access</span></span><UiIcon name="chevron" /></summary>
      <div class="panel site-actions">
        <p v-if="message" class="error" role="alert">{{ message }}</p>
        <button v-if="access.invites && !access.roomOnly" class="small" type="button" :disabled="busy" aria-haspopup="dialog"
          @click="closeSiteMenu(); siteInviteOpen = true"><UiIcon name="link" />Invite to site</button>
        <button class="small" :disabled="busy" @click="signOut"><UiIcon name="leave" />Sign out</button>
      </div>
    </details>
    <button v-else-if="!inRoom" class="text-btn" type="button" aria-haspopup="dialog" aria-label="Invite to site"
      @click="siteInviteOpen = true">Invite<span class="site-extra"> to site</span></button>
  </RoomApp>
  <SheetPanel v-if="access && siteInviteOpen" title="Invite to site" @close="siteInviteOpen = false">
    <InviteLink :invite-access="access.invites" :revoke-passes="revokePasses" />
  </SheetPanel>
</template>
