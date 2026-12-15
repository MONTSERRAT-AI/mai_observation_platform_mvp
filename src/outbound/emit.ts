import type { PoolClient } from 'pg';
import type { ActorType, AppointmentOrigin } from '../db/repositories/scheduling/appointments.js';
import { isBotValue } from '../scheduling/botValues.js';
import { buildAppointmentSnapshot, buildConversationSnapshot, buildPaymentSnapshot, type AppointmentExtras, type BuiltSnapshot } from './snapshot.js';
import type { EventSource, OutboundEntity, OutboundEventType } from './registry.js';

/**
 * OUTBOUND EMISSION — the transactional outbox write.
 *
 * Every function here takes the DOMAIN TRANSACTION'S client and inserts the outbound_events row on
 * it, so: the transaction rolls back → there is no event; it commits → the event exists, even if the
 * process dies a millisecond later. There is no "send after commit", no in-memory queue, no try/catch:
 * if the insert (or the snapshot read) fails, the error propagates and the WHOLE domain write fails,
 * loudly. Emission always happens (an internal insert) whether or not the client has any trigger;
 * the worker's fan-out decides who receives it.
 *
 * Call sites (the chokepoints, see the hooks-1 report):
 *   src/scheduling/booking.ts   createAppointment / transitionStatus / rescheduleAppointment
 *   src/scheduling/payments.ts  completeWithPayment / recordPaymentForCompleted / voidPayment
 *   src/db/repositories/handoff.ts  transitionMode (bot → pending)
 *
 * IMPORTED and TEST data are stored like any other event (source = 'import' / is_test_data = true)
 * and SKIPPED by the fan-out — so they are auditable but never delivered.
 */

export interface EmitInput {
  tenantId: string;
  clientId: string;
  type: OutboundEventType;
  entityType: OutboundEntity;
  entityId: string;
  snapshot: BuiltSnapshot['snapshot'];
  source: EventSource;
  isTestData: boolean;
}

export async function emitOutboundEvent(client: PoolClient, e: EmitInput): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO outbound_events (tenant_id, client_id, type, occurred_at, entity_type, entity_id, snapshot, source, is_test_data)
     VALUES ($1, $2, $3, clock_timestamp(), $4, $5, $6, $7, $8) RETURNING id`,
    [e.tenantId, e.clientId, e.type, e.entityType, e.entityId, JSON.stringify(e.snapshot), e.source, e.isTestData],
  );
  return r.rows[0].id;
}

/** Who acted → where the event came from. */
export function sourceForActor(actor: ActorType): EventSource {
  if (isBotValue(actor)) return 'bot';
  if (actor === 'public') return 'booking_page';
  if (actor === 'agent') return 'agenda';
  return 'system';
}

/** How an appointment was created → where the event came from. */
export function sourceForOrigin(origin: AppointmentOrigin | 'import'): EventSource {
  if (origin === 'import') return 'import';
  if (isBotValue(origin)) return 'bot';
  if (origin === 'public') return 'booking_page';
  return 'agenda';
}

/** Who cancelled, in the payload's words. */
export function cancelledByFor(actor: ActorType): 'client' | 'business' | 'bot' | 'system' {
  if (actor === 'public') return 'client';
  if (isBotValue(actor)) return 'bot';
  if (actor === 'agent') return 'business';
  return 'system';
}

class SnapshotMissingError extends Error {
  constructor(what: string) {
    super(`outbound emission: ${what} not readable inside its own transaction`);
    this.name = 'SnapshotMissingError';
  }
}

export async function emitAppointmentEvent(
  client: PoolClient,
  input: { tenantId: string; appointmentId: string; type: Extract<OutboundEventType, `appointment.${string}`>; source: EventSource; extras?: AppointmentExtras },
): Promise<string> {
  const built = await buildAppointmentSnapshot(client, input.tenantId, input.appointmentId, input.extras);
  // The row was written on THIS client a moment ago — not finding it is a bug, not a skip.
  if (!built) throw new SnapshotMissingError(`appointment ${input.appointmentId}`);
  return emitOutboundEvent(client, {
    tenantId: input.tenantId,
    clientId: built.clientId,
    type: input.type,
    entityType: 'appointment',
    entityId: input.appointmentId,
    snapshot: built.snapshot,
    source: input.source,
    isTestData: built.isTestData,
  });
}

export async function emitPaymentEvent(
  client: PoolClient,
  input: { tenantId: string; clientId: string; paymentId: string; type: 'payment.recorded' | 'payment.voided'; source: EventSource },
): Promise<string> {
  const built = await buildPaymentSnapshot(client, input.tenantId, input.clientId, input.paymentId);
  if (!built) throw new SnapshotMissingError(`payment ${input.paymentId}`);
  return emitOutboundEvent(client, {
    tenantId: input.tenantId,
    clientId: built.clientId,
    type: input.type,
    entityType: 'payment',
    entityId: input.paymentId,
    snapshot: built.snapshot,
    source: input.source,
    isTestData: built.isTestData,
  });
}

/** conversation.escalated. Returns null (no event) when the conversation has no client — a
 *  workflow not assigned to any business has nobody to deliver for. */
export async function emitConversationEscalated(
  client: PoolClient,
  input: { tenantId: string; conversationId: string; source: EventSource; reasonCode: string | null; detail: string | null },
): Promise<string | null> {
  const built = await buildConversationSnapshot(client, input.tenantId, input.conversationId, {
    at: new Date(),
    reasonCode: input.reasonCode,
    detail: input.detail,
  });
  if (!built) return null;
  return emitOutboundEvent(client, {
    tenantId: input.tenantId,
    clientId: built.clientId,
    type: 'conversation.escalated',
    entityType: 'conversation',
    entityId: input.conversationId,
    snapshot: built.snapshot,
    source: input.source,
    isTestData: built.isTestData,
  });
}
