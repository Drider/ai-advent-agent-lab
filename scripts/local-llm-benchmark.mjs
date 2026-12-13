import { appendFile, readFile } from 'node:fs/promises'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import { performance } from 'node:perf_hooks'

const execFile = promisify(execFileCallback)
const baseURL = (process.env.LOCAL_LLM_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/u, '')
const outputPath = process.argv.find(arg => arg.startsWith('--output='))?.slice('--output='.length)
  ?? 'docs/local-llm-research-results-2026-12-13.jsonl'
const roundsArg = process.argv.find(arg => arg.startsWith('--rounds='))?.slice('--rounds='.length)
const rounds = roundsArg === undefined ? 3 : Number(roundsArg)
const onlyConfigurationId = process.argv.find(arg => arg.startsWith('--only='))?.slice('--only='.length)
const validateOnly = process.argv.includes('--validate-only')
const pageSizePattern = /page size of (\d+) bytes/u

if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error('--rounds must be a positive integer.')

const questions = JSON.parse(await readFile('examples/local-llm-research-questions.json', 'utf8')).questions
const templates = {
  baseline: 'Ты отвечаешь только по найденным фрагментам. Ответь прямо на вопрос и поставь номер источника [1] после каждого утверждения. Добавь раздел «Цитаты» с одним или двумя короткими дословными фрагментами и их номерами. Если в источниках нет нужного факта, ответь «Не знаю по найденным фрагментам» и не придумывай ответ.',
  structured: 'Используй только найденные фрагменты. Сначала дай прямой ответ на вопрос. После него добавь раздел «Проверка»: приведи одну или две короткие дословные цитаты, подтверждающие ответ, и укажи номер источника [1] или [2]. Не приписывай источникам слова, которых в них нет. Если нужного факта нет во фрагментах, ответь «Не знаю по найденным фрагментам».',
  example: 'Используй только найденные фрагменты. Сначала дай прямой ответ на вопрос. После него добавь раздел «Проверка»: приведи одну или две короткие дословные цитаты, подтверждающие ответ, и укажи номер источника [1] или [2]. Не приписывай источникам слова, которых в них нет. Если нужного факта нет во фрагментах, ответь «Не знаю по найденным фрагментам».\n\nПример оформления:\nФрагмент [1]: «Файл settings.json хранит выбранную тему интерфейса.»\nВопрос: Где хранится выбранная тема?\nОтвет: Выбранная тема хранится в файле settings.json [1].\nПроверка: «Файл settings.json хранит выбранную тему интерфейса» [1].',
}

const configurations = [
  { id: '4b-q4-8k', model: 'qwen3.5:4b-q4_K_M', contextTokens: 8192, template: 'baseline' },
  { id: '4b-q8-8k', model: 'qwen3.5:4b-q8_0', contextTokens: 8192, template: 'baseline' },
  { id: '2b-q4-8k', model: 'qwen3.5:2b-q4_K_M', contextTokens: 8192, template: 'baseline' },
  { id: '2b-q8-8k', model: 'qwen3.5:2b-q8_0', contextTokens: 8192, template: 'baseline' },
  { id: '4b-q4-4k', model: 'qwen3.5:4b-q4_K_M', contextTokens: 4096, template: 'baseline' },
  { id: '4b-q4-16k', model: 'qwen3.5:4b-q4_K_M', contextTokens: 16384, template: 'baseline' },
  { id: '4b-q4-structured', model: 'qwen3.5:4b-q4_K_M', contextTokens: 8192, template: 'structured' },
  { id: '4b-q4-example', model: 'qwen3.5:4b-q4_K_M', contextTokens: 8192, template: 'example' },
]
const runConfigurations = onlyConfigurationId
  ? configurations.filter(configuration => configuration.id === onlyConfigurationId)
  : configurations

if (runConfigurations.length === 0) throw new Error(`Unknown configuration ID: ${onlyConfigurationId}`)

if (questions.length !== 10 || questions.some(question => question.sourceChunks.length === 0)) {
  throw new Error('The control set must contain ten questions with fixed evidence chunks.')
}

function renderQuestion(question) {
  const context = question.sourceChunks.map((chunk, index) => {
    const sourceId = index + 1
    return `[${sourceId}] ${chunk.source} (${chunk.chunkId})\n${chunk.text.trim()}`
  }).join('\n\n')
  return `Найденные фрагменты:\n${context}\n\nВопрос: ${question.question}`
}

