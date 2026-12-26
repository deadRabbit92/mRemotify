import { useCallback, useState, useRef } from 'react';
import { apiMe } from '../../api/client';
import { useStore } from '../../store';
import { Session } from '../../types';
import { LogEntry } from './ConnectionLog';

export type SessionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

/** Automatic reconnects after losing the server, waiting 1, 2, 4, 8, then 15 s (about 2 min in total). */
const MAX_RETRIES = 10;

/** The backend pings every 15 s; this much silence means the link is dead. */
const SILENCE_LIMIT_MS = 40_000;

interface SocketHandlers {
  onOpen?: () => void;
  onConnected?: () => void;
  onBinary: (data: ArrayBuffer) => void;
  /** JSON messages the hook doesn't handle itself */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onMessage?: (msg: any) => void;
}

/**
 * Connection state of a session tab: status, step-by-step log, detection of
 * dead links and automatic reconnects.
 *
 * Call `openSocket` in an effect that depends on it and on `attempt` — a
 * reconnect bumps `attempt` to run the effect again — and call the returned
 * `close` in the cleanup.
 */
export function useSessionSocket(session: Session) {
  const connectionId = session.connection.id;
  const token = useStore((s) => s.token) ?? '';
  const [status, setStatus] = useState<SessionStatus>('connecting');
  const [errorMsg, setErrorMsg] = useState('');
  const [log, setLog] = useState<LogEntry[]>([]);
  const [attempt, setAttempt] = useState(0);
  const retriesRef = useRef(0);

  const reconnect = useCallback(() => {
    retriesRef.current = 0;
    setAttempt((a) => a + 1);
  }, []);

  const openSocket = useCallback(
    (protocol: 'rdp' | 'ssh' | 'sftp', handlers: SocketHandlers, params: Record<string, string> = {}) => {
      const addLog = (level: LogEntry['level'], message: string) => {
        const time = new Date().toLocaleTimeString([], { hour12: false });
        setLog((entries) => [...entries.slice(-199), { time, level, message }]);
      };

      setStatus('connecting');
      setErrorMsg('');
      addLog('info', 'Opening connection to the mRemotify server');

      // In dev, Vite proxies /ws → backend. In prod, nginx proxies /ws → backend.
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const query = new URLSearchParams({ token, ...params });
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/${protocol}/${connectionId}?${query}`);
      ws.binaryType = 'arraybuffer';

      // Set once this attempt is over, so late events can't overwrite its outcome
      let done = false;
      let connectedAt = 0;
      let lastMessageAt = Date.now();
      let retryTimer: ReturnType<typeof setTimeout> | undefined;

      const stop = () => {
        done = true;
        clearInterval(watchdog);
        ws.close();
      };

      /** The server told us why it's over. Retrying is left to the user — a wrong
       *  password repeated automatically would lock the account. */
      const finish = (outcome: 'disconnected' | 'error', reason: string) => {
        if (done) return;
        stop();
        addLog(outcome === 'error' ? 'error' : 'info', reason || 'Session ended');
        setErrorMsg(reason);
        setStatus(outcome);
      };

      /** The link broke without an explanation (sleep, network, restart): try again. */
      const lost = (reason: string) => {
        if (done) return;
        if (connectedAt && Date.now() - connectedAt > 30_000) retriesRef.current = 0;
        if (retriesRef.current >= MAX_RETRIES) {
          finish('error', reason);
          return;
        }
        stop();
        const delay = Math.min(15, 2 ** retriesRef.current);
        retriesRef.current += 1;
        addLog('error', reason);
        addLog('info', `Reconnecting in ${delay} s (attempt ${retriesRef.current} of ${MAX_RETRIES})`);
        setStatus('connecting');
        retryTimer = setTimeout(() => setAttempt((a) => a + 1), delay * 1000);
      };

      // A dead link doesn't always close the socket (e.g. after the PC slept)
      const watchdog = setInterval(() => {
        if (Date.now() - lastMessageAt > SILENCE_LIMIT_MS) lost('The mRemotify server stopped responding');
      }, 5000);

      ws.onopen = () => {
        if (done) return;
        addLog('ok', 'Connected to the mRemotify server');
        handlers.onOpen?.();
      };

      ws.onmessage = (event) => {
        if (done) return;
        lastMessageAt = Date.now();
        if (event.data instanceof ArrayBuffer) {
          handlers.onBinary(event.data);
          return;
        }

        const msg = JSON.parse(event.data);
        switch (msg.type) {
          case 'ping':
            break;
          case 'log':
            addLog(msg.level, msg.message);
            break;
          case 'connected':
            connectedAt = Date.now();
            setStatus('connected');
            handlers.onConnected?.();
            break;
          case 'disconnected':
            finish('disconnected', '');
            break;
          case 'error':
            finish('error', msg.message || 'Unknown error');
            break;
          default:
            handlers.onMessage?.(msg);
        }
      };

      // onerror carries no details and is always followed by onclose
      ws.onclose = (e) => {
        if (e.code === 1008) {
          finish('error', 'The server rejected the login token — please sign in again');
          // Answers 401 if the token expired, which takes the user to the login page
          apiMe().catch(() => {});
          return;
        }
        lost(`Lost the connection to the mRemotify server (code ${e.code})`);
      };

      const close = () => {
        clearTimeout(retryTimer);
        stop();
      };
      return { ws, close };
    },
    [connectionId, token]
  );

  return { status, errorMsg, log, attempt, openSocket, reconnect };
}
