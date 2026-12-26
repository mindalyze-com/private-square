<script setup lang="ts">
import SheetPanel from './SheetPanel.vue'
import type { RemoteFetchRequest } from './remote-fetch.ts'

// The address is shown as plain text: opening the sheet loads nothing from it.
defineProps<{ request: RemoteFetchRequest; busy: boolean }>()
const emit = defineEmits<{ close: []; accept: [] }>()
</script>

<template>
  <SheetPanel title="Download through the server?" @close="emit('close')">
    <section class="sheet-section fetch-request">
      <p class="fetch-host"><span>Website</span> <strong>{{ request.host }}</strong></p>
      <code class="code copy-value" aria-label="Requested URL">{{ request.url }}</code>
      <p class="hint"><strong>The server</strong> can read the URL, any access tokens and the file. It uses a temporary download key. Your room key stays on this device.</p>
      <p class="hint"><strong>The website</strong> sees the requested address and the server’s IP. The server follows redirects.</p>
      <p class="hint"><strong>Only this tab</strong> receives the file. Other room members see neither the request nor the file.</p>
      <div class="fetch-actions">
        <button class="secondary" type="button" @click="emit('close')">Cancel</button>
        <button class="primary" type="button" :disabled="busy" @click="emit('accept')">Fetch file</button>
      </div>
    </section>
  </SheetPanel>
</template>
