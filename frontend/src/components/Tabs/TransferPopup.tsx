import React, { useEffect, useReducer } from 'react';
import { Progress, Typography } from 'antd';
import { DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import { humanSize } from './humanSize';

/** A running file transfer. `done` is updated in place, many times a second. */
export interface Transfer {
  kind: 'download' | 'upload';
  name: string;
  size: number;
  done: number;
  startedAt: number;
}

/** Progress card in the corner of the file browser. Redraws itself on a timer,
 *  so the arriving chunks don't re-render the whole file table. */
export const TransferPopup: React.FC<{ transfer: Transfer }> = ({ transfer }) => {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(redraw, 150);
    return () => clearInterval(timer);
  }, []);

  const { kind, name, size, done, startedAt } = transfer;
  const seconds = (Date.now() - startedAt) / 1000;

  return (
    <div className="mr-transfer">
      <div className="mr-transfer-name" title={name}>
        {kind === 'upload' ? <UploadOutlined /> : <DownloadOutlined />} {kind === 'upload' ? 'Uploading' : 'Downloading'}{' '}
        {name}
      </div>
      <Progress
        percent={size ? Math.min(100, Math.floor((done / size) * 100)) : 0}
        strokeColor="var(--mr-accent)"
        status="active"
        size="small"
        aria-label={`${kind} progress`}
      />
      <Typography.Text type="secondary">
        {done ? `${humanSize(done)} of ${humanSize(size)} · ${humanSize(done / Math.max(seconds, 0.1))}/s` : 'Starting…'}
      </Typography.Text>
    </div>
  );
};
