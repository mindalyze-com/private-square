<script setup lang="ts">
import { nextTick } from 'vue'
import UiIcon from './UiIcon.vue'

/**
 * An eye button that shows or hides a secret. Its name stays the same and aria-pressed says
 * whether the secret is visible, so screen readers announce it as a toggle.
 */
const props = defineProps<{ shown: boolean; label: string; controls: string }>()
const emit = defineEmits<{ 'update:shown': [shown: boolean] }>()

async function toggle() {
  const field = document.getElementById(props.controls)
  const input = field instanceof HTMLInputElement && document.activeElement === field ? field : null
  const start = input?.selectionStart ?? null, end = input?.selectionEnd ?? null
  emit('update:shown', !props.shown)
  if (!input || start === null || end === null) return
  // Changing the input's type can move the caret to the start in some browsers.
  await nextTick()
  input.setSelectionRange(start, end)
}
</script>

<template>
  <!-- A pointer press keeps focus, and the phone keyboard, in the field being typed in. -->
  <button class="secret-toggle" type="button" :aria-label="label" :aria-pressed="shown"
    :aria-controls="controls" :title="label" @mousedown.prevent @click="toggle">
    <UiIcon :name="shown ? 'eye-off' : 'eye'" />
  </button>
</template>
