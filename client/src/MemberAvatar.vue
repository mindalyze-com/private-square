<script setup lang="ts">
defineProps<{ member: string; name?: string }>()
</script>

<template>
  <!-- Keep the same colour in chat and People, even when the list changes. -->
  <span class="avatar" aria-hidden="true" :data-tone="member.charCodeAt(member.length - 1) % 3">
    {{ Array.from(name ?? '')[0] || member.slice(-2) }}
  </span>
</template>
