import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import plugin from "./index"

process.env.LIGHTPANDA_BIN = `${import.meta.dir}/test/fixtures/lightpanda`

const tools: Info[] = []
await plugin.setup({
  tool: {
    async transform(callback: (editor: ToolEditor) => void) {
      callback({ add: (tool: Info) => void tools.push(tool) } as ToolEditor)
      return { async dispose() {} }
    },
  },
} as Plugin.Context)
const lightpanda = tools[0]!

test("registers the V2 lightpanda tool and permission action", () => {
  expect(plugin.id).toBe("opencode-lightpanda")
  expect(tools).toHaveLength(1)
  expect(lightpanda.name).toBe("lightpanda")
  expect(lightpanda.options?.permission).toBe("lightpanda")
  expect(lightpanda.options?.codemode).toBe(false)
  expect(lightpanda.input).toMatchObject({
    type: "object",
    required: ["url"],
    properties: {
      url: { type: "string", format: "uri", pattern: "^https?://" },
      format: { enum: ["markdown", "json", "semantic_tree"] },
      timeout: { exclusiveMinimum: 0, maximum: 120 },
    },
  })
})

test("constructs the command and returns V2 content and metadata", async () => {
  const result = await lightpanda.execute(
    { url: "https://example.test/command", format: "json", timeout: 2 },
    makeContext(),
  )

  if (typeof result.content !== "string") throw new Error("Expected text content")
  expect(JSON.parse(result.content)).toEqual([
    "fetch",
    "https://example.test/command",
    "--dump",
    "semantic_tree",
    "--json",
    "--wait-until",
    "networkalmostidle",
    "--terminate-ms",
    "2000",
    "--http-max-response-size",
    "5242880",
    "--block-private-networks",
    "--log-level",
    "error",
    "--log-filter",
    "note",
  ])
  expect(result.metadata).toEqual({
    backend: "lightpanda",
    format: "json",
    httpStatus: 200,
    url: "https://example.test/command",
    contentType: "text/plain",
  })
})

test("defaults to markdown and a 30-second timeout", async () => {
  const result = await lightpanda.execute({ url: "https://example.test/command" }, makeContext())
  if (typeof result.content !== "string") throw new Error("Expected text content")
  const args = JSON.parse(result.content) as string[]
  expect(args.slice(args.indexOf("--dump"), args.indexOf("--json"))).toEqual(["--dump", "markdown"])
  expect(args[args.indexOf("--terminate-ms") + 1]).toBe("30000")
})

test.each(["file:///etc/passwd", "not-a-url"])("rejects non-HTTP URLs: %s", (url) => {
  return expect(lightpanda.execute({ url }, makeContext())).rejects.toThrow("fully qualified HTTP or HTTPS URL")
})

test.each([
  ["rejects non-success HTTP statuses", "not-found", 1, "HTTP 404", false],
  ["rejects malformed JSON", "malformed", 1, "invalid JSON", false],
  ["rejects oversized output", "oversized", 1, "Response too large", false],
  ["times out the Lightpanda process", "slow", 0.01, "Request timed out after 0.01 seconds", false],
  ["aborts the Lightpanda process", "slow", 1, "Request aborted", true],
] as const)("%s", (_, path, timeout, error, abort) => {
  const request = lightpanda.execute(
    { url: `https://example.test/${path}`, timeout },
    makeContext(abort ? AbortSignal.timeout(10) : undefined),
  )
  return expect(request).rejects.toThrow(error)
})

test.each([
  ["tls-error", "TLS handshake failed (SslConnectError)."],
  ["dns-error", "DNS lookup failed (CouldntResolveHost)."],
] as const)("uses structured %s diagnostics instead of stderr", async (path, message) => {
  await expect(lightpanda.execute({ url: `https://example.test/${path}` }, makeContext())).rejects.toThrow(
    `Lightpanda could not fetch https://example.test/${path}:\n${message} No HTTP response received.`,
  )
})

