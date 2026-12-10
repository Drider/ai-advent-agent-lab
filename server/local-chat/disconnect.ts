import type { H3Event } from 'h3'
import { LocalChatServiceError } from './errors'
import type { LocalRequestHandle } from './request-registry'

export function bindLocalResponseDisconnect(event: H3Event, handle: LocalRequestHandle): () => void {
  const response = event.node.res
  const onClose = () => {
    if (!response.writableFinished) {
      handle.abort(new LocalChatServiceError('REQUEST_CANCELLED', 'The client disconnected.', 499))
    }
    cleanup()
  }
  const cleanup = () => response.off('close', onClose)
  response.once('close', onClose)
  void handle.done.then(cleanup)
  return cleanup
}
