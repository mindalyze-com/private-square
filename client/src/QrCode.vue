<script setup lang="ts">
import { computed } from 'vue'
import { encode } from 'uqr'

/** A QR code drawn as one SVG path. The page draws it, so the link never leaves this device. */
const props = defineProps<{ value: string }>()
const code = computed(() => {
  const { data, size } = encode(props.value, { ecc: 'M', border: 2 })
  let path = ''
  data.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) path += `M${x} ${y}h1v1h-1z`
  }))
  return { path, size }
})
</script>

<template>
  <svg class="qr" :viewBox="`0 0 ${code.size} ${code.size}`" shape-rendering="crispEdges">
    <rect :width="code.size" :height="code.size" fill="#fff" />
    <path :d="code.path" fill="#103d35" />
  </svg>
</template>
