# Example stdio MCP server

A zero-dependency Model Context Protocol server that speaks line-delimited
JSON-RPC 2.0 over stdio — the wire format stage7's `MCPClient`
(`services/tool-executor/src/services/MCPClient.ts`) speaks. Run it with plain
Node; nothing to install.

It declares one read-only tool, `echo`, which returns `Echo: <text>`.

## Run it

```bash
node server.js
```

## Use it from stage7

Point an MCP library source at it (this is what the live round-trip test does):

```bash
# .env
MCP_DISCOVERY_SOURCES=[{"id":"example","name":"Example stdio","transport":"local","tier":"curated","config":{"command":"node","args":["examples/mcp-stdio-server/server.js"]}}]
```

For execution, the tool executor also needs the server registered as a client
(`executor.registerMCPServer(...)` — see
`services/tool-executor/__tests__/mcp-live-roundtrip.test.ts` for the full
register → discover → integrate → execute walk-through).

The discovery pipeline (`MCPToolDiscovery`) spawns this script as a real child
process, vets its tools (`readOnlyHint` on a curated source classifies `echo`
as `read_only`), and the Executive integrates and grants it after approval.
