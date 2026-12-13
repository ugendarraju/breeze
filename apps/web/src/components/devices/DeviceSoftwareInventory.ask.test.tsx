import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceSoftwareInventory from './DeviceSoftwareInventory';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

// fork: "Ask user & update" (software_update_gate) on the Windows Software tab.
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

const deviceId = '11111111-1111-1111-1111-111111111111';
const GATE_ID = '22222222-2222-4222-8222-222222222222';

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const SOFTWARE = {
  thirdPartyUpdatesManaged: false,
  data: [
    {
      id: 'sw-obs',
      name: 'OBS Studio',
      version: '30.0',
      publisher: 'OBS Project',
      installDate: '2026-02-01',
      updateAvailable: true,
      availableVersion: '31.0',
      updatePackageId: 'OBSProject.OBSStudio',
      updateSource: 'third_party',
    },
  ],
};

function route(opts: { statuses?: unknown[]; post?: (url: string) => Response }) {
  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    if (init?.method === 'POST') return opts.post ? opts.post(u) : json({ success: true });
    if (u.includes('/software/update-status')) return json({ packages: opts.statuses ?? [] });
    if (u.includes('/commands?status=')) return json({ data: [] });
    return json(SOFTWARE);
  });
}

const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

describe('DeviceSoftwareInventory Ask user & update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the Ask button on Windows only, next to Close & update', async () => {
    route({});
    const { unmount } = render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" timezone="UTC" />);
    expect(await screen.findByTestId('software-ask-update-sw-obs')).not.toBeDisabled();
    expect(screen.getByTestId('software-close-update-sw-obs')).toBeInTheDocument();
    unmount();

    route({});
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="macos" timezone="UTC" />);
    await screen.findByTestId('software-update-sw-obs');
    expect(screen.queryByTestId('software-ask-update-sw-obs')).toBeNull();
  });

  it("posts mode 'ask' and says the user is being asked, with the latest update time", async () => {
    route({
      post: () =>
        json({
          success: true,
          delivery: 'ask',
          commandId: GATE_ID,
          deadlineAt: '2026-12-13T18:00:00.000Z',
          packages: [{ name: 'OBS Studio', packageId: 'OBSProject.OBSStudio', programs: ['Google Chrome'] }],
          skipped: [],
          notified: false,
        }),
    });
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" timezone="UTC" />);
    fireEvent.click(await screen.findByTestId('software-ask-update-sw-obs'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/software/update-batch`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ items: [{ name: 'OBS Studio', packageId: 'OBSProject.OBSStudio' }], mode: 'ask' }),
        })
      );
    });
    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'success',
          message: expect.stringMatching(/Asking the person at the device to close Google Chrome\. OBS Studio will update by 6:00\s?pm at the latest\./i),
        })
      );
    });
  });

  it('shows "Waiting for user · updates by {time}" and cancels the gate through runAction', async () => {
    route({
      statuses: [
        {
          packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', state: 'awaiting_user', message: null, programs: [],
          commandId: GATE_ID, updatedAt: '2026-12-13T10:00:00.000Z', deadlineAt: '2026-12-13T18:00:00.000Z',
        },
      ],
      post: () => json({ success: true, delivery: 'queued', commandId: 'cancel-1' }),
    });
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" timezone="UTC" />);

    const status = await screen.findByTestId('software-update-status-OBSProject.OBSStudio');
    expect(status.textContent).toMatch(/Waiting for user · updates by 6:00\s?pm/i);
    // Another update now would run twice once the user answers: cancel first.
    expect(screen.getByTestId('software-update-sw-obs')).toBeDisabled();
    expect(screen.getByTestId('software-close-update-sw-obs')).toBeDisabled();
    expect(screen.getByTestId('software-ask-update-sw-obs')).toBeDisabled();
    // ...and bulk update cannot pick the row either.
    expect(screen.queryByTestId('software-select-sw-obs')).toBeNull();

    fireEvent.click(screen.getByTestId('software-cancel-ask-OBSProject.OBSStudio'));
    await waitFor(() => {
      expect(posts().map(([u]) => u)).toEqual([`/devices/${deviceId}/software/update-gate/${GATE_ID}/cancel`]);
    });
    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: 'The device will stop asking the user.' })
      );
    });
  });

  it('says when the agent was too old to ask and the update runs the usual way', async () => {
    route({
      statuses: [
        {
          packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', state: 'running', message: null, programs: [],
          commandId: 'script-1', updatedAt: '2026-12-13T10:00:00.000Z', via: 'agent_unsupported',
        },
      ],
    });
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" timezone="UTC" />);
    const status = await screen.findByTestId('software-update-status-OBSProject.OBSStudio');
    expect(status.textContent).toContain('The agent is too old to ask the user; updating the usual way');
    expect(screen.queryByTestId('software-cancel-ask-OBSProject.OBSStudio')).toBeNull();
  });

  it('toasts the server error when the cancel fails', async () => {
    route({
      statuses: [
        {
          packageId: 'OBSProject.OBSStudio', name: 'OBS Studio', state: 'awaiting_user', message: null, programs: [],
          commandId: GATE_ID, updatedAt: '2026-12-13T10:00:00.000Z', deadlineAt: '2026-12-13T18:00:00.000Z',
        },
      ],
      post: () => json({ error: 'This update prompt has already finished.' }, false, 409),
    });
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" timezone="UTC" />);
    fireEvent.click(await screen.findByTestId('software-cancel-ask-OBSProject.OBSStudio'));
    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
  });
});
