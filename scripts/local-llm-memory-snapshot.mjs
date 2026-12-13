import { appendFile, readFile } from 'node:fs/promises'

const baseURL = (process.env.LOCAL_LLM_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/u, '')
const outputPath = process.argv.find(arg => arg.startsWith('--output='))?.slice('--output='.length)
  ?? 'docs/local-llm-research-memory-2026-12-13.jsonl'
const configurations = [
  { model: 'qwen3.5:4b-q4_K_M', contextTokens: 4096 },
  { model: 'qwen3.5:4b-q4_K_M', contextTokens: 8192 },
  { model: 'qwen3.5:4b-q4_K_M', contextTokens: 16384 },
  { model: 'qwen3.5:4b-q8_0', contextTokens: 8192 },
  { model: 'qwen3.5:2b-q4_K_M', contextTokens: 8192 },
  { model: 'qwen3.5:2b-q8_0', contextTokens: 8192 },
]

async function post(path, body) {
  const response = await fetch(`${baseURL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}: ${await response.text()}`)
  return response.json()
}

async function unload(model) {
  if (!model) return
  await post('/api/chat', { model, messages: [], stream: false, keep_alive: 0 })
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(`${baseURL}/api/ps`)
    if (!response.ok) throw new Error(`/api/ps returned HTTP ${response.status}.`)
    const { models = [] } = await response.json()
    if (!models.some(item => item.name === model || item.model === model)) return
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`Ollama did not unload ${model} within 30 seconds.`)
}

let existing = ''
try { existing = await readFile(outputPath, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error }
const completed = new Set(existing.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.type === 'memory').map(row => `${row.model}:${row.contextTokens}`))
if (!existing) await appendFile(outputPath, `${JSON.stringify({ type: 'manifest', createdAt: new Date().toISOString(), memorySource: 'GET /api/ps size and size_vram, sampled after loading with the requested num_ctx', configurations })}\n`)

let previousModel
try {
  for (const configuration of configurations) {
    if (completed.has(`${configuration.model}:${configuration.contextTokens}`)) continue
    await unload(previousModel)
    await post('/api/chat', {
      model: configuration.model,
      messages: [],
      stream: false,
      keep_alive: '15m',
      think: false,
      options: { num_ctx: configuration.contextTokens },
    })
    previousModel = configuration.model
    const response = await fetch(`${baseURL}/api/ps`)
    if (!response.ok) throw new Error(`/api/ps returned HTTP ${response.status}.`)
    const { models = [] } = await response.json()
    const loaded = models.find(item => item.name === configuration.model || item.model === configuration.model)
    if (!loaded) throw new Error(`${configuration.model} did not appear in /api/ps after preload.`)
    const record = {
      type: 'memory',
      at: new Date().toISOString(),
      model: configuration.model,
      contextTokens: configuration.contextTokens,
      loadedModelSizeBytes: loaded.size,
      gpuMemoryBytes: loaded.size_vram,
      loadedContextTokens: loaded.context_length,
      details: loaded.details,
      runner: loaded.runner,
    }
    if (loaded.context_length !== configuration.contextTokens) {
      record.warning = `Ollama loaded ${loaded.context_length} context tokens instead of ${configuration.contextTokens}.`
    }
    await appendFile(outputPath, `${JSON.stringify(record)}\n`)
    console.log(`${configuration.model} ctx=${configuration.contextTokens}: ${(loaded.size / 1024 ** 3).toFixed(2)} GiB, GPU ${(loaded.size_vram / 1024 ** 3).toFixed(2)} GiB`)
  }
} finally {
  await unload(previousModel).catch(error => console.error(`Model cleanup failed: ${error.message}`))
}

console.log(`Saved Ollama model memory snapshots to ${outputPath}.`)
