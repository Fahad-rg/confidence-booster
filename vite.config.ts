import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { boothApi } from './server/plugin.ts'

export default defineConfig({
  plugins: [react(), boothApi()],
  server: {
    port: 5173,
    // don't reload the page when a render writes files
    watch: { ignored: ['**/output/**', '**/.cache/**', '**/templates/**', '**/assets/music/**'] },
  },
})
