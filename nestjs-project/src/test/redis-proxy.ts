import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplicationContext } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import queueConfig from '../config/queue.config';
import { QUEUES } from '../queue/queue.constants';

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

/**
 * Waits for the queues to reconnect. Closing an application before that leaves
 * retry timers behind, which keep Jest from exiting for a moment.
 */
export async function waitForQueues(
  app: Pick<INestApplicationContext, 'get'>,
): Promise<void> {
  for (const name of Object.values(QUEUES)) {
    const queue = app.get<Queue>(getQueueToken(name), { strict: false });
    const client = await queue.backend.client;
    while (client.status !== 'ready') {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
