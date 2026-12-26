<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { fileSize } from './download-progress.ts'
import UiIcon from './UiIcon.vue'
import type { FileMessage, RoomState } from './types.ts'

/** A text file read in the conversation. `text` is null until the file is here. */
const props = defineProps<{ event: FileMessage; state: RoomState; text: string | null; error: string }>()
const emit = defineEmits<{ close: []; save: [event: FileMessage]; load: [event: FileMessage] }>()
const dialog = ref<HTMLDialogElement | null>(null)

onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())

const transfer = computed(() => props.state.download?.id === props.event.id ? props.state.download : null)
const percent = computed(() => transfer.value
  ? Math.floor(100 * transfer.value.received / (props.event.value.size || 1)) : 0)
const online = computed(() => props.event.available && props.state.members.includes(props.event.from))
/** A verified copy that this tab still holds is saved without its sender. */
const saveable = computed(() => !props.state.download && (props.event.kept || (!props.state.ended && online.value)))
/** Another person's file that is not loading: it can be fetched again after a failure. */
const loadable = computed(() => props.text === null && !transfer.value && !props.event.own && online.value)
</script>

<template>
  <dialog ref="dialog" class="viewer text-viewer" :aria-label="event.value.name" @close="emit('close')">
    <div class="viewer-shell">
      <header class="viewer-head">
        <div class="viewer-title">
          <strong>{{ event.value.name }}</strong>
          <small>{{ fileSize(event.value.size) }}</small>
        </div>
        <button v-if="!event.own" class="secondary" type="button" :disabled="!saveable" @click="emit('save', event)">
          <UiIcon name="download" /> Save</button>
        <button class="icon-btn" type="button" aria-label="Close" autofocus @click="dialog?.close()">
          <UiIcon name="close" />
        </button>
      </header>
      <div class="text-stage">
        <pre v-if="text !== null" class="text-view" tabindex="0" :aria-label="'Text of ' + event.value.name">{{ text }}</pre>
      </div>
      <footer v-if="transfer || error || loadable || (text === null && !event.own)" class="viewer-foot">
        <p v-if="error" role="alert" class="error">{{ error }}</p>
        <div v-if="transfer" class="download-progress">
          <div class="download-summary">
            <span role="status">Loading the text…</span>
            <span aria-hidden="true">{{ percent }}%</span>
          </div>
          <progress :aria-label="'Loading ' + event.value.name" :value="percent" max="100"></progress>
        </div>
        <button v-else-if="loadable" class="text-btn" type="button" :disabled="!!state.download || state.ended"
          @click="emit('load', event)">Load the text</button>
        <p v-else-if="text === null && !error" class="hint">The text can be loaded while the sender is online.</p>
      </footer>
    </div>
  </dialog>
</template>
