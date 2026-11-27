/** Reattaches only Session-profile streams; local/legacy requests keep their existing disconnect semantics. */
export async function openMessageStream(url: string, init: RequestInit): Promise<Response> {
  const first = await fetch(url, init)
  if (!first.ok || first.headers.get('X-A2A-Session') !== '1' || !first.body) return first

  let response = first
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let sequence = -1
  let cancelled = false
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (let attempt = 0; attempt <= 3; attempt++) {
          let terminal = false
          let buffer = ''
          const decoder = new TextDecoder()
          try {
            if (attempt > 0) {
              init.signal?.throwIfAborted()
              const headers = new Headers(init.headers)
              if (sequence >= 0) headers.set('Last-Event-ID', String(sequence))
              response = await fetch(url, { ...init, headers })
              if (!response.ok || response.headers.get('X-A2A-Session') !== '1') {
                throw new Error(`A2A reconnect failed: HTTP ${response.status}`)
              }
            }
            if (!response.body) throw new Error('Missing A2A stream')
            reader = response.body.getReader()
            while (!cancelled) {
              const { value, done } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
              let boundary: number
              while ((boundary = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, boundary)
                buffer = buffer.slice(boundary + 2)
                const lines = frame.split('\n')
                const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
                const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim()
                if (!data) {
                  controller.enqueue(encoder.encode(`${frame}\n\n`))
                  continue
                }
                const event = JSON.parse(data) as { type?: string; recoverable?: boolean }
                if (event.type === 'error' && event.recoverable) continue
                if (id !== undefined) {
                  const next = Number(id)
                  if (!Number.isSafeInteger(next) || next < 0) throw new Error('Invalid A2A event sequence')
                  if (next <= sequence) continue
                  sequence = next
                }
                terminal = event.type === 'done' || event.type === 'error'
                controller.enqueue(encoder.encode(`${frame}\n\n`))
                if (terminal) break
              }
              if (terminal) break
            }
            if (terminal || cancelled) break
            if (attempt === 3) throw new Error('A2A stream could not be resumed; inspect the existing Run before retrying')
          } catch (error) {
            if (cancelled || init.signal?.aborted || attempt === 3) throw error
          } finally {
            await reader?.cancel()
            reader = undefined
          }
          await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)))
        }
        if (!cancelled) controller.close()
      } catch (error) {
        if (!cancelled) controller.error(error)
      }
    },
    async cancel() {
      cancelled = true
      await reader?.cancel()
    },
  })
  return new Response(body, { status: first.status, statusText: first.statusText, headers: first.headers })
}
