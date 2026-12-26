import { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket } from 'ws';
import { Client as SshClient, SFTPWrapper } from 'ssh2';
import { connectSsh, openBrowserSession } from './browserSession';

export async function sftpWebsocket(fastify: FastifyInstance) {
  fastify.get(
    '/ws/sftp/:connectionId',
    { websocket: true },
    async (socket: WebSocket, request: FastifyRequest) => {
      const session = openBrowserSession(fastify, socket, request, 'SFTP');
      if (!session) return;
      const { send } = session;
      // A failed file operation; unlike 'error' it doesn't end the session
      const opError = (message: string) => send({ type: 'opError', message });
      const transferError = (message: string) => send({ type: 'opError', transfer: true, message });

      // --- Open SSH + SFTP session ---
      const ssh = new SshClient();
      let sftp: SFTPWrapper | null = null;

      // Upload state
      let receivedBytes = 0;
      let uploadComplete = false; // the browser has sent everything
      let uploadStream: ReturnType<SFTPWrapper['createWriteStream']> | null = null;

      ssh.on('ready', () => {
        ssh.sftp((err, sftpSession) => {
          if (err) {
            session.fail(`The host does not offer SFTP: ${err.message}`);
            ssh.end();
            return;
          }

          sftp = sftpSession;

          // Resolve home directory and send ready
          sftp.realpath('.', (rpErr, home) => {
            send({ type: 'connected' });
            send({
              type: 'ready',
              home: rpErr ? '/' : home,
            });
          });
        });
      });

      // --- Handle incoming messages ---
      socket.on('message', (message: Buffer | string, isBinary: boolean) => {
        if (!sftp) return;

        // Binary frames → upload data
        if (isBinary) {
          if (uploadStream) {
            const buf = Buffer.isBuffer(message) ? message : Buffer.from(message as string);
            receivedBytes += buf.length;
            uploadStream.write(buf);
          }
          return;
        }

        // JSON commands
        let msg: any;
        try {
          msg = JSON.parse(message.toString());
        } catch {
          opError('Invalid JSON');
          return;
        }

        switch (msg.type) {
          case 'list': {
            const dirPath: string = msg.path || '/';
            sftp.readdir(dirPath, (err, list) => {
              if (err) {
                opError(err.message);
                return;
              }
              const entries = list
                .filter((item) => item.filename !== '.' && item.filename !== '..')
                .map((item) => ({
                  name: item.filename,
                  isDir: (item.attrs.mode! & 0o40000) !== 0,
                  size: item.attrs.size ?? 0,
                  modTime: (item.attrs.mtime ?? 0) * 1000,
                }))
                .sort((a, b) => {
                  // Directories first, then alphabetical
                  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
                  return a.name.localeCompare(b.name);
                });
              send({ type: 'entries', path: dirPath, entries });
            });
            break;
          }

          case 'download': {
            const filePath: string = msg.path;
            if (!filePath) {
              transferError('Missing path');
              return;
            }
            sftp.stat(filePath, (err, stats) => {
              if (err) {
                transferError(err.message);
                return;
              }
              const name = filePath.split('/').pop() || 'download';
              send({ type: 'downloadStart', name, size: stats.size });

              const rs = sftp!.createReadStream(filePath);
              rs.on('data', (chunk: Buffer) => {
                session.forward(chunk, rs);
              });
              rs.on('end', () => {
                send({ type: 'downloadEnd' });
              });
              rs.on('error', (readErr: Error) => {
                transferError(readErr.message);
              });
            });
            break;
          }

          case 'upload': {
            const upPath: string = msg.path;
            if (!upPath) {
              transferError('Missing path');
              return;
            }
            // @types/ssh2 doesn't know bytesWritten: what the host has confirmed
            const stream = sftp.createWriteStream(upPath) as ReturnType<SFTPWrapper['createWriteStream']> & {
              bytesWritten: number;
            };
            uploadStream = stream;
            receivedBytes = 0;
            uploadComplete = false;

            const progress = setInterval(() => {
              if (uploadStream === stream) send({ type: 'uploadProgress', bytes: stream.bytesWritten });
              else clearInterval(progress);
            }, 200);

            stream.on('error', (writeErr: Error) => {
              if (uploadStream !== stream) return;
              uploadStream = null;
              transferError(writeErr.message);
            });
            // ssh2 may also close without an 'error' when a write fails (e.g.
            // disk full), so only the byte count tells whether it worked.
            stream.on('close', () => {
              if (uploadStream !== stream) return;
              uploadStream = null;
              if (uploadComplete && stream.bytesWritten === receivedBytes) {
                send({ type: 'ok', upload: true, path: upPath.substring(0, upPath.lastIndexOf('/')) || '/' });
              } else {
                transferError('Upload failed: the host did not accept the whole file (disk full?)');
              }
            });
            break;
          }

          case 'uploadEnd': {
            uploadComplete = true;
            uploadStream?.end();
            break;
          }

          case 'mkdir': {
            const mkPath: string = msg.path;
            if (!mkPath) {
              opError('Missing path');
              return;
            }
            const mkParent = mkPath.substring(0, mkPath.lastIndexOf('/')) || '/';
            sftp.mkdir(mkPath, (err) => {
              if (err) {
                opError(err.message);
              } else {
                send({ type: 'ok', path: mkParent });
              }
            });
            break;
          }

          case 'delete': {
            const delPath: string = msg.path;
            if (!delPath) {
              opError('Missing path');
              return;
            }
            sftp.stat(delPath, (statErr, stats) => {
              if (statErr) {
                opError(statErr.message);
                return;
              }
              const isDir = (stats.mode! & 0o40000) !== 0;
              const delDir = delPath.substring(0, delPath.lastIndexOf('/')) || '/';
              const cb = (err: Error | null | undefined) => {
                if (err) {
                  opError(err.message);
                } else {
                  send({ type: 'ok', path: delDir });
                }
              };
              if (isDir) {
                sftp!.rmdir(delPath, cb);
              } else {
                sftp!.unlink(delPath, cb);
              }
            });
            break;
          }

          case 'rename': {
            const { oldPath, newPath } = msg;
            if (!oldPath || !newPath) {
              opError('Missing oldPath or newPath');
              return;
            }
            const renameDir = oldPath.substring(0, oldPath.lastIndexOf('/')) || '/';
            sftp.rename(oldPath, newPath, (err) => {
              if (err) {
                opError(err.message);
              } else {
                send({ type: 'ok', path: renameDir });
              }
            });
            break;
          }

          default:
            opError(`Unknown command: ${msg.type}`);
        }
      });

      socket.on('close', () => {
        if (uploadStream) {
          uploadStream.destroy();
          uploadStream = null;
        }
        ssh.end();
      });

      await connectSsh(fastify, session, ssh);
    }
  );
}
