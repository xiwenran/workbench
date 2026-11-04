import http from 'node:http';
import type { Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';

export function youtubeTunnelTarget(authority: string | undefined) {
  const host = /^([a-z0-9.-]+):443$/.exec(authority ?? '')?.[1];
  if (!host || !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) return null;
  if (host === 'www.youtube.com' || host === 'youtubei.googleapis.com' ||
      host.endsWith('.googlevideo.com') || host.endsWith('.ytimg.com')) return host + ':443';
  return null;
}

/** 子进程只连接本次的回环入口。每条隧道逐一校验目标，并转发到研究出口。 */
export async function openYoutubeProxy(maxBytes: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const nonce = randomBytes(24).toString('hex');
  const authorization = 'Basic ' + Buffer.from('workbench:' + nonce).toString('base64');
  const clients = new Set<Socket>();
  let bytes = 0, exceeded = false, rejected = false;
  const server = http.createServer({ maxHeaderSize: 4096 }, (_request, response) => {
    response.writeHead(405, { Connection: 'close' }).end();
  });
  server.maxConnections = 16;
  server.on('connection', socket => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => clients.delete(socket));
  });
  const close = () => {
    signal.removeEventListener('abort', close);
    for (const socket of clients) socket.destroy();
    server.close();
  };
  server.on('connect', (request, client, head) => {
    const target = youtubeTunnelTarget(request.url);
    if (signal.aborted || exceeded || !target || head.length || request.headers['proxy-authorization'] !== authorization) {
      if (!target && request.headers['proxy-authorization'] === authorization) rejected = true;
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const tunnel = http.request({ host: '127.0.0.1', port: 17897, method: 'CONNECT', path: target,
      agent: false, headers: { Host: target } });
    tunnel.setTimeout(30_000, () => tunnel.destroy());
    client.once('close', () => tunnel.destroy());
    tunnel.on('error', () => client.destroy());
    tunnel.on('connect', (response, upstream, rest) => {
      if (response.statusCode !== 200 || rest.length || client.destroyed) {
        upstream.destroy();
        client.destroy();
        return;
      }
      upstream.setTimeout(90_000, () => upstream.destroy());
      upstream.once('error', () => client.destroy());
      upstream.once('close', () => client.destroy());
      client.once('close', () => upstream.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const budget = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            exceeded = true;
            close();
            callback();
          } else callback(null, chunk);
        }
      });
      client.pipe(upstream).pipe(budget).pipe(client);
    });
    tunnel.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { close(); throw new Error('无法建立 YouTube 研究连接'); }
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) { close(); signal.throwIfAborted(); }
  return { port: address.port, url: `http://workbench:${nonce}@127.0.0.1:${address.port}`, close,
    get exceeded() { return exceeded; }, get rejected() { return rejected; } };
}
