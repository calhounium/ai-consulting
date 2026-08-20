# v0 Plan — x402-markdown

## Scope (v0, one tool only)
`extract_markdown`: fetch a public http(s) URL, return clean Markdown.
- **Input:** `{ "url": string }`
- **Output:** `{ url, title, contentType, markdown, chars, fetchedAt }`
- Deterministic, no JS rendering, 20s fetch timeout, 3MB input / 400k-char output caps,
  SSRF guard (private hosts blocked). Plain-text/JSON/XML URLs pass through as-is.
- **Price:** $0.005 USDC per *successful* call. Failures (bad URL, upstream 4xx/5xx,
  unsupported content) are free — never settled.

## Stack & free-tier justification
- **Cloudflare Workers** (TypeScript): free tier = 100k requests/day, global edge,
  zero cold-start pain. 10k paid calls/day fits with 10x headroom.
- **Zero runtime dependencies**: hand-rolled HTML→Markdown (`src/markdown.ts`),
  hand-rolled stateless MCP Streamable-HTTP JSON-RPC handler, x402 via plain
  `fetch` to a facilitator. Nothing to audit, nothing to break, instant deploys.
- Dev deps only: `wrangler`, `typescript`, `@cloudflare/workers-types`.

## Payment flow (x402, exact scheme)
- Unpaid → HTTP 402 with `{ x402Version: 1, accepts: [{ scheme: "exact",
  network, maxAmountRequired: "5000", asset: <USDC>, payTo: <wallet>, ... }] }`.
- Paid → client sends signed EIP-3009 authorization in `X-PAYMENT` (HTTP) or
  `_meta["x402/payment"]` (MCP). Worker → facilitator `/verify` → run tool →
  `/settle` only on success → `X-PAYMENT-RESPONSE` receipt.
- Default: **Base Sepolia** + free `x402.org/facilitator` (test loop).
  Mainnet: **Base** + Coinbase CDP facilitator (free, pays gas, lists the
  service in the x402 Bazaar). Wallet needs no funding to receive.

## Discovery
- `POST /mcp` — MCP server (initialize / tools/list / tools/call), advertises the
  paid tool with payment instructions in its description.
- `GET /.well-known/x402`, `GET /openapi.json`, `GET /llms.txt`, `GET /`.
- Mainnet CDP facilitator settlement ⇒ automatic x402 Bazaar listing.

## Hosting & deploy
`npm install && npx wrangler login && npm run deploy` after setting
`PAY_TO_ADDRESS` in `wrangler.toml`. No other infrastructure.

## Cost
$0/mo at 0, 1k, and 10k calls/day (free tier + facilitator-paid gas).
Gross revenue at 10k paid calls/day ≈ $50/day.

## Week-1 success metrics
1. **1 settled payment on Base mainnet** (the milestone that matters).
2. ≥10 unique payer addresses.
3. ≥95% success rate on paid calls; p50 end-to-end latency < 2s.
4. Listed and visible in the x402 Bazaar; MCP endpoint connects cleanly from
   Claude Code and Cursor.
