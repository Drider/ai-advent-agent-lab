import { LocalChatServiceError } from './errors'
import { LOCAL_CHAT_LIMITS } from './config'

export interface LocalRequestHandle {
  readonly sessionId: string
  readonly requestId: string
  readonly signal: AbortSignal
  readonly done: Promise<void>
  abort(reason?: unknown): void
  finish(): void
}

export interface LocalRequestRegistry {
  acquire(sessionId: string, requestId: string): { handle: LocalRequestHandle; cancelledBeforeStart: boolean }
  cancel(sessionId: string, requestId: string, reason: LocalChatServiceError): { active: LocalRequestHandle | null; pending: boolean }
  abortAll(reason: LocalChatServiceError): Promise<void>
  isActive(sessionId: string, requestId: string): boolean
}

function keyFor(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`
}

export function createLocalRequestRegistry(now: () => number = Date.now): LocalRequestRegistry {
  let active: LocalRequestHandle | null = null
  const cancellationIntents = new Map<string, number>()

  function pruneIntents(): void {
    const time = now()
    for (const [key, expiresAt] of cancellationIntents) {
      if (expiresAt <= time) cancellationIntents.delete(key)
    }
    while (cancellationIntents.size > LOCAL_CHAT_LIMITS.maxCancellationIntents) {
      const oldest = cancellationIntents.keys().next().value as string | undefined
      if (oldest === undefined) break
      cancellationIntents.delete(oldest)
    }
  }

  function acquire(sessionId: string, requestId: string): { handle: LocalRequestHandle; cancelledBeforeStart: boolean } {
    pruneIntents()
    if (active) throw new LocalChatServiceError('LOCAL_MODEL_BUSY', 'Another local model request is already running.', 409)

    const key = keyFor(sessionId, requestId)
    const cancelledBeforeStart = cancellationIntents.delete(key)
    const controller = new AbortController()
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const handle: LocalRequestHandle = {
      sessionId,
      requestId,
      signal: controller.signal,
      done,
      abort: (reason) => { if (!controller.signal.aborted) controller.abort(reason) },
      finish: () => {
        if (active === handle) active = null
        resolveDone()
      },
    }
    active = handle
    if (cancelledBeforeStart) handle.abort()
    return { handle, cancelledBeforeStart }
  }

  function cancel(sessionId: string, requestId: string, reason: LocalChatServiceError): { active: LocalRequestHandle | null; pending: boolean } {
    pruneIntents()
    if (active?.sessionId === sessionId && active.requestId === requestId) {
      active.abort(reason)
      return { active, pending: false }
    }
    const key = keyFor(sessionId, requestId)
    cancellationIntents.delete(key)
    cancellationIntents.set(key, now() + LOCAL_CHAT_LIMITS.cancellationIntentTtlMs)
    pruneIntents()
    return { active: null, pending: true }
  }

  async function abortAll(reason: LocalChatServiceError): Promise<void> {
    const current = active
    if (!current) return
    current.abort(reason)
    await current.done
  }

  return {
    acquire,
    cancel,
    abortAll,
    isActive: (sessionId, requestId) => active?.sessionId === sessionId && active.requestId === requestId,
  }
}

let singleton: LocalRequestRegistry | undefined

export function getLocalRequestRegistry(): LocalRequestRegistry {
  singleton ??= createLocalRequestRegistry()
  return singleton
}
