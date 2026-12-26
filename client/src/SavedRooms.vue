<script setup lang="ts">
import { nextTick, ref, shallowRef, watch } from 'vue'
import { listSavedRooms, renameSavedRoom, type SavedRoomEntry } from './remembered-rooms.ts'

const props = defineProps<{ revision: number; busy: boolean }>()
const emit = defineEmits<{ join: [id: string]; forget: [id: string, description: string]; renamed: [] }>()
const rooms = shallowRef<SavedRoomEntry[]>([])
const editor = ref<HTMLDialogElement>()
const editing = shallowRef<SavedRoomEntry>()
const draft = ref('')
const error = ref('')
const saving = ref(false)

watch(() => props.revision, async (_, __, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  const saved = await listSavedRooms().catch(() => [])
  if (!current) return
  rooms.value = saved
  if (editing.value && !saved.some(room => room.id === editing.value?.id)) editor.value?.close()
}, { immediate: true })

function description(room: SavedRoomEntry) {
  return room.label ? `${room.label} (${room.id})` : room.id
}

async function edit(room: SavedRoomEntry) {
  editing.value = room
  draft.value = room.label
  error.value = ''
  await nextTick()
  editor.value?.showModal()
}

async function save() {
  if (!editing.value || saving.value) return
  saving.value = true
  try {
    if (!await renameSavedRoom(editing.value.id, draft.value)) {
      error.value = 'This room is no longer saved.'
      return
    }
    editor.value?.close()
    emit('renamed')
  } catch {
    error.value = 'Could not save the room name.'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section v-if="rooms.length" class="saved-rooms" aria-labelledby="saved-rooms-title">
    <h2 id="saved-rooms-title">Saved rooms</h2>
    <ul>
      <li v-for="room in rooms" :key="room.id">
        <div class="saved-room-info">
          <strong v-if="room.label" dir="auto">{{ room.label }}</strong>
          <bdi>{{ room.id }}</bdi>
        </div>
        <button type="button" :disabled="busy" :aria-label="'Join saved room ' + description(room)"
          @click="emit('join', room.id)">Join</button>
        <button type="button" :disabled="busy" :aria-label="'Rename ' + description(room)"
          aria-haspopup="dialog" @click="edit(room)">Rename</button>
        <button type="button" :disabled="busy" :aria-label="'Forget ' + description(room)" aria-haspopup="dialog"
          @click="emit('forget', room.id, description(room))">Forget</button>
      </li>
    </ul>
  </section>
  <Teleport to="body">
    <dialog v-if="editing" ref="editor" class="lobby-popover" aria-labelledby="rename-title" @close="editing = undefined">
      <form @submit.prevent="save">
        <header class="lobby-popover-head"><h2 id="rename-title">Rename saved room</h2></header>
        <p class="hint">Room ID <bdi>{{ editing.id }}</bdi></p>
        <label for="rename-room">Saved room name (optional)</label>
        <input id="rename-room" v-model="draft" maxlength="32" autofocus autocomplete="off" aria-describedby="rename-hint" />
        <p id="rename-hint" class="hint">Only shown in this browser profile. Leave blank to remove the name.</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="admission-actions">
          <button type="button" class="secondary" @click="editor?.close()">Cancel</button>
          <button type="submit" class="primary" :disabled="saving">Save name</button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>
