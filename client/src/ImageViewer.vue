<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { fileSize } from './download-progress.ts'
import { MEMORY_LIMIT } from './files.ts'
import UiIcon from './UiIcon.vue'
import type { FileMessage, RoomState } from './types.ts'

const props = defineProps<{ event: FileMessage; state: RoomState; error: string }>()
const emit = defineEmits<{ close: []; save: [event: FileMessage]; load: [event: FileMessage] }>()
const dialog = ref<HTMLDialogElement | null>(null)

onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())

const transfer = computed(() => props.state.download?.id === props.event.id ? props.state.download : null)
const percent = computed(() => transfer.value
  ? Math.floor(100 * transfer.value.received / (props.event.value.size || 1)) : 0)
const online = computed(() => props.event.available && props.state.members.includes(props.event.from))
/** The whole image can still be fetched: show a button if it is not loading already. */
const loadable = computed(() => !props.event.view && props.event.value.size <= MEMORY_LIMIT && online.value)
const note = computed(() => {
  if (props.event.view || transfer.value) return ''
  if (props.event.value.size > MEMORY_LIMIT) return 'Preview. Save the image to see the original.'
  if (!online.value) return 'Preview. The original can be loaded while the sender is online.'
  return ''
})
/** A verified copy that this tab still holds is saved without its sender. */
const saveable = computed(() => !props.state.download && (props.event.kept || (!props.state.ended && online.value)))
</script>

<template>
  <dialog ref="dialog" class="viewer" :aria-label="event.value.name" @close="emit('close')">
    <div class="viewer-shell">
      <header class="viewer-head">
        <div class="viewer-title">
          <strong>{{ event.value.name }}</strong>
          <small>{{ event.value.image?.width }} × {{ event.value.image?.height }} · {{ fileSize(event.value.size) }}</small>
        </div>
        <button class="secondary" type="button" :disabled="!saveable" @click="emit('save', event)">
          <UiIcon name="download" /> Save</button>
        <button class="icon-btn" type="button" aria-label="Close" autofocus @click="dialog?.close()">
          <UiIcon name="close" />
        </button>
      </header>
      <div class="viewer-stage" @click.self="dialog?.close()">
        <img :src="event.view || event.value.image?.preview" :class="{ preview: !event.view }"
          :alt="event.view ? event.value.name : 'Preview of ' + event.value.name" />
      </div>
      <footer v-if="transfer || note || loadable || error" class="viewer-foot">
        <p v-if="error" role="alert" class="error">{{ error }}</p>
        <div v-if="transfer" class="download-progress">
          <div class="download-summary">
            <span role="status">Loading the original…</span>
            <span aria-hidden="true">{{ percent }}%</span>
          </div>
          <progress :aria-label="'Loading ' + event.value.name" :value="percent" max="100"></progress>
        </div>
        <p v-else-if="note" class="hint">{{ note }}</p>
        <button v-else-if="loadable" class="text-btn" type="button" :disabled="!!state.download || state.ended"
          @click="emit('load', event)">Load the original</button>
      </footer>
    </div>
  </dialog>
</template>
