import React from 'react';
import { Button, Space, Spin, Typography } from 'antd';
import { CloseCircleFilled, DisconnectOutlined, ReloadOutlined } from '@ant-design/icons';
import { useStore } from '../../store';
import { Session } from '../../types';
import { ConnectionLog } from './ConnectionLog';
import { useSessionSocket } from './useSessionSocket';

interface Props {
  session: Session;
  socket: ReturnType<typeof useSessionSocket>;
  /** Show as a bar in the page flow instead of covering the tab */
  bar?: boolean;
}

/** What a session tab shows while it isn't connected: state, reason, reconnect and log. */
export const SessionStatus: React.FC<Props> = ({ session, socket, bar }) => {
  const closeSession = useStore((s) => s.closeSession);
  const { status, errorMsg, log, reconnect } = socket;
  if (status === 'connected') return null;

  const { name } = session.connection;
  const [icon, title, text] =
    status === 'connecting'
      ? [<Spin size={bar ? 'medium' : 'large'} />, `Connecting to ${name}`, log[log.length - 1]?.message]
      : status === 'error'
        ? [<CloseCircleFilled className="mr-session-icon-error" />, `Connection to ${name} failed`, errorMsg]
        : [<DisconnectOutlined className="mr-session-icon-ended" />, 'Session ended', 'The remote session was closed.'];

  return (
    <div className={bar ? 'mr-session-bar' : 'mr-session-overlay'}>
      <div className="mr-session-card" role="status">
        {icon}
        <Typography.Title level={5}>{title}</Typography.Title>
        <Typography.Text type="secondary">{text}</Typography.Text>
        {status !== 'connecting' && (
          <Space>
            <Button type="primary" icon={<ReloadOutlined />} onClick={reconnect}>
              Reconnect
            </Button>
            <Button onClick={() => closeSession(session.id)}>Close tab</Button>
          </Space>
        )}
      </div>
      <ConnectionLog entries={log} />
    </div>
  );
};
