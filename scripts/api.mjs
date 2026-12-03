// Sobe o backend FastAPI com a porta definida em app.config.json.
//
//     npm run api
//
// Fonte única de host/porta: app.config.json. Este arquivo não repete o
// número; APP_HOST/APP_PORT (ambiente) continuam sobrescrevendo.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(readFileSync(resolve(root, 'app.config.json'), 'utf8'))
const host = process.env.APP_HOST || config.host
const port = process.env.APP_PORT || config.port

const isWindows = process.platform === 'win32'
const venvPython = resolve(root, 'backend', '.venv', isWindows ? 'Scripts/python.exe' : 'bin/python')
const python = existsSync(venvPython) ? venvPython : 'python'

if (!existsSync(venvPython)) {
  console.warn(`[api] venv não encontrado (${venvPython}); usando "${python}" do PATH.`)
}

const child = spawn(
  python,
  ['-m', 'uvicorn', 'app.main:app', '--app-dir', 'backend', '--host', String(host), '--port', String(port)],
  { cwd: root, stdio: 'inherit' },
)

child.on('error', (error) => {
  console.error(`[api] não foi possível iniciar: ${error.message}`)
  process.exit(1)
})
child.on('exit', (code) => process.exit(code ?? 0))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal))
}
