import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { MCPTransport, MCPTransportCloseOptions, MCPTransportSendOptions } from '@ai-sdk/mcp'
import type { JSONRPCMessage } from '@ai-sdk/mcp'

export interface ManagedStdioTransport extends MCPTransport {
  readonly pid: number | null
}

export function createStdioTransport(
  config: StdioServerParameters,
  closeTimeoutMs = 5_000,
): ManagedStdioTransport {
  const childTransport = new StdioClientTransport(config)
  let onclose: (() => void) | undefined
  let onerror: ((error: Error) => void) | undefined
  let onmessage: ((message: JSONRPCMessage) => void) | undefined
  let processExited = false
  let processStarted = false
  let resolveExit!: () => void
  const processExit = new Promise<void>(resolve => { resolveExit = resolve })
  let closePromise: Promise<void> | undefined

  childTransport.onclose = () => {
    processExited = true
    resolveExit()
    onclose?.()
  }
  childTransport.onerror = error => onerror?.(error)
  childTransport.onmessage = message => onmessage?.(message as JSONRPCMessage)

  const transport: ManagedStdioTransport = {
    supportsProtocolVersionDiscovery: true,
    waitsForProtocolVersionDiscovery: true,
    get pid() { return childTransport.pid },
    start: () => {
      processStarted = true
      return childTransport.start()
    },
    send: (message: JSONRPCMessage, _options?: MCPTransportSendOptions) => childTransport.send(message as never),
    close: (options?: MCPTransportCloseOptions) => {
      closePromise ??= (async () => {
        const pid = childTransport.pid
        const deadline = Date.now() + closeTimeoutMs
        if (!processStarted) {
          await childTransport.close()
          processExited = true
          resolveExit()
          return
        }
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        let removeAbortListener: (() => void) | undefined
        const closeResult = await Promise.race([
          childTransport.close().then(() => 'closed' as const),
          new Promise<'timeout'>(resolve => {
            closeTimer = setTimeout(() => resolve('timeout'), closeTimeoutMs)
          }),
          ...(options?.signal ? [new Promise<'aborted'>(resolve => {
            const onAbort = () => resolve('aborted')
            if (options.signal!.aborted) resolve('aborted')
            else {
              options.signal!.addEventListener('abort', onAbort, { once: true })
              removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort)
            }
          })] : []),
        ])
        removeAbortListener?.()
        if (closeTimer !== undefined) clearTimeout(closeTimer)

        if ((closeResult === 'timeout' || closeResult === 'aborted') && pid !== null && !processExited) {
          try { process.kill(pid, 'SIGKILL') } catch { /* The process may already have exited. */ }
        }

        if (!processExited) {
          const remainingMs = Math.max(0, deadline - Date.now())
          let exitTimer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            processExit,
            new Promise<void>(resolve => { exitTimer = setTimeout(resolve, remainingMs) }),
          ])
          if (exitTimer !== undefined) clearTimeout(exitTimer)
        }

        if (!processExited) throw new Error(`MCP stdio process did not exit within ${closeTimeoutMs} ms`)
      })()
      return closePromise
    },
    get onclose() { return onclose },
    set onclose(handler) { onclose = handler },
    get onerror() { return onerror },
    set onerror(handler) { onerror = handler },
    get onmessage() { return onmessage },
    set onmessage(handler) { onmessage = handler },
  }
  return transport
}
