import { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket } from 'ws';
import { openBrowserSession } from './browserSession';

/** Requested desktop size from the query string; rdpd clamps later resizes itself. */
function parseSize(value: string | undefined, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

// ---------------------------------------------------------------------------
// RDP WebSocket handler — proxies between browser and rdpd
// ---------------------------------------------------------------------------

export async function rdpWebsocket(fastify: FastifyInstance) {
  fastify.get(
    '/ws/rdp/:connectionId',
    { websocket: true },
    async (socket: WebSocket, request: FastifyRequest) => {
      const query = request.query as { width?: string; height?: string };
      const session = openBrowserSession(fastify, socket, request, 'RDP');
      if (!session) return;
      const { log, fail } = session;

      // Everything below awaits, so the browser-side handlers go on first —
      // messages or a close arriving in the meantime would otherwise be lost,
      // and a lost close leaves an orphaned RDP session running.
      let rdpd: WebSocket | null = null;
      let queued: string[] | null = [];

      socket.on('message', (data: Buffer | string) => {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        if (queued) queued.push(text);
        else if (rdpd?.readyState === WebSocket.OPEN) rdpd.send(text);
      });

      socket.on('close', () => {
        rdpd?.resume(); // a paused socket never finishes closing
        rdpd?.close();
      });

      const loaded = await session.loadConnection();
      if (!loaded) return;
      const { conn, creds } = loaded;
      fastify.log.info({ host: conn.host, port: conn.port, user: creds.username }, 'RDP: connection settings loaded');

      // --- Connect to rdpd ---
      const rdpdUrl = process.env.RDPD_URL || 'ws://localhost:7777';
      log('info', 'Contacting the RDP service (rdpd)');
      try {
        rdpd = await new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(rdpdUrl, { handshakeTimeout: 10_000 });
          ws.once('open', () => resolve(ws));
          ws.once('error', reject);
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        fastify.log.warn({ err }, 'rdpd connect failed');
        fail(`The RDP service (rdpd) is not available: ${msg}`);
        return;
      }
      const upstream = rdpd;

      // --- rdpd → browser: binary (JPEG frames) and text (JSON control) ---
      upstream.on('message', (data: Buffer, isBinary: boolean) => {
        session.forward(isBinary ? data : data.toString('utf8'), upstream);
      });

      upstream.on('close', () => {
        fastify.log.info('RDP: rdpd connection closed');
        socket.close();
      });

      upstream.on('error', (err) => {
        fastify.log.warn({ err }, 'rdpd WebSocket error');
        fail(`Lost the RDP service (rdpd): ${err.message}`);
      });

      // The browser left while we were connecting
      if (!session.isOpen()) {
        upstream.close();
        return;
      }

      log('ok', 'RDP service is ready');
      upstream.send(
        JSON.stringify({
          type: 'connect',
          host: conn.host,
          port: conn.port,
          username: creds.username,
          password: creds.password,
          domain: creds.domain,
          width: parseSize(query.width, 320, 7680, 1280),
          height: parseSize(query.height, 200, 4320, 720),
          clipboard: creds.clipboardEnabled,
        })
      );
      for (const text of queued) upstream.send(text);
      queued = null;
    }
  );
}
