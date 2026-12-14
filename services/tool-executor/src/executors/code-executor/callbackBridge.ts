import http from 'http';
import { randomUUID } from 'crypto';

/** A loopback HTTP bridge the sandbox calls back into for nested tool execution. */
export interface CallbackBridge {
  url: string;
  close: () => Promise<void>;
}

export function createCallbackBridge(
  callback: (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>
): Promise<{ url: string; close: () => Promise<void> }> {
  const token = randomUUID();
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== `/${token}`) {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      try {
        const { toolId, input } = JSON.parse(body);
        const result = await callback(toolId, input);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: String(e) }));
      }
    });
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      (resolve as any)({
        url: `http://127.0.0.1:${port}/${token}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
