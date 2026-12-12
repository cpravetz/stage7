import { Tool } from '../types';
import logger from '../utils/logger';

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MCPToolCallResult {
  content: Array<{ type: string; text?: string; data?: string }>;
  isError?: boolean;
}

export interface MCPServerConfig {
  id: string;
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /**
   * Credential sources resolved through CredentialProvider at registration
   * time. Values substitute into `env`/`headers` via `${credentials.<key>}`
   * placeholders, so secret values never live in the config itself.
   */
  credentials?: MCPServerCredentialSource[];
}

/** One credential an MCP server needs, resolved executor-side before connect. */
export interface MCPServerCredentialSource {
  /** Name the resolved value is exposed under: `${credentials.<key>}`. */
  key: string;
  vaultSecretId?: string;
  envVar?: string;
}

/**
 * Substitute `${credentials.<key>}` placeholders in an MCP server's env and
 * header templates with resolved credential values.
 *
 * Pure so registration can fail loudly on an unresolvable placeholder before
 * any process spawns or request goes out — an MCP server that starts without
 * its token fails later with an auth error that hides the real cause.
 *
 * @returns the substituted maps, or `missing` naming the map and the
 *   unresolved credential key whose placeholder did not resolve.
 */
export function substituteMcpCredentials(
  templates: { env?: Record<string, string>; headers?: Record<string, string> },
  resolved: Record<string, string | undefined>,
): { env?: Record<string, string>; headers?: Record<string, string>; missing?: { map: 'env' | 'headers'; key: string } } {
  const substitute = (value: string): string =>
    value.replace(/\$\{credentials\.([A-Za-z0-9_-]+)\}/g, (match, key: string) => {
      const v = resolved[key];
      return v !== undefined && v !== '' ? v : match;
    });
  const walk = (map?: Record<string, string>): { out?: Record<string, string>; missingKey?: string } => {
    if (!map) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(map)) {
      const substituted = substitute(v);
      const unresolved = substituted.match(/\$\{credentials\.([A-Za-z0-9_-]+)\}/);
      if (unresolved) return { missingKey: unresolved[1] };
      out[k] = substituted;
    }
    return { out };
  };
  const env = walk(templates.env);
  if (env.missingKey) return { missing: { map: 'env', key: env.missingKey } };
  const headers = walk(templates.headers);
  if (headers.missingKey) return { missing: { map: 'headers', key: headers.missingKey } };
  return { env: env.out, headers: headers.out };
}

export class MCPClient {
  private config: MCPServerConfig;
  private process?: ReturnType<typeof import('child_process').spawn>;
  private initialized = false;
  private requestId = 0;
  private pendingRequests = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  private buffer = '';

  constructor(config: MCPServerConfig) {
    this.config = config;
  }

  async connect(): Promise<void> {
    if (!this.config.command) {
      throw new Error(`MCP server ${this.config.id} missing command configuration`);
    }

    const { spawn } = await import('child_process');
    this.process = spawn(this.config.command, this.config.args || [], {
      env: { ...process.env, ...this.config.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.process.stdout?.on('data', (data: Buffer) => {
      this.handleData(data.toString());
    });

    this.process.stderr?.on('data', (data: Buffer) => {
      console.error(`[mcp:${this.config.id}] ${data.toString()}`);
    });

    this.process.on('exit', (code) => {
      console.warn(`[mcp:${this.config.id}] process exited with code ${code}`);
      this.initialized = false;
    });

    await this.initialize();
  }

  async disconnect(): Promise<void> {
    if (this.process) {
      this.process.kill('SIGTERM');
      this.process = undefined;
      this.initialized = false;
    }
  }

  async listTools(): Promise<MCPTool[]> {
    if (!this.initialized) await this.connect();
    const response = await this.sendRequest('tools/list', {});
    return (response?.tools || []) as MCPTool[];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<MCPToolCallResult> {
    if (!this.initialized) await this.connect();
    const response = await this.sendRequest('tools/call', { name, arguments: args });
    return response as MCPToolCallResult;
  }

  async initialize(): Promise<void> {
    const response = await this.sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      clientInfo: { name: 'stage7-tool-executor', version: '1.0.0' },
    });

    if (response) {
      await this.sendRequest('notifications/initialized', {});
      this.initialized = true;
      logger.info({ serverId: this.config.id }, 'MCP server initialized');
    }
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.process?.stdin) {
        return reject(new Error(`MCP server ${this.config.id} not connected`));
      }

      const id = ++this.requestId;
      this.pendingRequests.set(id, { resolve, reject });

      const message = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      // Requests go to the child's stdin. Writing to `process.stdout` would
      // target the parent's read side of the stdout pipe, which silently
      // swallows the bytes (verified: a live stdio server never receives them).
      (this.process.stdin as any).write(message + '\n');
    });
  }

  private handleData(data: string): void {
    this.buffer += data;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.id && this.pendingRequests.has(message.id)) {
          const { resolve, reject } = this.pendingRequests.get(message.id)!;
          this.pendingRequests.delete(message.id);
          if (message.error) {
            reject(new Error(message.error.message || 'MCP request failed'));
          } else {
            resolve(message.result);
          }
        }
      } catch (err) {
        console.error(`[mcp:${this.config.id}] failed to parse message: ${line}`);
      }
    }
  }
}

export class MCPHTTPClient {
  private config: MCPServerConfig;

  constructor(config: MCPServerConfig) {
    this.config = config;
  }

  async listTools(): Promise<MCPTool[]> {
    if (!this.config.url) {
      throw new Error(`MCP HTTP server ${this.config.id} missing URL configuration`);
    }

    const response = await fetch(this.config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });

    if (!response.ok) {
      throw new Error(`MCP HTTP request failed: ${response.status}`);
    }

    const data = await response.json() as any;
    // Tolerate both response shapes: a strict JSON-RPC envelope
    // ({ result: { tools } }) and the raw shape the Stage7 mcp-runtime
    // HttpTransport returns directly ({ tools }).
    const tools = data?.result?.tools ?? data?.tools;
    return (tools || []) as MCPTool[];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<MCPToolCallResult> {
    if (!this.config.url) {
      throw new Error(`MCP HTTP server ${this.config.id} missing URL configuration`);
    }

    const response = await fetch(this.config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });

    if (!response.ok) {
      throw new Error(`MCP HTTP request failed: ${response.status}`);
    }

    return await response.json() as MCPToolCallResult;
  }
}
