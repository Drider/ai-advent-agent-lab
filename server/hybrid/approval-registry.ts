import { randomUUID } from 'node:crypto'
import type { RagSource } from '../../shared/rag'
import type { HybridFailureReason } from './policy'

export interface HybridCloudPayload {
  system: string
  prompt: string
}

interface PendingApproval {
  modelId: string
  requestText: string
  payload: HybridCloudPayload
  reason: HybridFailureReason[]
  sources: RagSource[]
  expiresAt: number
}

const pending = new Map<string, PendingApproval>()
const TTL_MS = 5 * 60_000
const MAX_PENDING = 100

function prune(now = Date.now()): void {
  for (const [id, item] of pending) if (item.expiresAt <= now) pending.delete(id)
  while (pending.size >= MAX_PENDING) {
    const oldest = pending.keys().next().value as string | undefined
    if (!oldest) return
    pending.delete(oldest)
  }
}

export function createHybridApproval(item: Omit<PendingApproval, 'expiresAt'>): string {
  prune()
  const id = randomUUID()
  pending.set(id, { ...item, expiresAt: Date.now() + TTL_MS })
  return id
}

export function consumeHybridApproval(id: string): PendingApproval | null {
  prune()
  const item = pending.get(id)
  if (!item) return null
  pending.delete(id)
  return item
}
