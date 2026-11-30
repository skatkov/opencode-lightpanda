import { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024
const MAX_TIMEOUT_SECONDS = 120
const PROCESS_GRACE_MS = 1_000
const MAX_ERROR_EXCERPT = 300
const WEBFETCH_DEFAULT_TIMEOUT_SECONDS = 30
const WEBFETCH_BROWSER_TIMEOUT_SECONDS = 3
const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"]

const responseSchema = z.object({
  url: z.string(),
  http_status: z.number(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
  content: z.string(),
})

const failureSchema = z.object({
  error: z.string().trim().min(1),
  http_status: z.number().optional(),
})

type FetchInput = { url: string; format?: "markdown" | "json" | "semantic_tree"; timeout?: number }
type WebFetchInput = { url: string; format?: "markdown" | "text" | "html"; timeout?: number }

export default Plugin.define({
  id: "opencode-lightpanda",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "lightpanda",
        description: `Fetch a URL with Lightpanda browser to extract content as markdown or json.
For web searches, use html.duckduckgo.com instead of Google because Google blocks Lightpanda due to browser fingerprinting.`,
        input: {
          type: "object",
          properties: {
            url: {
              type: "string",
              format: "uri",
              pattern: "^https?://",
              description: "The fully qualified HTTP or HTTPS URL to fetch",
            },
            format: {
              type: "string",
              enum: ["markdown", "json", "semantic_tree"],
              description: "The output format. Defaults to markdown.",
            },
            timeout: {
              type: "number",
              exclusiveMinimum: 0,
              maximum: MAX_TIMEOUT_SECONDS,
              description: "Timeout in seconds (max 120)",
            },
          },
          required: ["url"],
          additionalProperties: false,
        },
        options: { permission: "lightpanda", codemode: false },
        execute: fetchPage,
      })

      if (ctx.options?.webfetch !== true || typeof ctx.permission?.assert !== "function") return
      editor.update("webfetch", (tool) => {
        const nativeFetch = tool.execute
        tool.execute = async (input, context) => {
          const { url: rawUrl, format = "markdown", timeout = WEBFETCH_DEFAULT_TIMEOUT_SECONDS } = input as WebFetchInput
          const browserTimeout = Math.min(WEBFETCH_BROWSER_TIMEOUT_SECONDS, timeout / 2 - PROCESS_GRACE_MS / 1000)
          if (browserTimeout <= 0) return nativeFetch(input, context)

          const url = rawUrl.split("#")[0]!
          if (!URL.canParse(url)) return nativeFetch(input, context)
          const parsed = new URL(url)
          if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
            return nativeFetch(input, context)
          }

          const invocation = {
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool" as const, messageID: context.messageID, id: context.id },
            metadata: { url, format, timeout },
          }
          await ctx.permission.assert({
            ...invocation,
            action: "webfetch",
            resources: [url],
            save: [parsed.origin, `${parsed.origin}/*`],
          })
          // Browser navigation and subresources require separate approval from the requested URL.
          await ctx.permission.assert({ ...invocation, action: "lightpanda", resources: ["*"], save: ["*"] })
          context.signal.throwIfAborted()

          const started = performance.now()
          const browserSignal = AbortSignal.any([
            context.signal,
            AbortSignal.timeout(Math.ceil(browserTimeout * 1000) + PROCESS_GRACE_MS),
          ])
          try {
            if (format === "markdown") {
              const result = await fetchPage({ url, timeout: browserTimeout }, { ...context, signal: browserSignal })
              const { contentType } = result.metadata
              if (["text/html", "application/xhtml+xml", "text/markdown", "text/x-markdown"].includes(mimeType(contentType))) {
                return { ...result, output: { contentType, output: result.content } }
              }
            }
            return await fetchRaw(url, format, browserSignal)
          } catch {
            // Retry with the native executor when the browser cannot fetch the page.
          }

          context.signal.throwIfAborted()
          const remaining = timeout - (performance.now() - started) / 1000
          if (remaining <= 0) throw new Error("Request timed out")
          return nativeFetch({ ...(input as WebFetchInput), timeout: remaining }, context)
        }
      })
    })
  },
})

