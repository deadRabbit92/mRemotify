import { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket } from 'ws';
import { Client as SshClient } from 'ssh2';
import { resolveCredentials } from '../utils/resolveCredentials';

interface JwtPayload {
  id: string;
  username: string;
}

/** How often we ping the browser. */
const HEARTBEAT_MS = 15_000;

/** The link is dead after this many pings without any sign of life. */
const MAX_MISSED_PINGS = 2;

/** Stop reading from the remote side while this much is still unsent to the browser. */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

const SSH_TIMEOUT_MS = 10_000;

/**
 * The browser side of an RDP, SSH or SFTP session: authentication, heartbeat
 * and the progress messages behind the connection log.
 *
 * Returns null (socket closed) if the token is invalid. This is synchronous so
 * callers can attach their own message/close handlers before anything awaits —
 * events arriving earlier would be lost.
 */
export function openBrowserSession(
  fastify: FastifyInstance,
  socket: WebSocket,
  request: FastifyRequest,
  label: string
) {
  const { token } = request.query as { token?: string };
  let userId: string;
  try {
    if (!token) throw new Error('No token');
    userId = fastify.jwt.verify<JwtPayload>(token).id;
  } catch {
    socket.close(1008, 'Unauthorized');
    return null;
  }

  // Ping frames let us detect a dead browser (sleep, network change). The
  // JSON ping lets the browser detect us: scripts can't see ping frames.
  // Messages count as well, since a pong can be stuck behind a large upload.
  let missed = 0;
  const seen = () => {
    missed = 0;
  };
  socket.on('pong', seen);
  socket.on('message', seen);
  const heartbeat = setInterval(() => {
    if (missed >= MAX_MISSED_PINGS) {
      fastify.log.info(`${label}: browser stopped responding`);
      socket.terminate();
      return;
    }
    missed += 1;
    socket.ping();
    send({ type: 'ping' });
  }, HEARTBEAT_MS);

  socket.on('close', () => {
    fastify.log.info(`${label}: browser WebSocket closed`);
    clearInterval(heartbeat);
  });
  socket.on('error', (err) => {
    fastify.log.warn({ err }, `${label}: browser WebSocket error`);
  });

  const isOpen = () => socket.readyState === WebSocket.OPEN;

  const send = (msg: object) => {
    if (isOpen()) socket.send(JSON.stringify(msg));
  };

  const log = (level: 'info' | 'ok' | 'error', message: string) => send({ type: 'log', level, message });

  /** End the session with a reason; the browser shows it and doesn't retry. */
  const fail = (message: string) => {
    send({ type: 'error', message });
    if (isOpen()) socket.close(1011);
  };

  /** End the session normally. */
  const end = () => {
    send({ type: 'disconnected' });
    if (isOpen()) socket.close();
  };

  /** Pass data on, holding the source back while the browser can't keep up.
   *  Otherwise it piles up here and delays our pings ever further. */
  const forward = (data: Buffer | string, source: { pause(): void; resume(): void }) => {
    if (!isOpen()) return;
    socket.send(data, () => {
      if (socket.bufferedAmount < MAX_BUFFERED_BYTES) source.resume();
    });
    if (socket.bufferedAmount >= MAX_BUFFERED_BYTES) source.pause();
  };

  /** Load the requested connection; on failure tells the browser and returns null. */
  const loadConnection = async () => {
    const { connectionId } = request.params as { connectionId: string };
    try {
      log('info', 'Loading connection settings');
      const conn = await fastify.prisma.connection.findFirst({
        where: { id: connectionId, userId },
        include: { profile: true },
      });
      if (!conn) {
        fail('Connection not found — it may have been deleted');
        return null;
      }

      // Fetch all user folders for profile inheritance resolution
      const allFolders = await fastify.prisma.folder.findMany({
        where: { userId },
        include: { sshProfile: true, rdpProfile: true },
      });
      return { conn, creds: resolveCredentials(conn, allFolders) };
    } catch (err) {
      fastify.log.error({ err }, `${label}: loading connection settings failed`);
      fail('Could not load the connection settings — see the backend log');
      return null;
    }
  };

  return { isOpen, send, log, fail, end, forward, loadConnection };
}

export type BrowserSession = NonNullable<ReturnType<typeof openBrowserSession>>;

/** Describe an ssh2 error in terms of the step it happened in. */
export function explainSshError(
  err: Error & { level?: string },
  target: string,
  stage: 'connecting' | 'login' | 'ready'
): string {
  if (err.level === 'client-authentication') {
    return 'Authentication failed — check username, password or private key';
  }
  if (stage === 'connecting') {
    return err.level === 'client-timeout'
      ? `Cannot reach ${target}: no answer within ${SSH_TIMEOUT_MS / 1000} seconds (host down or firewall)`
      : `Cannot reach ${target}: ${err.message}`;
  }
  return stage === 'login' ? `The SSH login failed: ${err.message}` : `Lost the connection to ${target}: ${err.message}`;
}

/** Load the connection and log `ssh` in, reporting each step to the browser.
 *  The caller continues in the client's 'ready' event. */
export async function connectSsh(fastify: FastifyInstance, session: BrowserSession, ssh: SshClient) {
  const loaded = await session.loadConnection();
  // The browser may have left while we were loading
  if (!loaded || !session.isOpen()) return;
  const { conn, creds } = loaded;

  const target = `${conn.host}:${conn.port}`;
  let stage: 'connecting' | 'login' | 'ready' = 'connecting';

  ssh.on('connect', () => {
    stage = 'login';
    session.log('ok', 'Host is reachable');
    const method = creds.privateKey ? 'private key' : creds.password ? 'password' : 'no password or key set';
    session.log('info', `Logging in as "${creds.username}" (${method})`);
  });
  ssh.on('ready', () => {
    stage = 'ready';
    session.log('ok', 'Logged in');
  });
  ssh.on('error', (err) => {
    fastify.log.error({ err }, 'SSH connection error');
    session.fail(explainSshError(err, target, stage));
  });
  ssh.on('close', () => session.end());

  session.log('info', `Connecting to ${target}`);
  try {
    ssh.connect({
      host: conn.host,
      port: conn.port,
      username: creds.username,
      ...(creds.privateKey ? { privateKey: creds.privateKey } : creds.password ? { password: creds.password } : {}),
      readyTimeout: SSH_TIMEOUT_MS,
      // Notice a host that vanished, and keep idle sessions alive through NAT
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
    });
    // Without this every SFTP read waits ~40 ms for a delayed ACK (1.5 MB/s at most)
    ssh.setNoDelay(true);
  } catch (err) {
    // Thrown for unusable settings, e.g. a private key that can't be parsed
    session.fail(`The connection settings are not usable: ${err instanceof Error ? err.message : err}`);
  }
}
