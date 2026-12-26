<script setup lang="ts">
defineProps<{ symbolOnly?: boolean }>()
</script>

<template>
  <div class="brand">
    <span class="brand-symbol" aria-hidden="true">
      <span class="mark"></span>
    </span>
    <span v-if="!symbolOnly" class="wordmark">private-square</span>
  </div>
</template>
