import React, { useEffect, useRef } from 'react';
import { Typography } from 'antd';

export interface LogEntry {
  time: string;
  level: 'info' | 'ok' | 'error';
  message: string;
}

const MARK: Record<LogEntry['level'], string> = { info: '·', ok: '✓', error: '✗' };

/** Collapsible debug section listing each step of a connection attempt. */
export const ConnectionLog: React.FC<{ entries: LogEntry[] }> = ({ entries }) => {
  const listRef = useRef<HTMLOListElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo(0, listRef.current.scrollHeight);
  }, [entries]);

  const text = entries.map((e) => `${e.time} ${MARK[e.level]} ${e.message}`).join('\n');

  return (
    <details open className="mr-log">
      <summary>
        Connection log
        <span onClick={(e) => e.preventDefault()}>
          <Typography.Text copyable={{ text, tooltips: ['Copy log', 'Copied'] }} />
        </span>
      </summary>
      <ol ref={listRef}>
        {entries.map((e, i) => (
          <li key={i} className={`mr-log-${e.level}`}>
            <time>{e.time}</time>
            <span>{MARK[e.level]}</span>
            <span>{e.message}</span>
          </li>
        ))}
      </ol>
    </details>
  );
};
