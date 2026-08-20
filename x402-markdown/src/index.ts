// x402-markdown: pay-per-use "URL -> clean markdown" service for AI agents.
// One Cloudflare Worker, zero runtime dependencies.
//
//   GET  /                  service info (free)
//   GET  /llms.txt          agent-readable description (free)
//   GET  /.well-known/x402  x402 payment discovery (free)
//   GET  /openapi.json      OpenAPI 3.1 spec (free)
//   GET|POST /extract       the tool over plain HTTP (paid, x402)
//   POST /mcp               MCP server, Streamable HTTP (tool call is paid, x402)

import { htmlToMarkdown } from "./markdown";

export interface Env {
  PAY_TO_ADDRESS: string;   // EVM address that receives USDC
  NETWORK: string;          // "base-sepolia" (test) or "base" (mainnet)
  PRICE_USD: string;        // e.g. "0.005"
  FACILITATOR_URL: string;  // e.g. "https://x402.org/facilitator"
  FACILITATOR_AUTH?: string; // optional Authorization header value for the facilitator
}

const SERVICE_NAME = "x402-markdown";
const SERVICE_VERSION = "0.1.0";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_FETCH_BYTES = 3_000_000;
const MAX_MARKDOWN_CHARS = 400_000;

const USDC: Record<string, { address: string; eip712: { name: string; version: string } }> = {
  "base":         { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", eip712: { name: "USD Coin", version: "2" } },
  "base-sepolia": { address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", eip712: { name: "USDC", version: "2" } },
};

// ---------------------------------------------------------------- x402 gate

function atomicPrice(env: Env): string {
  return String(Math.round(parseFloat(env.PRICE_USD || "0.005") * 1_000_000));
}

function paymentRequirements(env: Env, resource: string) {
  const network = env.NETWORK || "base-sepolia";
  const usdc = USDC[network] ?? USDC["base-sepolia"];
  return {
    scheme: "exact",
    network,
    maxAmountRequired: atomicPrice(env),
    resource,
    description: `Extract clean markdown from a URL ($${env.PRICE_USD || "0.005"} per successful call)`,
    mimeType: "application/json",
    payTo: env.PAY_TO_ADDRESS,
    maxTimeoutSeconds: 60,
    asset: usdc.address,
    extra: usdc.eip712,
  };
}

function paymentRequiredBody(env: Env, resource: string, error: string) {
  return { x402Version: 1, error, accepts: [paymentRequirements(env, resource)] };
}

function decodePayment(raw: unknown): any | null {
  if (raw && typeof raw === "object") return raw; // already-parsed (MCP _meta)
  if (typeof raw !== "string" || !raw) return null;
  try { return JSON.parse(atob(raw)); } catch { /* not base64 */ }
  try { return JSON.parse(raw); } catch { return null; }
}

async function callFacilitator(env: Env, path: "/verify" | "/settle", paymentPayload: any, requirements: any) {
  const url = (env.FACILITATOR_URL || "https://x402.org/facilitator").replace(/\/$/, "") + path;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(env.FACILITATOR_AUTH ? { authorization: env.FACILITATOR_AUTH } : {}),
    },
    body: JSON.stringify({ x402Version: 1, paymentPayload, paymentRequirements: requirements }),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`facilitator ${path} ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

interface PaidRun {
  ok: boolean;
  status: number;
  body: any;
  settlement?: any; // present when payment settled -> goes in X-PAYMENT-RESPONSE
}

// Verify payment, run the tool, settle only on success (failed calls are free).
async function runPaid(env: Env, resource: string, rawPayment: unknown, run: () => Promise<{ ok: boolean; status: number; body: any }>): Promise<PaidRun> {
  if (!env.PAY_TO_ADDRESS || /^0x0{40}$/i.test(env.PAY_TO_ADDRESS)) {
    return { ok: false, status: 503, body: { error: "Service not configured: PAY_TO_ADDRESS is unset." } };
  }
  const payload = decodePayment(rawPayment);
  if (!payload) {
    return { ok: false, status: 402, body: paymentRequiredBody(env, resource, "X-PAYMENT header (or _meta[\"x402/payment\"]) is required") };
  }
  const requirements = paymentRequirements(env, resource);
  let verify: any;
  try {
    verify = await callFacilitator(env, "/verify", payload, requirements);
  } catch (e: any) {
    return { ok: false, status: 502, body: { error: `Payment verification unavailable: ${e.message}` } };
  }
  if (!verify.isValid) {
    return { ok: false, status: 402, body: paymentRequiredBody(env, resource, `Payment invalid: ${verify.invalidReason ?? "unknown"}`) };
  }

  const result = await run();
  if (!result.ok) return { ...result }; // tool failed -> do not settle, no charge

  try {
    const settle = await callFacilitator(env, "/settle", payload, requirements);
    if (settle.success === false) {
      return { ok: false, status: 402, body: paymentRequiredBody(env, resource, `Settlement failed: ${settle.errorReason ?? "unknown"}`) };
    }
    return { ...result, settlement: settle };
  } catch (e: any) {
    return { ok: false, status: 502, body: { error: `Payment settlement failed: ${e.message}` } };
  }
}

// ---------------------------------------------------------------- core tool

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const [a, b] = h.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return true;
  }
  if (h === "[::1]" || h.startsWith("fd") || h.startsWith("fe80")) return true;
  return false;
}

async function extractTool(urlStr: string): Promise<{ ok: boolean; status: number; body: any }> {
  let target: URL;
  try { target = new URL(urlStr); } catch {
    return { ok: false, status: 400, body: { error: `Invalid URL: ${urlStr}` } };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { ok: false, status: 400, body: { error: "Only http(s) URLs are supported" } };
  }
  if (isBlockedHost(target.hostname)) {
    return { ok: false, status: 400, body: { error: "Host not allowed" } };
  }

  let res: Response;
  try {
    res = await fetch(target.toString(), {
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
      headers: {
        "user-agent": `${SERVICE_NAME}/${SERVICE_VERSION} (+markdown extractor for AI agents)`,
        "accept": "text/html,application/xhtml+xml,text/plain,text/markdown;q=0.9,*/*;q=0.5",
      },
    });
  } catch (e: any) {
    return { ok: false, status: 502, body: { error: `Fetch failed: ${e.message ?? e}` } };
  }
  if (!res.ok) {
    return { ok: false, status: 502, body: { error: `Upstream returned HTTP ${res.status}`, upstreamStatus: res.status } };
  }

  const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  let raw = await res.text();
  if (raw.length > MAX_FETCH_BYTES) raw = raw.slice(0, MAX_FETCH_BYTES);

  let title = "";
  let markdown: string;
  if (contentType.includes("html") || (!contentType && /<html|<body|<div|<p[\s>]/i.test(raw.slice(0, 2000)))) {
    const extracted = htmlToMarkdown(raw, res.url || target.toString());
    title = extracted.title;
    markdown = extracted.markdown;
  } else if (contentType.startsWith("text/") || contentType === "application/json" || contentType === "application/xml") {
    markdown = raw.trim();
  } else {
    return { ok: false, status: 415, body: { error: `Unsupported content type: ${contentType || "unknown"}` } };
  }
  if (markdown.length > MAX_MARKDOWN_CHARS) markdown = markdown.slice(0, MAX_MARKDOWN_CHARS) + "\n\n…[truncated]";
  if (!markdown) {
    return { ok: false, status: 422, body: { error: "No extractable text content found" } };
  }

  return {
    ok: true,
    status: 200,
    body: {
      url: res.url || target.toString(),
      title,
      contentType: contentType || "unknown",
      markdown,
      chars: markdown.length,
      fetchedAt: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------- MCP server

const TOOL_DEF = (env: Env) => ({
  name: "extract_markdown",
  title: "URL → clean Markdown",
  description:
    `Fetch a public web page and return its content as clean Markdown (title, headings, links, lists, code). ` +
    `PAID TOOL via x402: $${env.PRICE_USD || "0.005"} USDC on ${env.NETWORK || "base-sepolia"} per successful call; failed calls are free. ` +
    `Pass the signed x402 payment as the "x402/payment" key of the tool call's _meta (or as an X-PAYMENT header on the /mcp request). ` +
    `Calling without payment returns the x402 payment requirements to sign.`,
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "The http(s) URL to fetch and convert to markdown" },
    },
    required: ["url"],
  },
});

