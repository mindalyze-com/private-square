<script setup lang="ts">
import UiIcon from './UiIcon.vue'

defineProps<{ remoteFetch?: boolean }>()
</script>

<template>
  <div class="sheet-section privacy-info">
    <section>
      <h3><UiIcon name="lock" />What the server cannot read</h3>
      <p>Messages, display names, filenames and file contents.</p>
      <p>Your browser uses the room secret to encrypt what you send and decrypt what you receive. The server never gets the secret.</p>
      <p>Three layers protect room content: XChaCha20-Poly1305 and AES-256-GCM in your browser, then HTTPS.</p>
      <p>Room content stays encrypted even during HTTPS inspection, as long as the app reaches your browser unchanged.</p>
    </section>
    <section>
      <h3><UiIcon name="eye" />What the server can see</h3>
      <p>IP addresses, room and member IDs, the room’s default theme, transfer times and sizes.</p>
      <p>Logs may record IP addresses, visits and sign-in attempts. The server keeps no permanent chat history or shared files.</p>
      <p v-if="remoteFetch">During a remote download you approve, the server can read the URL, any tokens in it and the file.</p>
    </section>
    <section>
      <h3><UiIcon name="key" />Who to trust</h3>
      <p>Trust the site to deliver the app unchanged. A modified app could read your secrets.</p>
      <p>There is no forward secrecy. Anyone who learns the room secret later can decrypt recorded room traffic.</p>
      <p>Names do not verify identity. Confirm who is present through another trusted channel.</p>
    </section>
  </div>
</template>
