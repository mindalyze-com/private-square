<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'
import UiIcon from './UiIcon.vue'

defineProps<{ title: string }>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const titleId = useId()
const descriptionId = useId()
onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog ref="dialog" class="lobby-popover warning-dialog" :aria-labelledby="titleId"
    :aria-describedby="descriptionId" @close="emit('close')">
    <h2 :id="titleId"><UiIcon name="warning" />{{ title }}</h2>
    <div :id="descriptionId"><slot /></div>
    <div class="admission-actions"><slot name="actions" /></div>
  </dialog>
</template>
