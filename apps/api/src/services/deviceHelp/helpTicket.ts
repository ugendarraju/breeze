// fork: turn a "Get help" form submission into a ticket on the device's org,
// linked to the device, with the optional screenshot attached.
//
// Mirrors the inbound-email create path (services/inboundEmail): the bytes are
// stored FIRST, outside the transaction; then the ticket, one public comment
// carrying the screenshot, and its ticket_attachments row commit together in a
// single system-context transaction. If that transaction fails (or the create
// is refused) the stored bytes are deleted again. The comment emits no
// ticket.commented event (ticket.created already announced the ticket), and
// ticket.created never mails the requester, so the form cannot be used to make
// Breeze send mail to an arbitrary address.
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { devices, organizations, partners } from '../../db/schema';
import { ticketComments } from '../../db/schema/portal';
import { ticketAttachments } from '../../db/schema/ticketAttachments';
import { createTicket, TicketServiceError, type TicketActor } from '../ticketService';
import { assignHelpTicket } from './helpTicketAssignee';
import { lockTicketForWrite } from '../ticketRowLock';
import { assertTicketNotMerged } from '../ticketMerge/errors';
import { deleteBytes, putBytes, type AttachmentBackend } from '../ticketAttachmentStorage';
import { sanitizeAttachmentFilename } from '../attachmentFilename';
import { getRedis } from '../redis';
import { rateLimiter } from '../rate-limit';

/** Same precedent as the Trust Center access request: no person, no dedicated system source. */
const HELP_FORM_ACTOR: TicketActor = { kind: 'system', source: 'inbound_email', name: 'Get help form' };

const SUBMIT_PER_DEVICE = 10;
const SUBMIT_WINDOW_SECONDS = 3600;

/**
 * One hourly per-device ticket budget, shared by the "Get help" form and the
 * HelpPoint Assist ticket tool. Fails closed without Redis.
 */
export async function helpTicketDeviceOverLimit(deviceId: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return true;
  const result = await rateLimiter(redis, `device-help-submit-device:${deviceId}`, SUBMIT_PER_DEVICE, SUBMIT_WINDOW_SECONDS);
  return !result.allowed;
}

const LIVE_PARTNER_STATUSES = new Set<string>(['active', 'pending']);
const LIVE_ORG_STATUSES = new Set<string>(['active', 'trial']);

export interface HelpRequestInput {
  name: string;
  phone: string;
  company: string;
  email: string;
  details: string;
}

export interface HelpScreenshot {
  bytes: Buffer;
  /** Sniffed from the bytes, never the client's Content-Type. */
  contentType: 'image/png' | 'image/jpeg' | 'image/webp';
  filename: string;
}

export type HelpTicketResult =
  | { ok: true; ticketNumber: string | null }
  | { ok: false; reason: 'device_unavailable' | 'ticketing_off' };

interface StoredShot {
  id: string;
  sha256: string;
  backend: AttachmentBackend;
  storageKey: string | null;
  data: Buffer | null;
}

/** The ticket description: everything the form collected, in plain text. */
export function helpTicketDescription(input: HelpRequestInput, device: { hostname: string; displayName: string | null }): string {
  const deviceLabel = device.displayName && device.displayName !== device.hostname
    ? `${device.displayName} (${device.hostname})`
    : device.hostname;
  return [
    input.details,
    '',
    '--- Sent with the "Get help" link on this computer ---',
    `Name: ${input.name}`,
    `Phone: ${input.phone}`,
    `Company: ${input.company}`,
    `Email: ${input.email}`,
    `Computer: ${deviceLabel}`,
  ].join('\n');
}

export function helpTicketSubject(input: HelpRequestInput, hostname: string): string {
  const firstLine = input.details.split(/\r?\n/).find((l) => l.trim())?.trim() ?? 'Help request';
  const summary = firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
  return `[Get help] ${hostname}: ${summary}`;
}

async function storeScreenshot(shot: HelpScreenshot): Promise<StoredShot> {
  const id = randomUUID();
  const sha256 = createHash('sha256').update(shot.bytes).digest('hex');
  const stored = await putBytes(id, shot.bytes, shot.contentType, sha256);
  return { id, sha256, ...stored };
}

async function discard(stored: StoredShot | null): Promise<void> {
  if (!stored) return;
  await deleteBytes({ storageBackend: stored.backend, storageKey: stored.storageKey, data: stored.data }).catch(() => undefined);
}

/**
 * Attach the stored screenshot to the new ticket on one public comment
 * (registered in ticketChildWriters.ts: ticket lock and tombstone guard first).
 */
