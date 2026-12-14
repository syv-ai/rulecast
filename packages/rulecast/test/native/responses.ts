import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

export type ResponsesRequest = {
  input: Array<{ type: string; call_id?: string; output?: unknown; [key: string]: unknown }>
  tools: Array<{ type: string; name?: string; [key: string]: unknown }>
  [key: string]: unknown
}

export type ResponseItem = Record<string, unknown>

export async function responses(respond: (request: ResponsesRequest) => ResponseItem | Promise<ResponseItem>) {
  const requests: ResponsesRequest[] = []
  const failures: Error[] = []
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/responses")
        throw new Error(`Unexpected native endpoint: ${req.method} ${req.url}`)
      if (req.headers.authorization !== "Bearer synthetic-loopback-only") throw new Error("Expected synthetic key")
      let body = ""
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4_000_000) throw new Error("Native request exceeded limit")
      }
      const request = JSON.parse(body) as ResponsesRequest
      if (!request.input || !request.tools) throw new Error(`Unexpected Responses body: ${body}`)
      requests.push(request)
      const item = await respond(request)
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" })
      const event = (value: Record<string, unknown>) =>
        res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
      const id = `response_${requests.length}`
      event({ type: "response.created", response: { id } })
      event({ type: "response.output_item.done", item })
      event({
        type: "response.completed",
        response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
      })
      res.end()
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: String(error), type: "invalid_request_error" } }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    assertHealthy() {
      if (failures.length) throw new AggregateError(failures, "Loopback Responses protocol failed")
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    },
  }
}

export function message(text: string): ResponseItem {
  return { type: "message", role: "assistant", id: "smoke_message", content: [{ type: "output_text", text }] }
}

export function toolResult(request: ResponsesRequest, id: string) {
  return request.input.find((item) => item.call_id === id && item.type.endsWith("_output"))
}
