import { Application } from 'express';
import http from 'http';

export function listen(app: Application, registry: http.Server[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      registry.push(server);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Test server did not bind to a TCP address'));
        return;
      }
      resolve(`http://${address.address}:${address.port}`);
    });
    server.once('error', reject);
  });
}