function shuffled(items, seed) {
  const result = [...items]
  let state = seed >>> 0
  for (let i = result.length - 1; i > 0; i--) {
    state = (state * 1664525 + 1013904223) >>> 0
    const j = state % (i + 1)
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}

function seedFromString(value) {
  let state = 2166136261
  for (const character of value) state = Math.imul(state ^ character.charCodeAt(0), 16777619)
  return state >>> 0
}

function parseVmStat(output) {
  const pageSize = Number(output.match(pageSizePattern)?.[1])
  if (!pageSize) throw new Error('Could not read the page size from vm_stat.')
  const page = name => Number(output.match(new RegExp(`^${name}:\\s+([\\d.]+)`, 'mu'))?.[1] ?? 0)
  const usedPages = page('Pages active')
    + page('Pages speculative')
    + page('Pages wired down')
    + page('Pages occupied by compressor')
  return {
    usedBytes: usedPages * pageSize,
    freeBytes: page('Pages free') * pageSize,
    compressedBytes: page('Pages occupied by compressor') * pageSize,
  }
}

async function systemMemory() {
  const { stdout } = await execFile('vm_stat')
  return { ...parseVmStat(stdout), totalBytes: os.totalmem() }
}

async function post(path, body) {
  const response = await fetch(`${baseURL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}: ${await response.text()}`)
  return response
}

async function unload(model) {
  if (!model) return
  await post('/api/chat', { model, messages: [], stream: false, keep_alive: 0 })
  for (let i = 0; i < 30; i++) {
    const ps = await fetch(`${baseURL}/api/ps`)
    if (!ps.ok) throw new Error(`/api/ps returned HTTP ${ps.status}.`)
    const { models = [] } = await ps.json()
    if (!models.some(item => item.name === model || item.model === model)) return
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`Ollama did not unload ${model} within 30 seconds.`)
}

async function preload(configuration) {
  const response = await post('/api/chat', {
    model: configuration.model,
    messages: [],
    stream: false,
    keep_alive: '15m',
    think: false,
    options: { num_ctx: configuration.contextTokens },
  })
  return response.json()
}

async function readAnswer(configuration, question) {
  const started = performance.now()
  const response = await post('/api/chat', {
    model: configuration.model,
    messages: [
      { role: 'system', content: templates[configuration.template] },
      { role: 'user', content: renderQuestion(question) },
    ],
    stream: true,
    keep_alive: '15m',
    think: false,
    options: { temperature: 0, seed: 42, num_ctx: configuration.contextTokens, num_predict: 512 },
  })
  if (!response.body) throw new Error('Ollama returned an empty chat stream.')

  let buffer = ''
  let answer = ''
  let firstTokenAt
  let finalMetrics
  const decoder = new TextDecoder()
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      const item = JSON.parse(line)
      const content = item.message?.content ?? ''
      if (content) {
        firstTokenAt ??= performance.now()
        answer += content
      }
      if (item.error) throw new Error(item.error)
      if (item.done) finalMetrics = item
    }
  }
  if (buffer.trim()) {
    const item = JSON.parse(buffer)
    if (item.message?.content) {
      firstTokenAt ??= performance.now()
      answer += item.message.content
    }
    if (item.done) finalMetrics = item
  }
  if (!finalMetrics) throw new Error('Ollama stream ended without final timing metrics.')
  const completedAt = performance.now()
  const clientGenerationDurationMs = firstTokenAt === undefined ? null : completedAt - firstTokenAt
  const timingPartsMs = [finalMetrics.load_duration, finalMetrics.prompt_eval_duration, finalMetrics.eval_duration]
    .map(value => value / 1e6)
  const serverTimingGapMs = Math.abs(finalMetrics.total_duration / 1e6 - timingPartsMs.reduce((sum, value) => sum + value, 0))
  const ollamaTokensPerSecond = finalMetrics.eval_duration > 0
    ? finalMetrics.eval_count / (finalMetrics.eval_duration / 1e9)
    : null
  return {
    answer,
    ttftMs: firstTokenAt === undefined ? null : firstTokenAt - started,
    clientTotalDurationMs: completedAt - started,
    clientGenerationDurationMs,
    totalDurationMs: finalMetrics.total_duration / 1e6,
    loadDurationMs: finalMetrics.load_duration / 1e6,
    promptTokens: finalMetrics.prompt_eval_count,
    promptDurationMs: finalMetrics.prompt_eval_duration / 1e6,
    outputTokens: finalMetrics.eval_count,
    generationDurationMs: finalMetrics.eval_duration / 1e6,
    ollamaTokensPerSecond,
    serverTimingGapMs,
    timingMetricsConsistent: serverTimingGapMs <= Math.max(100, finalMetrics.total_duration / 1e7),
    tokensPerSecond: clientGenerationDurationMs > 0
      ? finalMetrics.eval_count / (clientGenerationDurationMs / 1000)
      : null,
  }
}

async function responseStream(configuration, question, onSample) {
  let busy = false
  let stopped = false
  let samplingError
  let pendingSample = Promise.resolve()
  const sample = () => {
    if (busy || stopped) return
    busy = true
    pendingSample = systemMemory().then(onSample).catch(error => { samplingError = error }).finally(() => { busy = false })
  }
  const sampler = setInterval(sample, 500)
  try {
    const metrics = await readAnswer(configuration, question)
    await pendingSample
    if (samplingError) throw samplingError
    onSample(await systemMemory())
    return metrics
  } finally {
    stopped = true
    clearInterval(sampler)
    await pendingSample
  }
}