function rpcResult(id: any, result: any) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id: any, code: number, message: string) { return { jsonrpc: "2.0", id, error: { code, message } }; }

async function handleMcpMessage(msg: any, env: Env, request: Request, resource: string): Promise<any | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return rpcError(msg?.id ?? null, -32600, "Invalid Request");
  }
  const { id, method, params } = msg;
  if (typeof method !== "string") return rpcError(id ?? null, -32600, "Invalid Request");
  if (method.startsWith("notifications/")) return null;

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: typeof requested === "string" && requested < MCP_PROTOCOL_VERSION ? requested : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVICE_NAME, title: "URL → Markdown (x402 pay-per-use)", version: SERVICE_VERSION },
        instructions:
          `This server exposes one paid tool, extract_markdown ($${env.PRICE_USD || "0.005"} USDC via x402 on ${env.NETWORK || "base-sepolia"}). ` +
          `Call it without payment to receive x402 payment requirements, sign them with a wallet, then retry with the payment in _meta["x402/payment"].`,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: [TOOL_DEF(env)] });
    case "tools/call": {
      const name = params?.name;
      if (name !== "extract_markdown") return rpcError(id, -32602, `Unknown tool: ${name}`);
      const url = params?.arguments?.url;
      if (typeof url !== "string" || !url) {
        return rpcResult(id, { isError: true, content: [{ type: "text", text: "Missing required argument: url" }] });
      }
      const rawPayment = params?._meta?.["x402/payment"] ?? request.headers.get("X-PAYMENT");
      const paid = await runPaid(env, resource, rawPayment, () => extractTool(url));

      if (!paid.ok) {
        const isPaymentIssue = paid.status === 402;
        return rpcResult(id, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(paid.body, null, 2) }],
          ...(isPaymentIssue ? { _meta: { "x402/payment-required": paid.body } } : {}),
        });
      }
      return rpcResult(id, {
        content: [{ type: "text", text: paid.body.markdown }],
        structuredContent: paid.body,
        ...(paid.settlement ? { _meta: { "x402/payment-response": paid.settlement } } : {}),
      });
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcp(request: Request, env: Env, resource: string): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  let parsed: any;
  try { parsed = await request.json(); } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const responses = (await Promise.all(messages.map((m) => handleMcpMessage(m, env, request, resource)))).filter((r) => r !== null);
  if (responses.length === 0) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(parsed) ? responses : responses[0], 200);
}

