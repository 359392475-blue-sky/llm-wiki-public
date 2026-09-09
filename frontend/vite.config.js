import { defineConfig } from 'vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { llmWikiRepoApi } from './vite-plugin-repo-api.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: __dirname,
  publicDir: 'public',
  plugins: [llmWikiRepoApi(__dirname)],
  server: {
    host: '127.0.0.1',
    port: 5173,
    allowedHosts: ['localhost'],
    fs: { allow: [path.resolve(__dirname, '..')] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