export async function attachHelpScreenshot(input: {
  ticketId: string;
  orgId: string;
  authorName: string;
  stored: StoredShot;
  shot: HelpScreenshot;
}): Promise<void> {
  assertTicketNotMerged(await lockTicketForWrite(db, input.ticketId));
  const [comment] = await db.insert(ticketComments).values({
    ticketId: input.ticketId,
    userId: null,
    portalUserId: null,
    authorName: input.authorName,
    authorType: 'email',
    commentType: 'comment',
    content: 'Screenshot from the "Get help" form.',
    isPublic: true,
    oldValue: null,
    newValue: null,
  }).returning({ id: ticketComments.id });
  if (!comment) throw new Error('failed to insert the help-form screenshot comment');
  await db.insert(ticketAttachments).values({
    id: input.stored.id,
    orgId: input.orgId,
    ticketId: input.ticketId,
    commentId: comment.id,
    uploadedByUserId: null,
    storageBackend: input.stored.backend,
    storageKey: input.stored.storageKey,
    data: input.stored.data,
    contentType: input.shot.contentType,
    byteSize: input.shot.bytes.length,
    originalFilename: sanitizeAttachmentFilename(input.shot.filename || 'screenshot'),
    sha256: input.stored.sha256,
    attachedAt: new Date(),
  });
}

/**
 * Create the ticket for an already-resolved device. The device's CURRENT org is
 * read here, so a device that moved org (or whose org merged) files into its
 * new home. Decommissioned devices and inactive orgs/partners are refused.
 */
export async function createHelpTicket(
  deviceId: string,
  input: HelpRequestInput,
  shot: HelpScreenshot | null,
): Promise<HelpTicketResult> {
  return createDeviceTicket(deviceId, {
    actor: HELP_FORM_ACTOR,
    submitterName: input.name,
    submitterEmail: input.email,
    subject: (row) => helpTicketSubject(input, row.hostname),
    description: (row) => helpTicketDescription(input, row),
  }, shot);
}

/** What the HelpPoint Assist chat collected from the person before raising a ticket. */
export interface AssistTicketInput {
  name: string;
  phone: string | null;
  email: string | null;
  summary: string;
  details: string;
}

export const ASSIST_ACTOR: TicketActor = { kind: 'system', source: 'inbound_email', name: 'HelpPoint Assist' };

export function assistTicketDescription(
  input: AssistTicketInput,
  row: { hostname: string; displayName: string | null; orgName: string },
): string {
  const deviceLabel = row.displayName && row.displayName !== row.hostname
    ? `${row.displayName} (${row.hostname})`
    : row.hostname;
  return [
    input.details,
    '',
    '--- Raised by the HelpPoint Assist chat on this computer ---',
    `Name: ${input.name}`,
    ...(input.phone ? [`Phone: ${input.phone}`] : []),
    ...(input.email ? [`Email: ${input.email}`] : []),
    `Company: ${row.orgName}`,
    `Computer: ${deviceLabel}`,
  ].join('\n');
}

export function assistTicketSubject(input: Pick<AssistTicketInput, 'summary'>, hostname: string): string {
  const summary = input.summary.trim() || 'Help request';
  return `[Assist] ${hostname}: ${summary.length > 120 ? `${summary.slice(0, 117)}...` : summary}`;
}

/** The ticket the HelpPoint Assist chat raises for the device it runs on. */
export function createAssistTicket(deviceId: string, input: AssistTicketInput): Promise<HelpTicketResult> {
  return createDeviceTicket(deviceId, {
    actor: ASSIST_ACTOR,
    submitterName: input.name,
    submitterEmail: input.email,
    subject: (row) => assistTicketSubject(input, row.hostname),
    description: (row) => assistTicketDescription(input, row),
  }, null);
}

/** What the Assist work log puts on its ticket (one ticket per Assist session). */
export interface AssistWorkLogTicketInput {
  /** The session title, or the person's first message. */
  summary: string;
  /** The person signed in on the device (helperUser); the hostname when unknown. */
  requesterName: string;
  sessionId: string;
}

export function assistWorkLogDescription(
  input: AssistWorkLogTicketInput,
  row: { hostname: string; displayName: string | null; orgName: string },
): string {
  const deviceLabel = row.displayName && row.displayName !== row.hostname
    ? `${row.displayName} (${row.hostname})`
    : row.hostname;
  return [
    `HelpPoint Assist made changes on this computer at ${input.requesterName}'s request.`,
    'Each action, who approved it and its result are recorded below as internal notes.',
    '',
    '--- Work log from the HelpPoint Assist chat on this computer ---',
    `Requested by: ${input.requesterName}`,
    `Company: ${row.orgName}`,
    `Computer: ${deviceLabel}`,
    `Assist session: ${input.sessionId}`,
  ].join('\n');
}

