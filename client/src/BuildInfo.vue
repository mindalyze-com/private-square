<script setup lang="ts">
/** The app's version, commit and build time, which the Docker build writes into index.html. */
function meta(name: string) {
  return document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content.trim() ?? ''
}
const version = meta('ps-version'),
  commit = meta('ps-commit'),
  built = meta('ps-built')
const builtAt = new Date(built)
const builtLabel = built && !Number.isNaN(builtAt.getTime())
  ? new Intl.DateTimeFormat([], { dateStyle: 'medium', timeStyle: 'short' }).format(builtAt)
  : ''
</script>

<template>
  <p class="build-info">
    <span>{{ version ? 'Version ' + version : 'Development build' }}</span>
    <span v-if="commit">Commit <code :title="commit">{{ commit }}</code></span>
    <span v-if="builtLabel">Built <time :datetime="built" :title="built">{{ builtLabel }}</time></span>
  </p>
</template>
