import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import { createReactViteConfig } from './build.js'
import { sharedModules } from './src/imports.js'

export default defineConfig(
  createReactViteConfig({
    root: import.meta.dirname,
    chunkSizeWarningLimit: 180,
    input: [
      resolve(import.meta.dirname, 'index.html'),
      ...Object.values(sharedModules).map((file) =>
        resolve(import.meta.dirname, file),
      ),
    ],
  }),
)
