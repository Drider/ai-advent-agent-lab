// Imported into the isolated, real Nuxt server worker by the evaluation runner.
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.HYBRID_EVAL_AUDIT_DIR
if (!directory) throw new Error('HYBRID_EVAL_AUDIT_DIR is required')
const upstream = new URL(process.env.LLM_BASE_URL)
const originalFetch = globalThis.fetch
const pending = new Set()
const record = value => appendFileSync(join(directory, 'network.jsonl'), `${JSON.stringify(value)}\n`, { mode: 0o600 })

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  const current = JSON.parse(readFileSync(join(directory, 'active-case.json'), 'utf8'))
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  const rawBody = typeof init?.body === 'string' ? init.body : null
  let requestBody = null
  if (rawBody) { try { requestBody = JSON.parse(rawBody) } catch {} }
  const event = {
    caseId: current.id, startedAt: new Date().toISOString(),
    destination: local ? 'loopback' : 'cloud',
    url: `${url.origin}${url.pathname}`, method: init?.method ?? 'GET',
    requestBody,
  }
  if (!local && (current.private || url.origin !== upstream.origin
      || /ivan\.test@example\.com|DemoOnly_4821|demo_user|Иван Тестов|Полярис|\+7 900 000-00-00/iu.test(rawBody ?? ''))) {
    record({ ...event, event: 'blocked-before-network', reason: current.private ? 'private-case' : 'unexpected-destination-or-private-marker' })
    throw new Error('Evaluation guard blocked an unauthorized external request')
  }
  // Persist the attempt before connecting; never log Authorization headers.
  record({ ...event, event: 'request' })
  let response
  try { response = await originalFetch(input, init) } catch (error) {
    record({ caseId: current.id, event: 'transport-error', url: event.url, error: error.message })
    throw error
  }
  // Capture alongside the live stream, preserving the application's streaming behavior.
  const capture = response.clone().text().then(text => {
    let responseBody
    try { responseBody = JSON.parse(text) } catch {
      const rows = text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
      responseBody = { lastRow: rows.at(-1), rowCount: rows.length }
    }
    record({ caseId: current.id, event: 'response', url: event.url, status: response.status, responseBody })
  }).catch(error => record({ caseId: current.id, event: 'capture-error', url: event.url, error: error.message }))
  pending.add(capture)
  capture.finally(() => pending.delete(capture))
  return response
}

// Ensure audit writes are complete before the parent advances to another case.
const { parentPort } = await import('node:worker_threads')
parentPort?.on('message', async message => {
  if (message?.event === 'audit-flush') {
    await Promise.allSettled([...pending])
    parentPort.postMessage({ event: 'audit-flushed', id: message.id })
  }
})
