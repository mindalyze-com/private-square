import { createHash } from 'node:crypto'
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

// Keep hashes outside the bundles they describe. An integrity attribute would block execution.
const scriptHashes: Plugin = {
  name: 'private-square-script-hashes',
  apply: 'build',
  enforce: 'post',
  generateBundle: {
    order: 'post',
    handler(_, bundle) {
      const page = bundle['index.html']
      if (page?.type !== 'asset' || typeof page.source !== 'string') throw Error('Missing index.html')
      const tags = Object.values(bundle).filter(file => file.fileName.endsWith('.js')).map(file => {
        const bytes = file.type === 'chunk' ? file.code : file.source
        const hash = createHash('sha256').update(bytes).digest('base64')
        return `<meta name="ps-script" data-src="/${file.fileName}" content="${hash}">`
      })
      page.source = page.source.replace('</head>', tags.join('\n    ') + '\n  </head>')
    },
  },
}

export default defineConfig({ plugins: [vue(), scriptHashes], worker: { format: 'es' } })
