import { defineNitroPlugin } from 'nitropack/runtime'
import type { LocalChatRuntimeConfig } from '../local-chat/config'
import { resolveLocalChatConfig } from '../local-chat/config'
import { closeLocalChatDatabase, getLocalChatDatabase } from '../local-chat/db'
import { LocalChatServiceError } from '../local-chat/errors'
import { createLocalChatRepository } from '../local-chat/repository'
import { getLocalRequestRegistry } from '../local-chat/request-registry'

export default defineNitroPlugin((nitro) => {
  let databasePath: string
  try {
    const config = resolveLocalChatConfig(useRuntimeConfig() as LocalChatRuntimeConfig)
    databasePath = config.databasePath
    createLocalChatRepository(getLocalChatDatabase(databasePath)).recoverRunningRequests()
  } catch (error) {
    console.error('[local-chat] startup recovery unavailable', error instanceof Error ? error.message : String(error))
    return
  }

  nitro.hooks.hook('close', async () => {
    const shutdownError = new LocalChatServiceError('REQUEST_CANCELLED', 'The server is shutting down.', 503)
    await getLocalRequestRegistry().abortAll(shutdownError)
    closeLocalChatDatabase()
  })
})