if (validateOnly) {
  console.log(JSON.stringify({ questions: questions.length, configurations: runConfigurations.length, rounds, requests: questions.length * runConfigurations.length * rounds, models: [...new Set(runConfigurations.map(item => item.model))] }, null, 2))
  process.exit(0)
}

let existing = ''
try { existing = await readFile(outputPath, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error }
const rows = existing.split('\n').filter(Boolean).map(line => JSON.parse(line))
const manifestExists = rows.some(row => row.type === 'manifest')
const completed = new Set(rows.filter(row => row.type === 'answer').map(row => `${row.round}:${row.configurationId}:${row.questionId}`))
let previousModel

if (manifestExists && !existing.includes(`"rounds":${rounds}`)) {
  throw new Error(`Existing output ${outputPath} uses a different round count; choose another --output path.`)
}
if (!manifestExists) {
  const modelDetails = {}
  for (const model of [...new Set(configurations.map(item => item.model))]) {
    const response = await post('/api/show', { model })
    const details = await response.json()
    modelDetails[model] = { details: details.details }
  }
  const ollamaVersion = await execFile('ollama', ['--version']).then(result => result.stdout.trim()).catch(() => 'unknown')
  const manifest = {
    type: 'manifest',
    createdAt: new Date().toISOString(),
    host: { platform: process.platform, architecture: process.arch, totalMemoryBytes: os.totalmem(), cpu: os.cpus()[0]?.model, node: process.version },
    ollamaBaseURL: baseURL,
    ollamaVersion,
    modelDetails,
    method: { warmModel: true, temperature: 0, seed: 42, think: false, maxOutputTokens: 512, ramMetric: 'vm_stat active + speculative + wired + occupied-by-compressor pages; sampled every 500 ms after model load' },
    rounds,
    questions: questions.map(({ id, question }) => ({ id, question })),
    configurations,
    promptTemplates: templates,
  }
  await appendFile(outputPath, `${JSON.stringify(manifest)}\n`)
}

try {
  for (let round = 1; round <= rounds; round++) {
    const order = shuffled(runConfigurations, 90210 + round)
    for (const configuration of order) {
      const pending = shuffled(questions, seedFromString(`${round}:${configuration.id}`))
        .filter(question => !completed.has(`${round}:${configuration.id}:${question.id}`))
      if (pending.length === 0) continue

      await unload(previousModel)
      const baselineMemory = await systemMemory()
      let preloadMetrics
      try {
        preloadMetrics = await preload(configuration)
      } catch (error) {
        await appendFile(outputPath, `${JSON.stringify({ type: 'configuration-error', round, configurationId: configuration.id, model: configuration.model, at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error), baselineMemory })}\n`)
        throw error
      }
      previousModel = configuration.model
      const loadedMemory = await systemMemory()
      let peakMemory = loadedMemory
      let done = 0
      console.log(`Round ${round}/${rounds}: ${configuration.id} (${pending.length} questions)`)

      for (const question of pending) {
        try {
          const metrics = await responseStream(configuration, question, sample => {
            if (sample.usedBytes > peakMemory.usedBytes) peakMemory = sample
          })
          const record = {
            type: 'answer',
            round,
            configurationId: configuration.id,
            model: configuration.model,
            contextTokens: configuration.contextTokens,
            template: configuration.template,
            questionId: question.id,
            at: new Date().toISOString(),
            answer: metrics.answer,
            ...metrics,
            loadDurationModelMs: preloadMetrics.load_duration / 1e6,
            baselineSystemUsedBytes: baselineMemory.usedBytes,
            loadedSystemUsedBytes: loadedMemory.usedBytes,
            peakSystemUsedBytes: peakMemory.usedBytes,
            modelMemoryDeltaBytes: Math.max(0, peakMemory.usedBytes - baselineMemory.usedBytes),
            systemTotalMemoryBytes: peakMemory.totalBytes,
            peakCompressedBytes: peakMemory.compressedBytes,
          }
          await appendFile(outputPath, `${JSON.stringify(record)}\n`)
          completed.add(`${round}:${configuration.id}:${question.id}`)
          done++
          const warning = metrics.timingMetricsConsistent ? '' : `, Ollama timing mismatch ${metrics.serverTimingGapMs.toFixed(0)} ms`
          console.log(`  ${done}/${pending.length}: q${question.id}, ${metrics.tokensPerSecond?.toFixed(1) ?? '—'} tok/s, TTFT ${metrics.ttftMs?.toFixed(0) ?? '—'} ms${warning}`)
        } catch (error) {
          await appendFile(outputPath, `${JSON.stringify({ type: 'answer-error', round, configurationId: configuration.id, model: configuration.model, questionId: question.id, at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) })}\n`)
          throw error
        }
      }
    }
  }
} finally {
  await unload(previousModel).catch(error => console.error(`Model cleanup failed: ${error.message}`))
}

console.log(`Saved ${completed.size} answers to ${outputPath}.`)