export type AssistWorkLogTicketResult = DeviceTicketCreated;

/**
 * The Assist work-log ticket, created in the CALLER's system-scope transaction
 * (services/assistWorkLog/sync.ts holds the per-session lock and writes the
 * ticket id back in the same transaction). Not counted against the hourly
 * per-device ticket budget: it records work already done, not a request.
 */
export function createAssistWorkLogTicket(deviceId: string, input: AssistWorkLogTicketInput): Promise<AssistWorkLogTicketResult> {
  return createDeviceTicketInContext(deviceId, {
    actor: ASSIST_ACTOR,
    submitterName: input.requesterName,
    submitterEmail: null,
    subject: (row) => assistTicketSubject(input, row.hostname),
    description: (row) => assistWorkLogDescription(input, row),
  });
}

interface DeviceRow { hostname: string; displayName: string | null; orgName: string }

interface DeviceTicketSpec {
  actor: TicketActor;
  submitterName: string;
  submitterEmail: string | null;
  subject: (row: DeviceRow) => string;
  description: (row: DeviceRow) => string;
}

async function createDeviceTicket(
  deviceId: string,
  spec: DeviceTicketSpec,
  shot: HelpScreenshot | null,
): Promise<HelpTicketResult> {
  const stored = shot ? await storeScreenshot(shot) : null;
  let result: HelpTicketResult;
  try {
    result = await runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<HelpTicketResult> => {
      const created = await createDeviceTicketInContext(deviceId, spec);
      if (!created.ok) return created;
      if (stored && shot) {
        await attachHelpScreenshot({ ticketId: created.ticketId, orgId: created.orgId, authorName: spec.submitterName, stored, shot });
      }
      return { ok: true, ticketNumber: created.ticketNumber };
    }));
  } catch (err) {
    await discard(stored);
    throw err;
  }
  if (!result.ok) await discard(stored);
  return result;
}

type DeviceTicketCreated =
  | { ok: true; ticketId: string; orgId: string; ticketNumber: string | null }
  | { ok: false; reason: 'device_unavailable' | 'ticketing_off' };

/**
 * The ticket create itself, in the CALLER's system-scope transaction (so a
 * caller that holds a lock or writes a back-reference commits with it).
 */
async function createDeviceTicketInContext(deviceId: string, spec: DeviceTicketSpec): Promise<DeviceTicketCreated> {
  const [row] = await db
    .select({
      orgId: devices.orgId,
      partnerId: organizations.partnerId,
      orgName: organizations.name,
      hostname: devices.hostname,
      displayName: devices.displayName,
      status: devices.status,
      orgStatus: organizations.status,
      partnerStatus: partners.status,
    })
    .from(devices)
    .innerJoin(organizations, and(eq(organizations.id, devices.orgId), isNull(organizations.deletedAt)))
    .innerJoin(partners, and(eq(partners.id, organizations.partnerId), isNull(partners.deletedAt)))
    .where(eq(devices.id, deviceId))
    .limit(1);
  if (
    !row ||
    row.status === 'decommissioned' ||
    !LIVE_ORG_STATUSES.has(row.orgStatus) ||
    !LIVE_PARTNER_STATUSES.has(row.partnerStatus)
  ) {
    return { ok: false, reason: 'device_unavailable' };
  }

  let ticket: Awaited<ReturnType<typeof createTicket>>;
  try {
    ticket = await createTicket({
      orgId: row.orgId,
      deviceId,
      source: 'api',
      subject: spec.subject(row),
      description: spec.description(row),
      submitterName: spec.submitterName,
      ...(spec.submitterEmail ? { submitterEmail: spec.submitterEmail } : {}),
    }, spec.actor);
  } catch (err) {
    // Thrown before anything was written (the creation gate runs first).
    if (err instanceof TicketServiceError && err.code === 'service_management_off') {
      return { ok: false, reason: 'ticketing_off' };
    }
    throw err;
  }

  // Unless a routing rule already did, hand the ticket to this device's technician.
  await assignHelpTicket(ticket, row.partnerId, spec.actor);

  return { ok: true, ticketId: ticket.id, orgId: row.orgId, ticketNumber: ticket.internalNumber ?? null };
}
