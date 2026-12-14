import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

export type Request = {
  messages?: Array<{ role: string; content?: unknown; tool_call_id?: string }>
  tools?: unknown[]
  [key: string]: unknown
}
export type Reply = { text: string } | { tool: string; args: Record<string, unknown>; id: string }

export async function backend(respond: (request: Request) => Reply | Promise<Reply>) {
  const requests: Request[] = []
  const failures: Error[] = []
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions")
        throw new Error(`Unexpected native endpoint: ${req.method} ${req.url}`)
      if (req.headers.authorization !== "Bearer synthetic-loopback-only") throw new Error("Expected synthetic key")
      let body = ""
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4_000_000) throw new Error("Native request exceeded limit")
      }
      const request = JSON.parse(body) as Request
      requests.push(request)
      const reply = await respond(request)
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" })
      const chunk = (delta: unknown, finish: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "chatcmpl-native-smoke", object: "chat.completion.chunk", created: 1, model: "smoke", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        )
      chunk({ role: "assistant", content: "" })
      if ("tool" in reply) {
        chunk({
          tool_calls: [
            {
              index: 0,
              id: reply.id,
              type: "function",
              function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
            },
          ],
        })
        chunk({}, "tool_calls")
      } else {
        chunk({ content: reply.text })
        chunk({}, "stop")
      }
      res.end("data: [DONE]\n\n")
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
      if (failures.length) throw new AggregateError(failures, "Loopback native protocol failed")
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    },
  }
}

export function result(request: Request, id: string) {
  return request.messages?.find((message) => message.role === "tool" && message.tool_call_id === id)
}
