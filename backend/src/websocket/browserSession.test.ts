import { describe, expect, it } from 'vitest';
import { explainSshError } from './browserSession';

const error = (message: string, level: string) => Object.assign(new Error(message), { level });

describe('explainSshError', () => {
  it('names the step that failed', () => {
    const refused = error('connect ECONNREFUSED', 'client-socket');
    expect(explainSshError(refused, 'h:22', 'connecting')).toBe('Cannot reach h:22: connect ECONNREFUSED');
    expect(explainSshError(error('Timed out', 'client-timeout'), 'h:22', 'connecting')).toContain('no answer within 10 seconds');
    expect(explainSshError(error('Timed out', 'client-timeout'), 'h:22', 'login')).toBe('The SSH login failed: Timed out');
    expect(explainSshError(error('Keepalive timeout', 'client-timeout'), 'h:22', 'ready')).toBe('Lost the connection to h:22: Keepalive timeout');
    expect(explainSshError(error('All configured…', 'client-authentication'), 'h:22', 'login')).toContain('Authentication failed');
  });
});
