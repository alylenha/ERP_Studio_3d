// Sobe o backend Python (`npm run api`) e o Vite (`npm run dev`) juntos:
//
//     npm run dev:all
//
// A porta do backend fica só no script `api` do package.json — este arquivo
// não repete o comando do uvicorn. Sem dependências novas: só node:child_process.
// Ctrl+C, ou a queda de qualquer um dos dois, encerra o outro.
import { spawn, spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const isWindows = process.platform === 'win32'

// `npm run <script>` iniciado pelo próprio npm-cli.js: dispensa `shell: true`
// (deprecado pelo Node para argumentos e problemático no cmd.exe).
const npmCli = process.env.npm_execpath

function npmRun(script) {
  return npmCli
    ? { command: process.execPath, args: [npmCli, 'run', script] }
    : { command: 'npm', args: ['run', script], options: { shell: isWindows } }
}

const children = []
let stopping = false

function start(name, { command, args, options = {} }) {
  const child = spawn(command, args, { cwd: root, stdio: 'inherit', ...options })
  children.push(child)

  child.on('error', (error) => {
    console.error(`[${name}] não foi possível iniciar: ${error.message}`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (stopping) return
    stopping = true
    console.error(`[${name}] encerrou (${signal ?? code}). Encerrando os demais processos.`)
    stopAll()
    process.exit(code ?? 1)
  })
  return child
}

function stopAll() {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue
    if (isWindows) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
  }
}

function shutdown() {
  stopping = true
  stopAll()
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

start('api', npmRun('api'))
start('web', npmRun('dev'))
