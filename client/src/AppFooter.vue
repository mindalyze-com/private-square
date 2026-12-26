<script setup lang="ts">
import { ref } from 'vue'
import BuildInfo from './BuildInfo.vue'
import SheetPanel from './SheetPanel.vue'
import UiIcon from './UiIcon.vue'
import { noticeParagraphs, noticeTitle } from './disclaimer.ts'

const noticeOpen = ref(false)
</script>

<template>
  <footer class="app-foot">
    <button type="button" class="text-btn" aria-haspopup="dialog" @click="noticeOpen = true">
      <UiIcon name="warning" />{{ noticeTitle }}
    </button>
    <BuildInfo />
    <SheetPanel v-if="noticeOpen" :title="noticeTitle" @close="noticeOpen = false">
      <div class="sheet-section disclaimer">
        <p v-for="paragraph in noticeParagraphs" :key="paragraph">{{ paragraph }}</p>
      </div>
    </SheetPanel>
  </footer>
</template>
