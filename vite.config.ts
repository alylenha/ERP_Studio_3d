import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import appConfig from './app.config.json'

// Em desenvolvimento o Vite encaminha /api para o backend Python (backend/).
// Host e porta do backend vêm de app.config.json (fonte única).
// Escutar em 0.0.0.0 deixa o sistema acessível na rede; o proxy do Vite,
// porém, precisa de um endereço concreto para conectar no backend.
const proxyHost =
  appConfig.host === '0.0.0.0' || appConfig.host === '::' ? '127.0.0.1' : appConfig.host

export default defineConfig({
  plugins: [react()],
  // run.py e o FastAPI servem a interface a partir de dist/client.
  build: { outDir: 'dist/client', emptyOutDir: true },
  server: {
    host: appConfig.host,
    proxy: {
      '/api': {
        target: process.env.PY_API_URL || `http://${proxyHost}:${appConfig.port}`,
        changeOrigin: true,
      },
    },
  },
})
