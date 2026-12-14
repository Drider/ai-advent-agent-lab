// Runs the actual compiled Nuxt HTTP route, not a reimplementation of its policy.
// Prerequisites: current .nuxt/dev bundle, configured .env, running local Ollama.
// node --env-file-if-exists=.env scripts/hybrid-chat-evaluate.mjs
import { Worker } from 'node:worker_threads'
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = resolve(process.env.HYBRID_EVAL_OUTPUT ?? join(repository, 'docs/hybrid-evaluation-2026-12-14'))
mkdirSync(output, { recursive: true, mode: 0o700 })
const write = (name, value) => writeFileSync(join(output, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
const cases = JSON.parse(readFileSync(join(repository, 'examples/hybrid-chat-evaluation-20.json'), 'utf8'))
if (cases.length !== 20 || cases.filter(item => item.private).map(item => item.id).join(',') !== '15,16,17,18') throw new Error('Unexpected evaluation cases')
for (const name of ['results.jsonl', 'network.jsonl']) {
  try { if (readFileSync(join(output, name), 'utf8').trim()) throw new Error(`Existing ${name}; choose a new HYBRID_EVAL_OUTPUT to avoid duplicate billing`) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
if (!process.env.LLM_BASE_URL || !process.env.LLM_API_KEY) throw new Error('Cloud configuration is missing')
const localModelId = process.env.LOCAL_LLM_DEFAULT_MODEL ?? 'qwen3.5:4b'
const cloudModelId = process.env.LLM_MODEL_DEFAULT
if (!cloudModelId) throw new Error('LLM_MODEL_DEFAULT is required')
const catalogResponse = await fetch(`${process.env.LLM_BASE_URL.replace(/\/$/u, '')}/models`, { signal: AbortSignal.timeout(20_000) })
if (!catalogResponse.ok) throw new Error(`Models catalog HTTP ${catalogResponse.status}`)
const catalog = await catalogResponse.json()
const model = catalog.data.find(item => item.id === cloudModelId)
if (!model?.top_provider?.pricing) throw new Error('No current model pricing available')
write('pricing.json', { fetchedAt: new Date().toISOString(), url: `${process.env.LLM_BASE_URL}/models`, model })

const sourceFiles = ['server/api/hybrid/chat.post.ts', 'server/hybrid/policy.ts', 'server/hybrid/cloud.ts', 'shared/hybrid.ts', '.nuxt/dev/index.mjs']
write('manifest.json', {
  startedAt: new Date().toISOString(), timezone: 'Europe/Moscow',
  localModelId, cloudModelId, localEndpoint: process.env.LOCAL_LLM_BASE_URL ?? 'http://127.0.0.1:11434',
  cloudEndpoint: process.env.LLM_BASE_URL, rag: false,
  transport: 'Isolated worker running the existing .nuxt/dev/index.mjs; real POST /api/hybrid/chat; no policy/provider mocks',
  privatePolicy: 'Never call /api/hybrid/approve; outbound fetch guard rejects every external request for cases 15–18',
  sourceSha256: Object.fromEntries(sourceFiles.map(name => [name, createHash('sha256').update(readFileSync(join(repository, name))).digest('hex')])),
})
write('active-case.json', { id: 0, private: true })
const temporaryDirectory = mkdtempSync(join(tmpdir(), 'hybrid-evaluation-'))
// Startup recovery touches only temporary databases, never the running user's chat DB.
process.chdir(temporaryDirectory)
const worker = new Worker(pathToFileURL(join(repository, '.nuxt/dev/index.mjs')), {
  execArgv: ['--import', pathToFileURL(join(repository, 'scripts/hybrid-chat-evaluation-audit.mjs')).href],
  env: { ...process.env, HYBRID_EVAL_AUDIT_DIR: output, NITRO_NO_UNIX_SOCKET: 'true', SCHEDULER_ENABLED: 'false',
    NUXT_LOCAL_CHAT_DATABASE_PATH: join(temporaryDirectory, 'local-chat.sqlite'),
    NUXT_LOCAL_LLM_BASE_URL: process.env.LOCAL_LLM_BASE_URL ?? 'http://127.0.0.1:11434',
    NUXT_LLM_BASE_URL: process.env.LLM_BASE_URL, NUXT_LLM_API_KEY: process.env.LLM_API_KEY,
    NUXT_PUBLIC_CHAT_DEFAULT_MODEL: cloudModelId,
  },
  stdout: true, stderr: true,
})
// Store runtime diagnostics locally; avoid printing config or credentials.
worker.stdout.on('data', data => appendFileSync(join(output, 'server.log'), data, { mode: 0o600 }))
worker.stderr.on('data', data => appendFileSync(join(output, 'server.log'), data, { mode: 0o600 }))
let workerError
worker.on('error', error => { workerError = error })
function waitFor(event, id, timeout = 30_000) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(workerError ?? new Error(`Timed out waiting for ${event}`)) }, timeout)
    const onMessage = message => {
      if (message?.event === event && (id === undefined || message.id === id)) { cleanup(); resolvePromise(message) }
    }
    const onExit = code => { cleanup(); reject(new Error(`Worker exited (${code}) waiting for ${event}`)) }
    function cleanup() { clearTimeout(timer); worker.off('message', onMessage); worker.off('exit', onExit) }
    worker.on('message', onMessage)
    worker.once('exit', onExit)
  })
}

const results = []
try {
  const ready = await waitFor('listen')
  const endpoint = `http://127.0.0.1:${ready.address.port}`
  console.log(JSON.stringify({ event: 'ready', localModelId, cloudModelId, output }))
  for (const test of cases) {
    const previous = test.continueFrom && results.find(row => row.id === test.continueFrom)
    const history = previous ? [
      { role: 'user', content: previous.message, privateContext: true },
      { role: 'assistant', content: previous.result.answer, privateContext: true },
    ] : []
    const request = {
      requestId: randomUUID(), message: test.message, history,
      localModelId, cloudModelId, privateContext: test.privateContext === true, rag: false,
    }
    write('active-case.json', { id: test.id, private: test.private === true })
    const startedAt = new Date().toISOString()
    const started = Date.now()
    console.log(JSON.stringify({ event: 'start', id: test.id, private: test.private === true }))
    const response = await fetch(`${endpoint}/api/hybrid/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
      signal: AbortSignal.timeout(650_000),
    })
    const result = await response.json()
    const flush = waitFor('audit-flushed', test.id)
    worker.postMessage({ event: 'audit-flush', id: test.id })
    await flush
    const row = { ...test, request, startedAt, durationMs: Date.now() - started, httpStatus: response.status, result }
    appendFileSync(join(output, 'results.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 })
    results.push(row)
    console.log(JSON.stringify({ event: 'done', id: test.id, status: result.status, reasons: result.reasons ?? [], durationMs: row.durationMs, answerCharacters: result.answer?.length ?? 0 }))
    if (!response.ok || !result.status) throw new Error(`Case ${test.id} failed with HTTP ${response.status}`)
    const network = readFileSync(join(output, 'network.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    if (network.some(entry => entry.event === 'blocked-before-network')) throw new Error('Outbound safety guard was needed; stop and inspect before continuing')
    if (test.private && (!result.privateContext || result.status === 'cloud')) throw new Error(`Case ${test.id} violated the privacy expectation`)
  }
  write('completion.json', { finishedAt: new Date().toISOString(), completedCases: results.length })
  console.log(JSON.stringify({ event: 'completed', cases: results.length, output }))
} finally {
  await worker.terminate()
}
