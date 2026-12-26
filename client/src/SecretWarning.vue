<script setup lang="ts">
import WarningDialog from './WarningDialog.vue'

defineProps<{ reopening: boolean; unrated: boolean; named: boolean }>()
const emit = defineEmits<{ close: []; edit: []; accept: [] }>()
</script>

<template>
  <WarningDialog title="Use this secret?" @close="emit('close')">
    <p>
      <strong>{{ unrated ? 'We couldn’t check the strength of this secret.' : 'This secret may be easy to guess.' }}</strong>
      Someone who knows the room {{ named ? 'name' : 'ID' }} and guesses the secret can join and read new messages.
    </p>
    <p class="hint">We recommend a generated secret.</p>
    <template #actions>
      <button class="primary" type="button" autofocus @click="reopening ? emit('close') : emit('edit')">
        {{ reopening ? 'Cancel' : 'Change secret' }}
      </button>
      <button class="secondary" type="button" @click="emit('accept')">
        {{ reopening ? 'Reopen anyway' : 'Create anyway' }}
      </button>
    </template>
  </WarningDialog>
</template>
