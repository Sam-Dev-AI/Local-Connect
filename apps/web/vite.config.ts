import {defineConfig} from 'vite'

export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          motion: ['framer-motion', 'gsap', '@gsap/react'],
        },
      },
    },
  },
})
