<script setup lang="ts">
defineProps<{ name: keyof typeof paths }>()

const paths = {
  warning: 'M10.3 4a2 2 0 0 1 3.4 0l8.1 14a2 2 0 0 1-1.7 3H3.9a2 2 0 0 1-1.7-3ZM12 9v5m0 3v.1',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  attach: 'm8 13 7-7a3 3 0 0 1 4.25 4.25l-9 9a5 5 0 0 1-7.07-7.07l9.2-9.2M6 14.8l8.5-8.5',
  back: 'M20 12H5m6-6-6 6 6 6',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0',
  check: 'm4 12 5 5L20 6',
  chevron: 'm7 10 5 5 5-5',
  close: 'm6 6 12 12M18 6 6 18',
  copy: 'M8 8h12v13H8zM16 5V3H4v13h1',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  expand: 'M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  'eye-off': 'm3 3 18 18M10.6 5.1Q11.3 5 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.3M6.6 6.6C3.7 8.4 2 12 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2',
  file: 'M5 3h9l5 5v13H5zM14 3v6h5M8 13h8m-8 4h5',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.1',
  invite: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20v-1a7 7 0 0 1 13-3m3-5v8m-4-4h8',
  join: 'M13 4h7v16h-7M3 12h12m-5-5 5 5-5 5',
  key: 'M14 3a6 6 0 0 0-5.5 8.5L3 17v4h4v-3h3v-3l1.5-1.5A6 6 0 1 0 14 3Zm2 4h.01',
  leave: 'M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5',
  link: 'm10 13 4-4m-6 1-3 3a4 4 0 0 0 6 6l3-3m2-2 3-3a4 4 0 0 0-6-6l-3 3',
  lock: 'M7 10V8a5 5 0 0 1 10 0v2M5 10h14v11H5zm7 4v3',
  palette: 'M12 3a9 9 0 0 0 0 18c1.1 0 1.6-.8 1.6-1.6 0-.5-.2-.8-.5-1.2-.3-.3-.5-.7-.5-1.2 0-.9.7-1.6 1.6-1.6H16a5 5 0 0 0 5-5c0-4-4-7.4-9-7.4ZM7.5 12h.01M10 7.5h.01M15 7.5h.01',
  people: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm3-3a4 4 0 0 1 0 8M2 20v-1a7 7 0 0 1 14 0v1m6 0v-1a7 7 0 0 0-3-5.7',
  plus: 'M12 5v14M5 12h14',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2',
  refresh: 'M20 10a8 8 0 1 0-1 7m1-13v6h-6',
  signal: 'M4 20v-3m5 3v-7m5 7V9m5 11V5',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
  scan: 'M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M8 9h3v3H8zM13 13h3v3h-3z',
  send: 'm3 4 18 8-18 8 3-8-3-8Zm3 8h15',
  settings: 'M10 3h4l.7 2.6 1.6.9 2.7-.7 2 3.4-1.9 2v1.7l1.9 2-2 3.4-2.7-.7-1.6.9L14 21h-4l-.7-2.5-1.6-.9-2.7.7-2-3.4 1.9-2v-1.7L3 9.2l2-3.4 2.7.7 1.6-.9L10 3Zm5 9a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  share: 'M12 3v12m-4-8 4-4 4 4M5 12v8h14v-8',
}
</script>

<template>
  <svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
    <path :d="paths[name]" />
  </svg>
</template>
