<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import UiIcon from './UiIcon.vue'
import { findTheme, themes } from './themes/registry.ts'
import { chooseTheme, currentTheme } from './themes/theme.ts'

const open = ref(false)
const box = ref<HTMLElement>()
const button = ref<HTMLButtonElement>()
const menuId = useId()
const current = computed(() => findTheme(currentTheme.value))
const focused = ref(currentTheme.value)

async function toggle() {
  open.value = !open.value
  if (open.value) {
    focused.value = currentTheme.value
    await nextTick()
    box.value?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus()
  }
}
function close(refocus = false) {
  open.value = false
  if (refocus) button.value?.focus()
}
function onEscape(event: KeyboardEvent) {
  if (!open.value) return
  event.stopPropagation()
  close(true)
}
// Move focus right away so repeated key presses can continue while a theme loads.
function onNavigate(event: KeyboardEvent, index: number) {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key]
  let next
  if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = themes.length - 1
  else if (step) next = (index + step + themes.length) % themes.length
  else return
  event.preventDefault()
  box.value?.querySelectorAll<HTMLButtonElement>('.theme-option')[next]?.focus()
  void chooseTheme(themes[next].id)
}
function onFocusOut(event: FocusEvent) {
  if (event.relatedTarget && !box.value?.contains(event.relatedTarget as Node)) close()
}
function select(event: MouseEvent, id: string) {
  (event.currentTarget as HTMLButtonElement).focus()
  void chooseTheme(id)
}
function onOutside(event: PointerEvent) {
  if (!box.value?.contains(event.target as Node)) close()
}
watch(open, (now) => {
  if (now) document.addEventListener('pointerdown', onOutside)
  else document.removeEventListener('pointerdown', onOutside)
})
onBeforeUnmount(() => document.removeEventListener('pointerdown', onOutside))
</script>

<template>
  <div ref="box" class="theme-picker" @focusout="onFocusOut" @keydown.esc="onEscape">
    <button ref="button" type="button" class="theme-btn" aria-haspopup="dialog" :aria-expanded="open" :aria-controls="open ? menuId : undefined"
      :aria-label="'Theme: ' + current.name" :title="'Theme: ' + current.name" @click="toggle">
      <UiIcon name="palette" /><span class="theme-btn-label"><span class="sr-only">Theme: </span>{{ current.name }}</span>
    </button>
    <div v-if="open" :id="menuId" class="theme-menu panel" role="dialog" aria-label="Theme">
      <p class="theme-menu-title">Theme</p>
      <div class="theme-options" role="radiogroup" aria-label="Theme">
        <button v-for="(theme, index) in themes" :key="theme.id" type="button" role="radio" class="theme-option"
          :aria-checked="theme.id === currentTheme" :tabindex="theme.id === focused ? 0 : -1"
          @focus="focused = theme.id" @click="select($event, theme.id)" @keydown="onNavigate($event, index)">
          <span class="theme-swatch" aria-hidden="true" :data-preview="theme.id"
            :style="{ '--s1': theme.swatch[0], '--s2': theme.swatch[1], '--s3': theme.swatch[2] }"><i></i><i></i></span>
          <span class="theme-text"><strong>{{ theme.name }}</strong><small>{{ theme.tagline }}</small></span>
          <UiIcon v-if="theme.id === currentTheme" name="check" />
        </button>
      </div>
      <p class="theme-menu-note">Saved on this device.</p>
    </div>
  </div>
</template>
