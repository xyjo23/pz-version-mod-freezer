import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { nexusApplication } from './package.json'
import { nexusApplicationForBuild } from './src/main/nexus-application'

export default defineConfig({
  main: {
    define: { __NEXUS_APPLICATION__: JSON.stringify(nexusApplicationForBuild(nexusApplication, process.env)) },
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].js'
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react()]
  }
})
