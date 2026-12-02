import httpProxy from 'http-proxy';
import { isProduction, logger } from '@stage7/shared';

export class ServiceProxy {
  private proxies: Map<string, httpProxy> = new Map();

  registerProxy(serviceId: string, targetUrl: string): void {
    if (this.proxies.has(serviceId)) {
      this.removeProxy(serviceId);
    }

    const proxy = httpProxy.createProxyServer({
      target: targetUrl,
      changeOrigin: true,
    });

    proxy.on('error', (err: Error, req: any, res: any) => {
      logger.error({ serviceId, err: err.message }, 'Proxy error');
      if (res && !res.headersSent) {
        // OD-19 D4: no err.message in production — http-proxy messages embed
        // internal host:port (e.g. connect ECONNREFUSED 172.18.0.5:4100).
        res.status(502).json({
          error: 'Bad gateway',
          service: serviceId,
          ...(req?.id ? { requestId: req.id } : {}),
          ...(!isProduction() ? { details: err.message } : {}),
        });
      }
    });

    this.proxies.set(serviceId, proxy);
  }

  getProxy(serviceId: string): httpProxy | undefined {
    return this.proxies.get(serviceId);
  }

  removeProxy(serviceId: string): boolean {
    const proxy = this.proxies.get(serviceId);
    if (proxy) {
      proxy.close();
      return this.proxies.delete(serviceId);
    }
    return false;
  }
}
