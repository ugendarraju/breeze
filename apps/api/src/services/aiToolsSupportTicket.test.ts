import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  createAssistTicket: vi.fn(),
  overLimit: vi.fn(),
}));

vi.mock('./deviceHelp/helpTicket', () => ({
  createAssistTicket: h.createAssistTicket,
  helpTicketDeviceOverLimit: h.overLimit,
}));

import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';
import { handleCreateSupportTicket, registerSupportTicketTools, createSupportTicketInputSchema } from './aiToolsSupportTicket';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function helperAuth(): AuthContext {
  return { principal: { kind: 'helper', deviceId: DEVICE }, helperDeviceId: DEVICE } as unknown as AuthContext;
}

const good = {
  deviceId: DEVICE,
  summary: 'Printer not printing',
  details: 'The office printer shows offline since this morning.',
  contactName: 'Ravi',
  contactPhone: '+91 98765 43210',
};

beforeEach(() => {
  h.createAssistTicket.mockReset().mockResolvedValue({ ok: true, ticketNumber: 'T-1042' });
  h.overLimit.mockReset().mockResolvedValue(false);
});

describe('create_support_ticket', () => {
  it('registers as a tier-1 ticket tool pinned to the device', () => {
    const tools = new Map<string, AiTool>();
    registerSupportTicketTools(tools);
    const tool = tools.get('create_support_ticket')!;
    expect(tool.tier).toBe(1);
    expect(tool.deviceArgs).toEqual(['deviceId']);
    expect(Object.keys(tool.definition.input_schema.properties as object).sort())
      .toEqual(Object.keys(createSupportTicketInputSchema.shape).sort());
  });

  it('raises the ticket for the helper device and returns only the number', async () => {
    const out = JSON.parse(await handleCreateSupportTicket(good, helperAuth()));
    expect(out).toEqual({ created: true, ticketNumber: 'T-1042' });
    expect(h.createAssistTicket).toHaveBeenCalledWith(DEVICE, {
      name: 'Ravi', phone: '+91 98765 43210', email: null, summary: 'Printer not printing', details: good.details,
    });
  });

  it('always uses the session device, whatever device the model names', async () => {
    await handleCreateSupportTicket({ ...good, deviceId: OTHER }, helperAuth());
    expect(h.createAssistTicket.mock.calls[0]![0]).toBe(DEVICE);
  });

  it('refuses technician, agent and other non-helper callers', async () => {
    for (const auth of [
      { principal: { kind: 'user' }, user: { id: 'u' } },
      { principal: { kind: 'agent' } },
      { principal: { kind: 'helper' } },
      {},
    ]) {
      const out = JSON.parse(await handleCreateSupportTicket(good, auth as unknown as AuthContext));
      expect(out.error).toMatch(/only available in the HelpPoint Assist chat/);
    }
    expect(h.createAssistTicket).not.toHaveBeenCalled();
  });

  it('needs a phone or an email, never neither', async () => {
    const { contactPhone: _drop, ...noContact } = good;
    const out = JSON.parse(await handleCreateSupportTicket(noContact, helperAuth()));
    expect(out.error).toMatch(/phone number or an email/);
    const ok = JSON.parse(await handleCreateSupportTicket({ ...noContact, contactEmail: 'ravi@example.com' }, helperAuth()));
    expect(ok.created).toBe(true);
  });

  it('shares the help form budget and stops when it is spent', async () => {
    h.overLimit.mockResolvedValue(true);
    const out = JSON.parse(await handleCreateSupportTicket(good, helperAuth()));
    expect(out.error).toMatch(/Too many tickets/);
    expect(h.overLimit).toHaveBeenCalledWith(DEVICE);
    expect(h.createAssistTicket).not.toHaveBeenCalled();
  });

  it('turns refusals and failures into a short error without details', async () => {
    h.createAssistTicket.mockResolvedValueOnce({ ok: false, reason: 'ticketing_off' });
    expect(JSON.parse(await handleCreateSupportTicket(good, helperAuth())).error).toMatch(/not taking tickets/);
    h.createAssistTicket.mockRejectedValueOnce(new Error('db exploded with secret detail'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await handleCreateSupportTicket(good, helperAuth());
    expect(out).not.toContain('secret detail');
    expect(JSON.stringify(err.mock.calls)).not.toContain('secret detail');
    err.mockRestore();
  });
});
