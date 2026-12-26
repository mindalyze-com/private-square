<script setup lang="ts">
import UiIcon from './UiIcon.vue'
import { warnings } from './self-check.ts'
</script>

<template>
  <div v-if="warnings.length" class="check-warning">
    <div role="alert">
      <p v-for="warning in warnings" :key="warning">{{ warning }}</p>
      <strong>Avoid sharing sensitive information.</strong>
    </div>
    <button type="button" class="icon-btn" aria-label="Dismiss warning" title="Dismiss warning"
      @click="warnings = []"><UiIcon name="close" /></button>
  </div>
</template>