test("falls back to a bounded stderr excerpt when failure JSON is invalid", async () => {
  const error = await lightpanda.execute({ url: "https://example.test/bad-failure-json" }, makeContext()).catch(
    (error: Error) => error,
  )
  if (!(error instanceof Error)) throw new Error("Expected fetch to fail")
  expect(error.message).toStartWith("Lightpanda could not fetch https://example.test/bad-failure-json:\nraw failure ")
  expect(error.message.length).toBeLessThan(400)
  expect(error.message).not.toContain("startup notice")
})

test("reports the exit status when neither JSON nor stderr has a diagnostic", () => {
  return expect(lightpanda.execute({ url: "https://example.test/empty-failure" }, makeContext())).rejects.toThrow(
    "Lightpanda could not fetch https://example.test/empty-failure:\nLightpanda exited with status 1",
  )
})

test("uses Lightpanda for rendered and raw WebFetch results and keeps the native fallback", async () => {
  const permissions: { action: string; resources: readonly string[] }[] = []
  const nativeCalls: unknown[] = []
  let deniedAction: string | undefined
  const webfetch: Info = {
    name: "webfetch",
    description: "Native WebFetch",
    input: { type: "object" },
    async execute(input) {
      nativeCalls.push(input)
      return { content: "native" }
    },
  }
  await plugin.setup({
    options: { webfetch: true },
    permission: {
      async assert(request: (typeof permissions)[number]) {
        permissions.push(request)
        if (request.action === deniedAction) throw new Error("permission denied")
      },
    },
    tool: {
      async transform(callback: (editor: ToolEditor) => void) {
        callback({
          add() {},
          update(id, update) {
            expect(id).toBe("webfetch")
            update(webfetch)
          },
          list: () => [],
          get: () => undefined,
          namespace() {},
          remove() {},
        })
        return { async dispose() {} }
      },
    },
  } as unknown as Plugin.Context)

  const url = "https://example.test/webfetch"
  expect(await webfetch.execute({ url: `${url}#heading` }, makeContext())).toMatchObject({
    content: "fixture content",
    output: { contentType: "text/html", output: "fixture content" },
    metadata: { backend: "lightpanda" },
  })
  expect(permissions.map(({ action, resources }) => ({ action, resources }))).toEqual([
    { action: "webfetch", resources: [url] },
    { action: "lightpanda", resources: ["*"] },
  ])
  expect(nativeCalls).toHaveLength(0)

  expect(await webfetch.execute({ url, format: "text" }, makeContext())).toMatchObject({
    content: "raw fixture content",
    metadata: { backend: "lightpanda", format: "text" },
  })
  expect(await webfetch.execute({ url: "https://example.test/raw-json" }, makeContext())).toMatchObject({
    content: '{"raw":true}',
    metadata: { backend: "lightpanda", contentType: "application/json" },
  })
  expect(await webfetch.execute({ url: "https://example.test/image.png" }, makeContext())).toMatchObject({
    content: [{ type: "file", mime: "image/png", uri: "data:image/png;base64,aW1hZ2U=" }],
    output: { contentType: "image/png" },
  })
  expect(nativeCalls).toHaveLength(0)

  const failedUrl = "https://example.test/tls-error"
  expect(await webfetch.execute({ url: failedUrl, timeout: 5 }, makeContext())).toEqual({ content: "native" })
  expect(nativeCalls[0]).toMatchObject({ url: failedUrl })
  expect((nativeCalls[0] as { timeout: number }).timeout).toBeLessThan(5)

  deniedAction = "lightpanda"
  await expect(webfetch.execute({ url }, makeContext())).rejects.toThrow("permission denied")
  expect(nativeCalls).toHaveLength(1)
})

function makeContext(signal = new AbortController().signal): ToolContext {
  return {
    sessionID: "test" as ToolContext["sessionID"],
    messageID: "test" as ToolContext["messageID"],
    agent: "test" as ToolContext["agent"],
    id: "test" as ToolContext["id"],
    signal,
    async progress() {},
    tool: {
      call() { throw new Error("Unexpected nested tool call") },
    },
  }
}
