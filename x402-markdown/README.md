# x402-markdown — pay-per-use URL → Markdown for AI agents

One paid tool: **`extract_markdown`** — fetch a public URL, return clean Markdown.
Agents discover it via MCP, pay **$0.005 USDC per successful call** via the
[x402 protocol](https://www.x402.org/) — no API keys, no accounts, no subscriptions.
Failed extractions are never charged.

- **Runtime:** one Cloudflare Worker, **zero runtime npm dependencies** (free tier: 100k req/day)
- **Payments:** x402 `exact` scheme, USDC on Base (testnet default: Base Sepolia)
- **Files that matter:** `src/index.ts` (routing + x402 gate + MCP server) and `src/markdown.ts` (HTML→MD)

## Endpoints

| Path | What |
|---|---|
| `POST /mcp` | MCP server (Streamable HTTP) — tool `extract_markdown` |
| `GET/POST /extract` | Same tool over plain HTTP (`?url=` or JSON `{"url": ...}`) |
| `GET /.well-known/x402` | x402 payment requirements (discovery) |
| `GET /openapi.json` | OpenAPI 3.1 spec |
| `GET /llms.txt`, `GET /` | Human/agent-readable service info |

## Deploy (≈5 minutes)

```bash
cd x402-markdown
npm install
npx wrangler login                 # free Cloudflare account
# put YOUR wallet address in wrangler.toml -> PAY_TO_ADDRESS, then:
npm run deploy
```

You get `https://x402-markdown.<your-subdomain>.workers.dev`. That's it — the
service returns 503 until `PAY_TO_ADDRESS` is a real address, so set it first.

### Receiving wallet

Any EVM address you control works (Coinbase Wallet, MetaMask, a fresh
`cast wallet new` address…). **It needs no funding** — payers sign EIP-3009 USDC
authorizations and the facilitator submits the transaction and pays gas. USDC
just shows up at your address on Base. Keep the private key safe; the Worker
never sees it (it only knows the public address).

### Going to mainnet (real money)

The defaults use **Base Sepolia** (test USDC, free facilitator at
`https://x402.org/facilitator`) so you can verify the full loop end-to-end.
To charge real USDC, change `wrangler.toml`:

```toml
NETWORK = "base"
FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402"
```

and set the facilitator auth secret (free [CDP](https://portal.cdp.coinbase.com/) account → API key):

```bash
npx wrangler secret put FACILITATOR_AUTH   # e.g. "Bearer <token per CDP x402 docs>"
```

Using Coinbase's facilitator also gets you **listed in the x402 Bazaar**
(their discovery index), which is where wallet-enabled agents shop for tools.
Any other x402 facilitator that supports Base works too — the Worker only
needs `POST /verify` and `POST /settle`.

## How agents pay (the x402 loop)

1. Agent calls the tool with no payment → **HTTP 402** (or an MCP tool result
   with `_meta["x402/payment-required"]`) containing `accepts[]`:
   scheme `exact`, network, `maxAmountRequired: "5000"` (0.005 USDC, 6 decimals),
   `payTo`, USDC `asset` address.
2. Agent's wallet signs an EIP-3009 `transferWithAuthorization` for that amount.
3. Agent retries with the base64 payment in the **`X-PAYMENT` header**
   (HTTP) or **`_meta["x402/payment"]`** (MCP tools/call).
4. Worker verifies with the facilitator, runs the extraction, **settles only on
   success**, and returns the result plus `X-PAYMENT-RESPONSE` /
   `_meta["x402/payment-response"]` with the settlement receipt.

## Testing

```bash
npm test          # converter unit tests (no network, no deps)
npm run dev       # local server on :8787
curl "http://localhost:8787/extract?url=https://example.com"   # -> 402 + x402 requirements
```

Paid end-to-end test with the open-source x402 client (any wallet with Base
Sepolia test USDC — fund it free at Circle's faucet, faucet.circle.com):

```bash
npm install x402-fetch viem
```

```ts
import { wrapFetchWithPayment } from "x402-fetch";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount("0x<test-wallet-private-key>");
const fetchWithPay = wrapFetchWithPayment(fetch, account);
const res = await fetchWithPay("https://<your-worker>.workers.dev/extract?url=https://example.com");
console.log(await res.json()); // { url, title, markdown, ... } — and 0.005 USDC lands in PAY_TO_ADDRESS
```

## Plugging into an MCP client

```json
{
  "mcpServers": {
    "markdown-extract": {
      "type": "http",
      "url": "https://<your-worker>.workers.dev/mcp"
    }
  }
}
```

Works with any Streamable-HTTP MCP client (Claude Code, Cursor, etc.). Clients
without a wallet can still connect, list the tool, and receive the payment
requirements; wallet-enabled agents (e.g. via x402 wallet extensions or
Coinbase AgentKit) complete the payment automatically.

## Costs

| Volume | Cloudflare | Facilitator/gas | Your cost |
|---|---|---|---|
| 0 calls/day | free tier | — | $0 |
| 1k calls/day | free tier (~3k req/day incl. discovery) | facilitator-paid | $0 |
| 10k calls/day | free tier (100k req/day cap) | facilitator-paid | $0 |

Revenue at 10k paid calls/day ≈ **$50/day** gross. First bottleneck is the
free tier's 10ms CPU limit — fine for this workload — then the $5/mo paid tier
buys 10M req/month.
