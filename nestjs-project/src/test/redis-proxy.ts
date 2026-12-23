import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import queueConfig from '../config/queue.config';

/** Forwards to the real Redis, and can be taken down without affecting it. */
export async function startRedisProxy(): Promise<{
  port: number;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}> {
  const { host, port } = queueConfig();
  const sockets = new Set<Socket>();
  const server = createServer((inbound) => {
    const outbound = connect(port, host);
    for (const socket of [inbound, outbound]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        inbound.destroy();
        outbound.destroy();
      });
    }
    inbound.pipe(outbound).pipe(inbound);
  });
  const listen = (listenPort: number) =>
    new Promise<void>((resolve) =>
      server.listen(listenPort, '127.0.0.1', resolve),
    );

  await listen(0);
  const proxyPort = (server.address() as AddressInfo).port;
  return {
    port: proxyPort,
    start: () => listen(proxyPort),
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        sockets.forEach((socket) => socket.destroy());
      }),
  };
}
