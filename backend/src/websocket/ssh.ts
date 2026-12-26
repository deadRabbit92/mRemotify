import { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket } from 'ws';
import { Client as SshClient } from 'ssh2';
import { connectSsh, openBrowserSession } from './browserSession';

interface ResizeMessage {
  type: 'resize';
  cols: number;
  rows: number;
}

export async function sshWebsocket(fastify: FastifyInstance) {
  fastify.get(
    '/ws/ssh/:connectionId',
    { websocket: true },
    async (socket: WebSocket, request: FastifyRequest) => {
      const session = openBrowserSession(fastify, socket, request, 'SSH');
      if (!session) return;

      // --- Open SSH session ---
      const ssh = new SshClient();

      // Queue messages received before the shell stream is ready
      let pendingMessages: { message: Buffer | string; isBinary: boolean }[] | null = [];

      // Register the WebSocket message handler immediately so no messages are lost
      socket.on('message', (message: Buffer | string, isBinary: boolean) => {
        if (pendingMessages !== null) {
          pendingMessages.push({ message, isBinary });
          return;
        }
        handleMessage(message, isBinary);
      });

      // Track initial terminal size from the first resize message
      let initialCols = 80;
      let initialRows = 24;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let shellStream: any = null;

      function handleMessage(message: Buffer | string, isBinary: boolean) {
        if (!shellStream || !shellStream.writable) return;

        if (isBinary) {
          shellStream.write(Buffer.isBuffer(message) ? message : Buffer.from(message as string));
        } else {
          try {
            const msg: ResizeMessage = JSON.parse(message.toString());
            if (msg.type === 'resize') {
              shellStream.setWindow(msg.rows || 24, msg.cols || 80, 0, 0);
            }
          } catch {
            shellStream.write(message.toString());
          }
        }
      }

      ssh.on('ready', () => {
        // Extract initial dimensions from any queued resize messages
        if (pendingMessages) {
          for (const pm of pendingMessages) {
            if (!pm.isBinary) {
              try {
                const msg = JSON.parse(pm.message.toString());
                if (msg.type === 'resize') {
                  initialCols = msg.cols || 80;
                  initialRows = msg.rows || 24;
                }
              } catch {
                // not JSON, ignore
              }
            }
          }
        }

        ssh.shell({ term: 'xterm-256color', cols: initialCols, rows: initialRows }, (err, stream) => {
          if (err) {
            session.fail(`The host refused to open a shell: ${err.message}`);
            ssh.end();
            return;
          }

          shellStream = stream;
          session.send({ type: 'connected' });

          // SSH stdout/stderr → WebSocket (binary frames)
          stream.on('data', (data: Buffer) => session.forward(data, stream));
          stream.stderr.on('data', (data: Buffer) => session.forward(data, stream.stderr));

          stream.on('close', () => {
            session.end();
            ssh.end();
          });

          // Replay every queued message, resizes included. The dimensions scanned
          // above only cover what had arrived by the time we called ssh.shell();
          // anything queued during the channel handshake still has to be applied,
          // or the PTY stays at a stale width while the client renders at the new
          // one — which silently mangles every wrapped line for the whole session.
          if (pendingMessages) {
            const queued = pendingMessages;
            pendingMessages = null;
            for (const pm of queued) {
              handleMessage(pm.message, pm.isBinary);
            }
          }

          socket.on('close', () => {
            stream.close();
            ssh.end();
          });
        });
      });

      socket.on('close', () => ssh.end());

      await connectSsh(fastify, session, ssh);
    }
  );
}
