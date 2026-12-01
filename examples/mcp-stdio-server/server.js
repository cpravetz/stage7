#!/usr/bin/env node
/**
 * Example stdio MCP server for stage7.
 *
 * Speaks line-delimited JSON-RPC 2.0 over stdin/stdout — the same wire format
 * stage7's MCPClient (services/tool-executor/src/services/MCPClient.ts) uses.
 * Zero dependencies; run with plain `node server.js`.
 *
 * Declares one read-only tool, `echo`, so the MCP round trip
 * (register → discover → integrate → execute) has something real to call.
 *
 * Note on strictness: the MCP spec says notifications receive no response, but
 * stage7's client sends `notifications/initialized` as an awaited request, so
 * this server answers every message that carries an id.
 */

const SERVER_INFO = { name: 'stage7-example-stdio-mcp', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes the given text back to the caller. Useful for verifying a live MCP connection.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to echo back.' },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
];

function handleRequest(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
    case 'notifications/initialized':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments || {};
      if (name !== 'echo') {
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        };
      }
      const text = typeof args.text === 'string' ? args.text : JSON.stringify(args.text ?? null);
      return {
        content: [{ type: 'text', text: `Echo: ${text}` }],
        isError: false,
      };
    }
    default:
      return { code: -32601, message: `Method not supported: ${method}` };
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      process.stderr.write(`[stage7-example-stdio-mcp] unparseable message: ${trimmed.slice(0, 200)}\n`);
      continue;
    }
    const result = handleRequest(message.method, message.params);
    if (!message.id && message.id !== 0) continue; // notification without id: nothing to answer
    const response =
      result && typeof result.code === 'number'
        ? { jsonrpc: '2.0', id: message.id, error: result }
        : { jsonrpc: '2.0', id: message.id, result };
    process.stdout.write(JSON.stringify(response) + '\n');
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});

// Keep stderr for diagnostics; stdout is protocol-only.
process.stderr.write(`[stage7-example-stdio-mcp] listening on stdio (pid ${process.pid})\n`);
