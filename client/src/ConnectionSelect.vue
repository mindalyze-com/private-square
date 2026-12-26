<script lang="ts">
export const connectionLabels: Record<ConnectionMode, string> = {
  auto: 'Automatic', websocket: 'WebSocket', raw: 'Raw HTTP', png: 'PNG images',
}
</script>

<script setup lang="ts">
import type { ConnectionMode } from './types.ts'

defineProps<{ id: string; label: string; mode: ConnectionMode }>()
defineEmits<{ change: [mode: ConnectionMode] }>()

const hints: Record<ConnectionMode, string> = {
  auto: 'Uses WebSocket and switches to Raw HTTP if the connection drops repeatedly.',
  websocket: 'Waits for a WebSocket connection. Choose Automatic to allow a fallback.',
  raw: 'Uses regular HTTP requests. Useful when a network blocks WebSocket.',
  png: 'Wraps requests and replies in small PNG images. This uses more data.',
}
</script>

<template>
  <label :for="id">{{ label }}</label>
  <select :id="id" :value="mode" :aria-describedby="id + '-hint'"
    @change="$emit('change', ($event.target as HTMLSelectElement).value as ConnectionMode)">
    <option v-for="(name, value) in connectionLabels" :key="value" :value="value">{{ name }}</option>
  </select>
  <p :id="id + '-hint'" class="hint" aria-live="polite">{{ hints[mode] }}</p>
</template>
