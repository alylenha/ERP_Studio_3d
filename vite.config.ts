import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import appConfig from './app.config.json'

// Em desenvolvimento o padrao e falar com o backend Python (backend/).
// Use USE_WORKER=1 para subir o Worker local; o build continua usando o Worker.
// Host e porta do backend vêm de app.config.json (fonte única).
export default defineConfig(({ command }) => {
  const useWorker = process.env.USE_WORKER === '1' || command === 'build'

  // Escutar em 0.0.0.0 deixa o sistema acessível na rede; o proxy do Vite,
  // porém, precisa de um endereço concreto para conectar no backend.
  const proxyHost =
    appConfig.host === '0.0.0.0' || appConfig.host === '::' ? '127.0.0.1' : appConfig.host

  return {
    plugins: useWorker ? [react(), cloudflare()] : [react()],
    server: useWorker
      ? undefined
      : {
          host: appConfig.host,
          proxy: {
            '/api': {
              target: process.env.PY_API_URL || `http://${proxyHost}:${appConfig.port}`,
              changeOrigin: true,
            },
          },
        },
  }
})
