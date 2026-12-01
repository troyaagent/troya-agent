# Installing the Troya Agent MCP server

Troya Agent reads Robinhood Chain (chain 4663) and Hyperliquid: Troya Gate (a simulated buy and sell back before any trade), Troya Check scores, prices, holders, wallets and the agent's hard limits. Read tools need no key and nothing to build.

## Option 1: npm (stdio), works in every MCP client

Add this to the MCP settings file (for Cline: `cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "troya": {
      "command": "npx",
      "args": ["-y", "@troyaagent/mcp"],
      "env": { "TROYA_BASE_URL": "https://troya.codes" }
    }
  }
}
```

Requirements: Node.js 18 or newer. Nothing else is installed or compiled.

## Option 2: remote (Streamable HTTP), no local process

```json
{
  "mcpServers": {
    "troya": { "type": "streamableHttp", "url": "https://troya.codes/mcp" }
  }
}
```

## Optional settings

- `TROYA_API_KEY`: a Troya API token (app: Agent → Wallet → API tokens). Only needed for the tools that prepare or execute trades, and to use a wallet's free Gate checks. Read tools work without it.
- `TROYA_LIVE=1`: lets `execute_intent` send for real. Without it every execution is a dry run.

## Check that it works

Call `robinhood_token` with `{"address": "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074"}`. It should return the $TROYA token with its price and pools. `tools/list` returns about 40 tools.