async function fetchPage(input: unknown, context: ToolContext) {
  const { format = "markdown", timeout = 30 } = input as FetchInput
  let url: string
  try {
    const parsed = new URL((input as FetchInput).url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Unsupported protocol")
    url = parsed.href
  } catch {
    throw new Error("URL must be a fully qualified HTTP or HTTPS URL")
  }
  const timeoutMs = Math.ceil(timeout * 1000)
  const dump = format === "json" ? "semantic_tree" : format

  const timeoutSignal = AbortSignal.timeout(timeoutMs + PROCESS_GRACE_MS)
  const signal = AbortSignal.any([context.signal, timeoutSignal])
  const args = [
    "fetch",
    url,
    "--dump",
    dump,
    "--json",
    "--wait-until",
    "networkalmostidle",
    "--terminate-ms",
    timeoutMs.toString(),
  ]
  try {
    const result = await runLightpanda(args, url, signal)
    return { ...result, metadata: { ...result.metadata, format } }
  } finally {
    if (context.signal.aborted) throw new Error("Request aborted")
    if (timeoutSignal.aborted) throw new Error(`Request timed out after ${timeout} seconds`)
  }
}

async function runLightpanda(args: string[], url: string, signal: AbortSignal, stdin?: Blob) {
  const binary = process.env.LIGHTPANDA_BIN || Bun.which("lightpanda")
  if (!binary) {
    throw new Error("Lightpanda is not installed or is not on PATH. Set LIGHTPANDA_BIN to its executable path.")
  }
  signal.throwIfAborted()
  const command = [
    binary,
    ...args,
    "--http-max-response-size",
    MAX_RESPONSE_SIZE.toString(),
    "--block-private-networks",
    "--log-level",
    "error",
    "--log-filter",
    "note",
  ]
  const child = Bun.spawn(command, {
    stdin: stdin ?? "ignore",
    stderr: "pipe",
    signal,
    env: {
      ...process.env,
      LIGHTPANDA_DISABLE_TELEMETRY: process.env.LIGHTPANDA_DISABLE_TELEMETRY ?? "true",
    },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    (child.stdout as typeof child.stdout & { text(): Promise<string> }).text(),
    (child.stderr as typeof child.stderr & { text(): Promise<string> }).text(),
    child.exited,
  ])
  signal.throwIfAborted()
  if (Buffer.byteLength(stdout) > MAX_RESPONSE_SIZE) {
    throw new Error("Response too large (exceeds 5MB limit)")
  }
  if (exitCode !== 0) {
    const failure = parseFailure(stdout)
    const code = failure?.error.replace(/\s+/g, " ").slice(0, MAX_ERROR_EXCERPT)
    const label = code === "SslConnectError" ? "TLS handshake failed" : code === "CouldntResolveHost" ? "DNS lookup failed" : "Fetch failed"
    const detail = failure
      ? `${label} (${code}).${failure.http_status === 0 ? " No HTTP response received." : ""}`
      : stderr.trim().replace(/\s+/g, " ").slice(0, MAX_ERROR_EXCERPT) || `Lightpanda exited with status ${exitCode}`
    throw new Error(`Lightpanda could not fetch ${url}:\n${detail}`)
  }

  const response = parseResponse(stdout)
  if (response.http_status < 200 || response.http_status >= 300) {
    throw new Error(`Request failed with HTTP ${response.http_status}`)
  }

  const contentType = response.headers.find((header) => header.name.toLowerCase() === "content-type")?.value ?? ""
  return {
    content: response.content,
    metadata: { backend: "lightpanda", httpStatus: response.http_status, url: response.url, contentType },
  }
}

function mimeType(contentType: string) {
  return contentType.split(";", 1)[0]!.trim().toLowerCase()
}

async function fetchRaw(url: string, format: NonNullable<WebFetchInput["format"]>, signal: AbortSignal) {
  signal.throwIfAborted()
  // Fetch from a fresh, inert page so arbitrary response scripts cannot run or receive credentials.
  const pageScript = `(async () => {
    const response = await fetch(${JSON.stringify(url)}, { credentials: "omit" });
    const contentType = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
    const image = ${JSON.stringify(IMAGE_MIMES)}.includes(contentType);
    let content = "";
    if (response.ok) {
      if (image) {
        content = new Uint8Array(await response.arrayBuffer()).toBase64();
      } else {
        content = await response.text();
        if (${format === "text"} && contentType === "text/html") {
          const document = new DOMParser().parseFromString(content, "text/html");
          for (const element of document.querySelectorAll("script,style,noscript,iframe,object,embed")) element.remove();
          content = document.documentElement.textContent.trim();
        }
      }
    }
    return {
      url: response.url,
      http_status: response.status,
      headers: [{ name: "content-type", value: response.headers.get("content-type") || "" }],
      content,
    };
  })()`
  const script = `const page = new Page();
    await page.goto("data:text/html,");
    return JSON.parse(await page.evaluate(${JSON.stringify(pageScript)}));`
  const result = await runLightpanda(["run", "-", "--disable-features", "cors"], url, signal, new Blob([script]))
  const metadata = { ...result.metadata, format }
  const { contentType } = metadata
  const mime = mimeType(contentType)
  if (IMAGE_MIMES.includes(mime)) {
    const output = `Fetched ${mime} image.`
    return {
      content: [{ type: "file" as const, mime, uri: `data:${mime};base64,${result.content}` }],
      output: { contentType, output },
      metadata,
    }
  }

  if (mime && !mime.startsWith("text/") && !mime.endsWith("+json") && !mime.endsWith("+xml") &&
      !["application/json", "application/xml", "application/javascript", "application/x-javascript"].includes(mime)) {
    throw new Error(`Unsupported fetched file content type: ${mime}`)
  }
  return { content: result.content, output: { contentType, output: result.content }, metadata }
}

function parseResponse(output: string) {
  let response
  try {
    response = responseSchema.safeParse(JSON.parse(output))
  } catch {
    throw new Error("Lightpanda returned invalid JSON")
  }

  if (!response.success) throw new Error("Lightpanda returned an unexpected response")
  return response.data
}

function parseFailure(output: string) {
  try {
    const response = failureSchema.safeParse(JSON.parse(output))
    return response.success ? response.data : undefined
  } catch {
    return undefined
  }
}
