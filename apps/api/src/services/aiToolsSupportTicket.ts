/**
 * Fork: `create_support_ticket`, the HelpPoint Assist chat's way to raise a
 * service-desk ticket for the computer it runs on.
 *
 * Upstream's own path (propose_request + Assist requests) needs a per-person
 * identity that no shipped agent provides yet, so this tool reuses the no-login
 * "Get help" form's ticket path instead (services/deviceHelp/helpTicket.ts):
 * same device checks, same technician assignment, same per-device budget.
 *
 * Tier 1 so a helper session does not send every ticket to an approval queue.
 * The person's consent is the chat itself: the prompt tells the assistant to
 * collect contact details and read the ticket back before calling this.
 * Only a helper session may call it; every other principal is refused, since
 * tier 1 also reaches technician chat and agent catalogs.
 */
import { z } from 'zod';
import type { AiTool, AiToolTier } from './aiTools';
import type { AuthContext } from '../middleware/auth';
import { createAssistTicket, helpTicketDeviceOverLimit } from './deviceHelp/helpTicket';

export const SUPPORT_TICKET_TOOL = 'create_support_ticket';

const PHONE_RE = /^[0-9+()\-.\s/xX]+$/;

/** The tool's input shape, registered in aiToolSchemas (no refinements, so its keys stay readable). */
export const createSupportTicketInputSchema = z.object({
  deviceId: z.string().uuid(),
  summary: z.string().trim().min(3).max(200),
  details: z.string().trim().min(5).max(5000),
  contactName: z.string().trim().min(1).max(120),
  contactPhone: z.string().trim().min(3).max(40).regex(PHONE_RE).optional(),
  contactEmail: z.string().trim().max(254).email().optional(),
}).strict();

const createSupportTicketSchema = createSupportTicketInputSchema.refine((v) => Boolean(v.contactPhone || v.contactEmail), {
  message: 'Ask the person for a phone number or an email address first',
  path: ['contactPhone'],
});

function reply(body: Record<string, unknown>): string {
  return JSON.stringify(body);
}

export async function handleCreateSupportTicket(input: Record<string, unknown>, auth: AuthContext): Promise<string> {
  const deviceId = auth.helperDeviceId;
  if (auth.principal?.kind !== 'helper' || !deviceId) {
    return reply({ error: 'create_support_ticket is only available in the HelpPoint Assist chat on a computer' });
  }
  const parsed = createSupportTicketSchema.safeParse({ ...input, deviceId });
  if (!parsed.success) {
    return reply({ error: parsed.error.issues[0]?.message ?? 'Invalid ticket details' });
  }
  if (await helpTicketDeviceOverLimit(deviceId)) {
    return reply({ error: 'Too many tickets from this computer in the last hour. Ask the person to try again later or use Open Support Ticket.' });
  }
  const v = parsed.data;
  try {
    const result = await createAssistTicket(deviceId, {
      name: v.contactName,
      phone: v.contactPhone ?? null,
      email: v.contactEmail ?? null,
      summary: v.summary,
      details: v.details,
    });
    if (!result.ok) {
      return reply({
        error: result.reason === 'ticketing_off'
          ? 'The IT provider is not taking tickets this way right now. Suggest contacting them directly.'
          : 'This computer cannot raise tickets right now. Suggest using Open Support Ticket in the tray menu.',
      });
    }
    return reply({ created: true, ticketNumber: result.ticketNumber });
  } catch (err) {
    console.error('[create_support_ticket] failed:', err instanceof Error ? err.name : 'unknown');
    return reply({ error: 'The ticket could not be created. Suggest using Open Support Ticket in the tray menu.' });
  }
}

export function registerSupportTicketTools(aiTools: Map<string, AiTool>): void {
  aiTools.set(SUPPORT_TICKET_TOOL, {
    tier: 1 as AiToolTier,
    domain: 'tickets',
    searchHint: 'raise a support ticket for this computer from the HelpPoint Assist chat',
    deviceArgs: ['deviceId'],
    selfManagedDbContext: true,
    definition: {
      name: SUPPORT_TICKET_TOOL,
      description:
        'Raise a support ticket with the IT provider for this computer. Only call it after the person has agreed: '
        + 'first ask for their name and a phone number or email, read back the summary, and wait for a yes. '
        + 'Never invent contact details. Returns the ticket number.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'This computer\'s device ID' },
          summary: { type: 'string', description: 'One-line summary of the problem (max 200 chars)' },
          details: { type: 'string', description: 'What is wrong, what was tried in this chat, and any error text' },
          contactName: { type: 'string', description: 'The person\'s name, as they gave it' },
          contactPhone: { type: 'string', description: 'Phone number the person gave (phone or email required)' },
          contactEmail: { type: 'string', description: 'Email address the person gave (phone or email required)' },
        },
        required: ['deviceId', 'summary', 'details', 'contactName'],
      },
    },
    handler: handleCreateSupportTicket,
  });
}
