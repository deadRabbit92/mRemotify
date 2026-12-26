import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Table, Breadcrumb, Button, Space, Upload, Input, Modal, message, Tooltip } from 'antd';
import {
  FolderOutlined,
  FileOutlined,
  DownloadOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderAddOutlined,
  UploadOutlined,
  ReloadOutlined,
  HomeOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { Session } from '../../types';
import { humanSize } from './humanSize';
import { SessionStatus } from './SessionStatus';
import { Transfer, TransferPopup } from './TransferPopup';
import { useSessionSocket } from './useSessionSocket';

interface Props {
  session: Session;
}

interface FileEntry {
  name: string;
  isDir: boolean;
  size: number;
  modTime: number;
}

function formatDate(ms: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString();
}

function joinPath(base: string, name: string): string {
  if (base === '/') return '/' + name;
  return base + '/' + name;
}

function parentPath(path: string): string {
  if (path === '/') return '/';
  const parts = path.split('/').filter(Boolean);
  parts.pop();
  return '/' + parts.join('/');
}

function pathSegments(path: string): { name: string; path: string }[] {
  const parts = path.split('/').filter(Boolean);
  const segments: { name: string; path: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    segments.push({
      name: parts[i],
      path: '/' + parts.slice(0, i + 1).join('/'),
    });
  }
  return segments;
}

export const SftpTab: React.FC<Props> = ({ session }) => {
  const socket = useSessionSocket(session);
  const { status, attempt, openSocket } = socket;
  const wsRef = useRef<WebSocket | null>(null);
  const [currentPath, setCurrentPath] = useState('/');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);

  // Go to the home directory once; a reconnect returns to where the user was
  const visitedHomeRef = useRef(false);

  // Keep a ref to currentPath so WebSocket handlers always see the latest value
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  // The running transfer. One at a time: chunks don't say which file they belong to.
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const transferRef = useRef<Transfer | null>(null);
  const chunksRef = useRef<ArrayBuffer[]>([]);

  const startTransfer = (kind: Transfer['kind'], name: string, size: number) => {
    transferRef.current = { kind, name, size, done: 0, startedAt: Date.now() };
    chunksRef.current = [];
    setTransfer(transferRef.current);
  };
  const endTransfer = useCallback(() => {
    transferRef.current = null;
    chunksRef.current = [];
    setTransfer(null);
  }, []);

  // New folder state
  const [mkdirModalOpen, setMkdirModalOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');

  // Rename state
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [renameEntry, setRenameEntry] = useState<FileEntry | null>(null);
  const [renameName, setRenameName] = useState('');

  const sendJson = useCallback((msg: object) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  const listDir = useCallback(
    (path: string) => {
      setLoading(true);
      sendJson({ type: 'list', path });
    },
    [sendJson]
  );

  const navigateTo = useCallback(
    (path: string) => {
      setCurrentPath(path);
      listDir(path);
    },
    [listDir]
  );

  // WebSocket lifecycle
  useEffect(() => {
    const onMessage = (msg: any) => {
      switch (msg.type) {
        case 'ready':
          if (!visitedHomeRef.current) {
            visitedHomeRef.current = true;
            currentPathRef.current = msg.home || '/';
            setCurrentPath(currentPathRef.current);
          }
          listDir(currentPathRef.current);
          break;

        case 'entries': {
          const serverEntries: FileEntry[] = msg.entries || [];
          if (msg.path !== '/') {
            serverEntries.unshift({ name: '..', isDir: true, size: 0, modTime: 0 });
          }
          setEntries(serverEntries);
          currentPathRef.current = msg.path;
          setCurrentPath(msg.path);
          setLoading(false);
          break;
        }

        case 'downloadStart':
          // More accurate than the listing, which may be old or a symlink
          if (transferRef.current) transferRef.current.size = msg.size;
          break;

        case 'uploadProgress':
          if (transferRef.current) transferRef.current.done = msg.bytes;
          break;

        case 'downloadEnd': {
          const dl = transferRef.current;
          if (dl) {
            const blob = new Blob(chunksRef.current);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = dl.name;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            endTransfer();
          }
          break;
        }

        case 'ok': {
          if (msg.upload) {
            endTransfer();
            message.success('Upload complete');
          }
          // Refresh the listing. Server sends path in 'ok'; fall back to ref if absent.
          const refreshPath = msg.path || currentPathRef.current;
          currentPathRef.current = refreshPath;
          setCurrentPath(refreshPath);
          listDir(refreshPath);
          break;
        }

        case 'opError':
          setLoading(false);
          if (msg.transfer) endTransfer();
          message.error(msg.message || 'SFTP error');
          break;
      }
    };

    const { ws, close } = openSocket('sftp', {
      onBinary: (data) => {
        if (!transferRef.current) return;
        chunksRef.current.push(data);
        transferRef.current.done += data.byteLength;
      },
      onMessage,
    });
    wsRef.current = ws;

    return () => {
      close();
      wsRef.current = null;
    };
  }, [openSocket, attempt, listDir, endTransfer]);

  // Requests in flight die with the connection
  useEffect(() => {
    if (status === 'connected') return;
    if (transferRef.current) message.error('The file transfer was interrupted');
    endTransfer();
    setLoading(false);
  }, [status, endTransfer]);

  // --- Handlers ---
  const handleDownload = (entry: FileEntry) => {
    startTransfer('download', entry.name, entry.size);
    sendJson({ type: 'download', path: joinPath(currentPath, entry.name) });
  };

  const handleDelete = (entry: FileEntry) => {
    Modal.confirm({
      title: `Delete "${entry.name}"?`,
      content: entry.isDir ? 'This will delete the directory (must be empty).' : 'This file will be permanently deleted.',
      okText: 'Delete',
      okButtonProps: { danger: true },
      onOk: () => {
        sendJson({ type: 'delete', path: joinPath(currentPath, entry.name) });
      },
    });
  };

  const handleRename = (entry: FileEntry) => {
    setRenameEntry(entry);
    setRenameName(entry.name);
    setRenameModalOpen(true);
  };

  const commitRename = () => {
    if (renameEntry && renameName.trim() && renameName !== renameEntry.name) {
      sendJson({
        type: 'rename',
        oldPath: joinPath(currentPath, renameEntry.name),
        newPath: joinPath(currentPath, renameName.trim()),
      });
    }
    setRenameModalOpen(false);
    setRenameEntry(null);
    setRenameName('');
  };

  const handleMkdir = () => {
    if (newFolderName.trim()) {
      sendJson({ type: 'mkdir', path: joinPath(currentPath, newFolderName.trim()) });
    }
    setMkdirModalOpen(false);
    setNewFolderName('');
  };

  const handleUpload = (file: File) => {
    startTransfer('upload', file.name, file.size);
    const uploadPath = joinPath(currentPath, file.name);
    sendJson({ type: 'upload', path: uploadPath, size: file.size });

    const reader = new FileReader();
    reader.onload = () => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && reader.result instanceof ArrayBuffer) {
        // Send in 64KB chunks
        const data = new Uint8Array(reader.result);
        const CHUNK = 64 * 1024;
        for (let offset = 0; offset < data.length; offset += CHUNK) {
          ws.send(data.slice(offset, offset + CHUNK));
        }
        sendJson({ type: 'uploadEnd' });
      }
    };
    reader.onerror = () => {
      endTransfer();
      message.error(`Could not read "${file.name}": ${reader.error?.message}`);
    };
    reader.readAsArrayBuffer(file);
    return false; // Prevent Ant Upload from doing its own upload
  };

  // --- Table columns ---
  const columns: ColumnsType<FileEntry> = [
    {
      title: 'Name',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, record) => (
        <span
          style={{ cursor: record.isDir ? 'pointer' : 'default', display: 'inline-flex', alignItems: 'center', gap: 6 }}
          onClick={() => record.isDir && navigateTo(name === '..' ? parentPath(currentPath) : joinPath(currentPath, name))}
        >
          {record.isDir ? <FolderOutlined style={{ color: name === '..' ? undefined : 'var(--mr-accent)' }} /> : <FileOutlined />}
          <span>{name}</span>
        </span>
      ),
      sorter: (a, b) => {
        if (a.name === '..') return -1;
        if (b.name === '..') return 1;
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      },
      defaultSortOrder: 'ascend',
    },
    {
      title: 'Size',
      dataIndex: 'size',
      key: 'size',
      width: 100,
      render: (size: number, record) => (record.isDir ? '—' : humanSize(size)),
      sorter: (a, b) => a.size - b.size,
    },
    {
      title: 'Modified',
      dataIndex: 'modTime',
      key: 'modTime',
      width: 180,
      render: (ms: number) => formatDate(ms),
      sorter: (a, b) => a.modTime - b.modTime,
    },
    {
      title: 'Actions',
      key: 'actions',
      width: 120,
      render: (_, record) => record.name === '..' ? null : (
        <Space size="small">
          {!record.isDir && (
            <Tooltip title="Download">
              <Button type="text" size="small" icon={<DownloadOutlined />} disabled={!!transfer} onClick={() => handleDownload(record)} />
            </Tooltip>
          )}
          <Tooltip title="Rename">
            <Button type="text" size="small" icon={<EditOutlined />} onClick={() => handleRename(record)} />
          </Tooltip>
          <Tooltip title="Delete">
            <Button type="text" size="small" danger icon={<DeleteOutlined />} onClick={() => handleDelete(record)} />
          </Tooltip>
        </Space>
      ),
    },
  ];

  const segments = pathSegments(currentPath);

  return (
    <div style={{ position: 'relative', height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--mr-bg-surface)' }}>
      <SessionStatus session={session} socket={socket} />

      {/* Toolbar */}
      <div
        style={{
          padding: '8px 12px',
          borderBottom: '1px solid var(--mr-border)',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <Breadcrumb
          style={{ flex: 1, minWidth: 0 }}
          items={[
            {
              title: (
                <span style={{ cursor: 'pointer' }} onClick={() => navigateTo('/')}>
                  <HomeOutlined />
                </span>
              ),
            },
            ...segments.map((seg) => ({
              title: (
                <span style={{ cursor: 'pointer' }} onClick={() => navigateTo(seg.path)}>
                  {seg.name}
                </span>
              ),
            })),
          ]}
        />
        <Space size="small">
          <Upload beforeUpload={handleUpload as any} showUploadList={false} multiple={false} disabled={!!transfer}>
            <Button size="small" icon={<UploadOutlined />} disabled={!!transfer}>
              Upload
            </Button>
          </Upload>
          <Button
            size="small"
            icon={<FolderAddOutlined />}
            onClick={() => {
              setNewFolderName('');
              setMkdirModalOpen(true);
            }}
          >
            New Folder
          </Button>
          <Tooltip title="Refresh">
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => listDir(currentPath)} />
          </Tooltip>
        </Space>
      </div>

      {/* File table */}
      <div style={{ flex: 1, overflow: 'auto', padding: '0 12px' }}>
          <Table<FileEntry>
            dataSource={entries}
            columns={columns}
            rowKey="name"
            size="small"
            loading={loading}
            pagination={false}
            locale={{ emptyText: 'Empty directory' }}
            onRow={(record) => ({
              onDoubleClick: () => {
                if (record.isDir) navigateTo(record.name === '..' ? parentPath(currentPath) : joinPath(currentPath, record.name));
              },
            })}
          />
      </div>

      {transfer && <TransferPopup transfer={transfer} />}

      {/* New Folder Modal */}
      <Modal
        title="New Folder"
        open={mkdirModalOpen}
        onOk={handleMkdir}
        onCancel={() => setMkdirModalOpen(false)}
        okText="Create"
      >
        <Input
          placeholder="Folder name"
          value={newFolderName}
          onChange={(e) => setNewFolderName(e.target.value)}
          onPressEnter={handleMkdir}
          autoFocus
        />
      </Modal>

      {/* Rename Modal */}
      <Modal
        title={`Rename "${renameEntry?.name}"`}
        open={renameModalOpen}
        onOk={commitRename}
        onCancel={() => setRenameModalOpen(false)}
        okText="Rename"
      >
        <Input
          placeholder="New name"
          value={renameName}
          onChange={(e) => setRenameName(e.target.value)}
          onPressEnter={commitRename}
          autoFocus
        />
      </Modal>
    </div>
  );
};
