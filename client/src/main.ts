import { createApp } from 'vue'
import '@fontsource-variable/dm-sans'
import '@fontsource/dm-serif-text/latin-400.css'
import './tokens.css'
import './style.css'
import './themes/defaults.css'
import { startTheme } from './themes/theme.ts'
import SiteGate from './SiteGate.vue'
import { startSelfChecks } from './self-check.ts'

import { clearAbandonedDownloads } from './files.ts'

startSelfChecks()
void clearAbandonedDownloads().catch(() => {})
void startTheme().finally(() => createApp(SiteGate).mount('#app'))