// ---------------------------------------------------------------- discovery

function openapi(origin: string, env: Env) {
  return {
    openapi: "3.1.0",
    info: {
      title: SERVICE_NAME,
      version: SERVICE_VERSION,
      description: `URL → clean Markdown extraction for AI agents. Pay-per-use via x402: $${env.PRICE_USD || "0.005"} USDC on ${env.NETWORK || "base-sepolia"} per successful call. No API keys or accounts.`,
    },
    servers: [{ url: origin }],
    paths: {
      "/extract": {
        get: {
          operationId: "extractMarkdown",
          summary: "Fetch a URL and return clean markdown (x402 paid)",
          parameters: [{ name: "url", in: "query", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Extraction result",
              content: { "application/json": { schema: {
                type: "object",
                properties: { url: { type: "string" }, title: { type: "string" }, contentType: { type: "string" }, markdown: { type: "string" }, chars: { type: "integer" }, fetchedAt: { type: "string" } },
              } } },
            },
            "402": { description: "Payment required — body contains x402 payment requirements (x402Version, accepts[]). Sign and retry with X-PAYMENT header." },
          },
        },
        post: {
          operationId: "extractMarkdownPost",
          summary: "Fetch a URL and return clean markdown (x402 paid)",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } } } },
          responses: { "200": { description: "Extraction result" }, "402": { description: "x402 payment required" } },
        },
      },
    },
  };
}

function llmsTxt(origin: string, env: Env): string {
  return `# ${SERVICE_NAME}

URL → clean Markdown extraction for AI agents. Pay per use with the x402 protocol
(USDC on ${env.NETWORK || "base-sepolia"}, $${env.PRICE_USD || "0.005"} per successful call). No API keys, no accounts.

- MCP server (Streamable HTTP): POST ${origin}/mcp  — tool: extract_markdown
- HTTP endpoint: GET ${origin}/extract?url=<url>  (returns 402 + x402 requirements when unpaid)
- Payment discovery: ${origin}/.well-known/x402
- OpenAPI: ${origin}/openapi.json

Flow: call unpaid → receive HTTP 402 with x402 "accepts" requirements → sign an
EIP-3009 USDC authorization with your wallet → retry with X-PAYMENT header (or
MCP _meta["x402/payment"]). Failed extractions are never charged.
`;
}

// ---------------------------------------------------------------- http glue

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, X-PAYMENT, Mcp-Session-Id, MCP-Protocol-Version, Authorization",
  "access-control-expose-headers": "X-PAYMENT-RESPONSE",
};

function json(body: any, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json", ...CORS, ...extraHeaders },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    switch (url.pathname) {
      case "/":
        return json({
          name: SERVICE_NAME,
          version: SERVICE_VERSION,
          description: "URL → clean Markdown for AI agents. Pay per call with x402 (USDC). No API keys.",
          price: `$${env.PRICE_USD || "0.005"} per successful call`,
          network: env.NETWORK || "base-sepolia",
          endpoints: { mcp: `${origin}/mcp`, extract: `${origin}/extract?url=…`, x402: `${origin}/.well-known/x402`, openapi: `${origin}/openapi.json`, llms: `${origin}/llms.txt` },
        });
      case "/llms.txt":
        return new Response(llmsTxt(origin, env), { headers: { "content-type": "text/plain; charset=utf-8", ...CORS } });
      case "/.well-known/x402":
        return json({ x402Version: 1, accepts: [paymentRequirements(env, `${origin}/extract`)], mcp: `${origin}/mcp`, openapi: `${origin}/openapi.json` });
      case "/openapi.json":
        return json(openapi(origin, env));
      case "/mcp":
        return handleMcp(request, env, `${origin}/extract`);
      case "/extract": {
        let target = url.searchParams.get("url") || "";
        if (request.method === "POST") {
          const body: any = await request.json().catch(() => ({}));
          target = body?.url || target;
        }
        if (!target) return json({ error: "Missing 'url' (query param or JSON body)" }, 400);
        const paid = await runPaid(env, `${origin}/extract`, request.headers.get("X-PAYMENT"), () => extractTool(target));
        const headers: Record<string, string> = {};
        if (paid.settlement) headers["X-PAYMENT-RESPONSE"] = btoa(JSON.stringify(paid.settlement));
        return json(paid.body, paid.status, headers);
      }
      default:
        return json({ error: "Not found", see: `${origin}/` }, 404);
    }
  },
};
