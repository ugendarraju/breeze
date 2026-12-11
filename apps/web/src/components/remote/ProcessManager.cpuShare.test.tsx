import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ProcessManager, { type Process } from './ProcessManager';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

// fork: the agent reports per-process CPU with 100% = one core. On a 12-thread
// laptop dwm.exe at 37.2% of one core is 3.1% of the machine, as Task Manager
// shows; the page must not sum per-core readings into a pinned "100%".
const proc = (pid: number, name: string, cpuPercent: number): Process =>
  ({ pid, name, user: 'SYSTEM', cpuPercent, memoryMb: 10, status: 'running' }) as Process;

const PROCS = [proc(1692, 'dwm.exe', 37.2), proc(7340, 'Taskmgr.exe', 18.6), proc(8160, 'Everything.exe', 6.2)];

describe('ProcessManager CPU as a share of the machine', () => {
  it('divides per-core readings by the logical processor count', () => {
    render(<ProcessManager deviceId="d1" processes={PROCS} logicalCpus={12} />);
    expect(screen.getAllByText(/^3\.1\s?%$/).length).toBeGreaterThan(0); // dwm.exe row
    expect(screen.getByText('5.2%')).toBeInTheDocument(); // total: 62.0 / 12
    expect(screen.queryByText(/^37\.2\s?%$/)).toBeNull();
  });

  it('keeps the reported numbers when the processor count is unknown', () => {
    render(<ProcessManager deviceId="d1" processes={PROCS} />);
    expect(screen.getAllByText(/^37\.2\s?%$/).length).toBeGreaterThan(0);
  });
});
