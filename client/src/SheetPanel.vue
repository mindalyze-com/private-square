<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ title: string; dock?: boolean; back?: string }>()
const emit = defineEmits<{ close: []; back: [] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const backButton = ref<HTMLButtonElement | null>(null)
const titleId = useId()
const desktop = props.dock ? window.matchMedia('(width > 680px) and (height > 500px), (width > 960px)') : null

function show() {
  const sheet = dialog.value
  if (!sheet) return
  if (sheet.open) sheet.close()
  if (desktop?.matches) sheet.show()
  else sheet.showModal()
}

onMounted(() => {
  show()
  desktop?.addEventListener('change', show)
})
onBeforeUnmount(() => {
  desktop?.removeEventListener('change', show)
  dialog.value?.close()
})

watch(() => props.back, (back) => {
  if (back) backButton.value?.focus()
}, { flush: 'post' })

function closeOnEscape(event: KeyboardEvent) {
  if (desktop?.matches && !event.defaultPrevented && (event.target as Element).closest('dialog') === dialog.value) {
    event.preventDefault()
    dialog.value?.close()
  }
}
</script>

<template>
  <dialog ref="dialog" class="sheet" :class="{ 'room-sheet': dock }" :aria-labelledby="titleId"
    @close="!dialog?.open && emit('close')" @click.self="dialog?.close()" @keydown.esc="closeOnEscape">
    <div class="sheet-shell">
      <header class="sheet-head">
        <div>
          <button v-if="back" ref="backButton" type="button" class="sheet-back text-btn"
            :aria-label="'Back to ' + back" :title="'Back to ' + back" @click="emit('back')"><UiIcon name="back" /></button>
          <h2 :id="titleId">{{ title }}</h2>
        </div>
        <button class="icon-btn" type="button" aria-label="Close" autofocus @click="dialog?.close()">
          <UiIcon name="close" />
        </button>
      </header>
      <div class="sheet-body"><slot /></div>
    </div>
  </dialog>
</template>
