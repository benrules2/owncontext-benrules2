import { createServer, type IncomingMessage, type Server } from 'node:http';
import worker from '../index';
import type { Env } from '../env';

const MAX_BODY = 4 * 1024 * 1024;

async function body(incoming: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Runs the Worker in Node, listening on this machine only. `origin` is the address clients use, so it is taken from
 * configuration and never from the request. Any other Host is refused, which stops a web page from reaching the
 * server by pointing its own domain at this machine.
 */
export function serveWorker(env: Env, origin: string, port: number, adjust: (response: Response) => Response = response => response): Promise<Server> {
  const host = new URL(origin).host;
  const server = createServer(async (incoming, outgoing) => {
    try {
      if (incoming.headers.host !== host || !incoming.url?.startsWith('/')) { outgoing.writeHead(403).end(); return; }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
      const content = hasBody ? await body(incoming) : undefined;
      if (content === null) { outgoing.writeHead(413, { Connection: 'close' }).end(); return; }
      const request = new Request(origin + incoming.url, { method: incoming.method, headers, body: content as BodyInit | undefined });
      const context = { waitUntil(work: Promise<unknown>) { work.catch(() => console.error('Background work failed.')); }, passThroughOnException() {} };
      const response = adjust(await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, context as unknown as ExecutionContext));
      response.headers.forEach((value, name) => { if (name !== 'set-cookie') outgoing.setHeader(name, value); });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) outgoing.setHeader('Set-Cookie', cookies);
      outgoing.writeHead(response.status);
      if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) outgoing.write(chunk);
      outgoing.end();
    } catch {
      console.error('Request failed.');
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}
