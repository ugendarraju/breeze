import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  select: vi.fn(),
  queue: vi.fn(),
  deferred: [] as Array<() => Promise<unknown>>,
}));

vi.mock('../db', () => ({
  db: { select: h.select },
  runAfterDbContextCommit: (_label: string, work: () => Promise<unknown>) => { h.deferred.push(work); },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../db/schema', () => ({
  deviceCommands: { id: 'id', deviceId: 'deviceId', type: 'type', status: 'status', createdAt: 'createdAt' },
}));
vi.mock('./commandQueue', () => ({ queueCommandForExecution: h.queue }));

import { isFinishedSoftwareUpdate, scheduleInventoryRefreshAfterUpdate } from './softwareUpdateInventoryRefresh';

function inFlight(rows: unknown[]) {
  const chain: any = { from: () => chain, where: () => chain, limit: () => Promise.resolve(rows) };
  h.select.mockReturnValue(chain);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.deferred.length = 0;
  h.queue.mockResolvedValue({ command: { id: 'refresh-1' } });
});

describe('isFinishedSoftwareUpdate', () => {
  it('counts a succeeded software_update and any finished guarded update script', () => {
    expect(isFinishedSoftwareUpdate({ type: 'software_update', payload: {} }, 'completed')).toBe(true);
    expect(isFinishedSoftwareUpdate({ type: 'software_update', payload: {} }, 'failed')).toBe(false);
    expect(isFinishedSoftwareUpdate({ type: 'script', payload: { scriptId: 'software_update_guarded' } }, 'failed')).toBe(true);
    expect(isFinishedSoftwareUpdate({ type: 'script', payload: { scriptId: 'software_update_detect' } }, 'completed')).toBe(false);
    expect(isFinishedSoftwareUpdate({ type: 'script', payload: { scriptId: 'library-script' } }, 'completed')).toBe(false);
    expect(isFinishedSoftwareUpdate({ type: 'reboot', payload: {} }, 'completed')).toBe(false);
    expect(isFinishedSoftwareUpdate({ type: 'software_uninstall', payload: {} }, 'completed')).toBe(true);
    expect(isFinishedSoftwareUpdate({ type: 'software_uninstall', payload: {} }, 'failed')).toBe(true);
    expect(isFinishedSoftwareUpdate({ type: 'software_uninstall', payload: {} }, 'timeout')).toBe(false);
  });
});

describe('scheduleInventoryRefreshAfterUpdate', () => {
  it('queues nothing until the result commits, then one refresh_inventory', async () => {
    inFlight([]);
    scheduleInventoryRefreshAfterUpdate('device-1');
    expect(h.queue).not.toHaveBeenCalled();

    await h.deferred[0]!();
    expect(h.queue).toHaveBeenCalledWith('device-1', 'refresh_inventory', {}, { preferHeartbeat: false });
  });

  it('skips while a refresh for the device is already pending or in flight', async () => {
    inFlight([{ id: 'refresh-0' }]);
    scheduleInventoryRefreshAfterUpdate('device-1');
    await h.deferred[0]!();
    expect(h.queue).not.toHaveBeenCalled();
  });

  it('never throws into the result path', async () => {
    h.select.mockImplementation(() => { throw new Error('db down'); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    scheduleInventoryRefreshAfterUpdate('device-1');
    await expect(h.deferred[0]!()).resolves.toBeUndefined();
  });
});

describe('restart notice', () => {
  it('tags notices with a kind that survives the title/body erasure', async () => {
    const mod = await import('./softwareUpdateInventoryRefresh');
    expect(mod.RESTART_NOTICE_KIND).toBe('software_update_restart');
  });

  it('names what was updated, once each, and asks for a restart', async () => {
    const { buildRestartNotice } = await import('./softwareUpdateInventoryRefresh');
    expect(buildRestartNotice(['OBS Studio']).body).toBe('OBS Studio was updated. Please save your work and restart your computer to finish.');
    expect(buildRestartNotice(['A', 'B', 'A']).body).toMatch(/^A, B were updated\./);
    expect(buildRestartNotice(['A', 'B', 'C', 'D', 'E']).body).toMatch(/^A, B, C and 2 more were updated\./);
  });

  it('counts only packages that were really updated', async () => {
    const { updatedNames } = await import('./softwareUpdateInventoryRefresh');
    const stdout = [
      'BREEZE_SOFTWARE_UPDATE {"phase":"update","packageId":"a","name":"App A","outcome":"updated","exitCode":0,"programs":[]}',
      'BREEZE_SOFTWARE_UPDATE {"phase":"update","packageId":"b","name":"App B","outcome":"blocked","exitCode":null,"programs":["X"]}',
    ].join('\n');
    expect(updatedNames({ type: 'script', status: 'failed', payload: { scriptId: 'software_update_guarded' }, result: { stdout } })).toEqual(['App A']);
    expect(updatedNames({ type: 'software_update', status: 'completed', payload: { name: 'Zoom' }, result: {} })).toEqual(['Zoom']);
    expect(updatedNames({ type: 'software_update', status: 'failed', payload: { name: 'Zoom' }, result: {} })).toEqual([]);
  });
});
