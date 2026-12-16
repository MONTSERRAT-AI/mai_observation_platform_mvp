import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db/client.js';
import { decrypt } from '../crypto.js';
import { engineAvailability, getAssistantMode } from '../assistant/mode.js';
import { readMetaBaseConfiguration, type MetaBaseConfiguration } from '../inboxChannels/meta.js';
import { ENTRY_PATH, isOwnEntryUrl, maiPublicUrl } from '../ops/publicUrl.js';
import { getClientConnection, insertConnectionLog, type ConnectionRow } from '../db/repositories/whatsappConnections.js';
import { createConnectionGraph, type ConnectionGraph } from './graph.js';
import { createEntryGraph, type EntryGraph } from './entryGraph.js';
import type { StaffConnectionDTO } from './types.js';
import { NOT_CONFIGURED, toStaffDTO, type ConnectionError } from './whatsapp.js';
import { ownedBy, ownerJoin } from '../conversations/owner.js';

/**
 * saas-C2-4 — «Mover entrada a MAI», «Devolver entrada a n8n» and «Restaurar entrada»: where Meta
 * delivers a connected number's messages (design saas-1 §5.3 steps C2 and V1, §5.4 «Restaurar
 * entrada»; procedure docs/saas/produccion/4-cambio-de-gallery.md). The same steps as the staging
 * test-number script (src/saas/testNumberOverride.ts), for any connection, from the staff page:
 *
 *   1. read the number's webhook configuration and the account's subscription BEFORE writing;
 *   2. one write on the number (src/connections/entryGraph.ts — never the account, never the app);
 *   3. read back until Meta shows the expected state (a few tries);
 *   4. only then record the route on the connection (webhook_route + webhook_override_set_at), so
 *      the entry watcher (src/watcher/entryWatcher.ts) compares Meta with what MAI believes;
 *   5. one entry in the connection's history either way (who, before, after) — never a URL in clear.
 *
 * Rules:
 *  - move / restore need someone to answer what arrives: the client on «mai» with an engine
 *    available (otherwise the messages would land in MAI with nobody answering), a connection
 *    «lista para enviar» or «conectada», the MAI app subscribed to the number's account, and — when
 *    the client already has conversations in its n8n workflows — the n8n threads set (C2-1), or every
 *    customer would get a new thread. A foreign override (not this environment's entry) is never
 *    overwritten by «Mover»; «Restaurar» exists for exactly the case where the recorded override was
 *    removed or changed by someone else.
 *  - return is the way back and is never blocked by the switch, the state or the namespace: it only
 *    removes THIS environment's override (a foreign one is reported, not touched).
 *  - an account routed by Embedded Signup ('waba_override') is not moved from here.
 * Every operation runs under the connection's row lock and the assistant switch's lock, so a switch
 * change or a second click waits for it and then finds the new state.
 */

export type EntryAction = 'move' | 'return' | 'restore';
type UrlKind = 'own' | 'none' | 'other';
type Snapshot = { phone: UrlKind; waba: UrlKind; appSubscribed: boolean };

export interface ChangeEntryInput {
  tenantId: string;
  clientId: string;
  actorUserId: string;
  accountId: string;
  action: unknown;
  fetcher?: typeof fetch;
  /** Waits between read-backs (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}
export type ChangeEntryResult =
  | { ok: true; changed: boolean; connection: StaffConnectionDTO }
  | ConnectionError;

const READ_BACK_WAITS_MS = [0, 1500, 3000];
const err = (code: string, error: string): ConnectionError => ({ ok: false, code, error });
const kindOf = (url: unknown): UrlKind => (typeof url !== 'string' || !url ? 'none' : isOwnEntryUrl(url) ? 'own' : 'other');

async function snapshot(graph: ConnectionGraph, row: ConnectionRow, config: MetaBaseConfiguration): Promise<Snapshot | null> {
  const phone = await graph.get(row.external_account_id!, { fields: 'webhook_configuration' });
  if (!phone.ok) return null;
  const wc = (phone.body.webhook_configuration ?? {}) as Record<string, unknown>;
  const subs = await graph.get(`${row.waba_id}/subscribed_apps`);
  if (!subs.ok) return null;
  const data = Array.isArray(subs.body.data) ? (subs.body.data as Record<string, unknown>[]) : [];
  const mine = data.find((d) => String((d.whatsapp_business_api_data as Record<string, unknown> | undefined)?.id ?? '') === config.appId);
  return { phone: kindOf(wc.phone_number), waba: kindOf(wc.whatsapp_business_account ?? mine?.override_callback_uri), appSubscribed: mine !== undefined };
}

const ACTION_CODE: Record<EntryAction, string> = { move: 'moved', return: 'returned', restore: 'restored' };
const ACTION_DONE: Record<EntryAction, string> = {
  move: 'Entrada movida a MAI: Meta entrega los mensajes de este número a MAI (desvío por número).',
  return: 'Entrada devuelta a n8n: el número ya no tiene desvío y sus mensajes vuelven por la app de MAI hacia n8n.',
  restore: 'Entrada restaurada: el desvío del número vuelve a apuntar a MAI.',
};
const KIND_WORD: Record<UrlKind, string> = { own: 'MAI', none: 'sin desvío', other: 'otra dirección' };

export async function changeEntry(input: ChangeEntryInput): Promise<ChangeEntryResult> {
  const action = input.action;
  if (action !== 'move' && action !== 'return' && action !== 'restore') return err('invalid_input', 'Acción no válida.');
  const config = readMetaBaseConfiguration();
  if (!config) return err('meta_not_configured', NOT_CONFIGURED);
  const publicUrl = maiPublicUrl();
  const ownEntry = publicUrl ? `${publicUrl}${ENTRY_PATH}` : null;
  if (action !== 'return' && (!ownEntry || !isOwnEntryUrl(ownEntry))) {
    return err('no_public_url', 'Este servidor no sabe su propia dirección pública (MAI_PUBLIC_URL o BETTER_AUTH_URL). No se llamó a Meta.');
  }
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const done = await withTransaction(async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('client_assistant_settings:' || $1, 0))`, [input.clientId]);
    const row = await getClientConnection(input.tenantId, input.clientId, input.accountId, db, true);
    if (!row) return err('not_found', 'No se encontró esta conexión.');
    if (!row.access_token_encrypted || !row.external_account_id || !row.waba_id) return err('not_ready', 'Primero tienen que pasar las comprobaciones 1 a 5.');
    if (row.webhook_route === 'waba_override') return err('waba_route', 'Esta cuenta entra entera por MAI desde su alta con «Conectar WhatsApp». Su entrada no se cambia desde aquí.');

    if (action === 'move' && row.webhook_route !== 'app') return err('already_moved', 'La entrada ya está registrada en MAI. Si el vigía avisó que cambió, usa «Restaurar entrada».');
    if (action === 'restore' && row.webhook_route !== 'phone_override') return err('not_moved', 'La entrada no está registrada en MAI: no hay nada que restaurar. Usa «Mover entrada a MAI».');
    if (action !== 'return') {
      const ready = row.state === 'connected' || (row.state === 'verification_pending' && row.send_verified_at !== null);
      if (!ready) return err('not_ready', 'La conexión tiene que estar «Lista para enviar» o «Conectada».');
      const mode = await getAssistantMode(input.tenantId, input.clientId, db);
      if (mode !== 'mai' || !engineAvailability(input.clientId).available) {
        return err('assistant_not_mai', 'Primero pasa el interruptor a «MAI responde». Si los mensajes llegaran a MAI con n8n respondiendo, nadie los contestaría.');
      }
      if (!row.thread_namespace) {
        const n8nHistory = await db.query(
          `SELECT 1 FROM conversations c ${ownerJoin('c')}
            WHERE c.tenant_id=$1 AND own.via='workflow' AND ${ownedBy('own', '$2')} LIMIT 1`, [input.tenantId, input.clientId]);
        if (n8nHistory.rows.length) return err('namespace_missing', 'Este negocio ya tiene conversaciones en n8n. Pon primero los «Hilos de n8n», o cada cliente empezaría una conversación nueva.');
      }
    }

    let token: string;
    try { token = decrypt(row.access_token_encrypted); } catch { return err('token_unreadable', 'El token guardado no se puede leer con la clave de este servidor. Pega un token nuevo.'); }
    const graph = createConnectionGraph({ config, token, phoneNumberId: row.external_account_id, fetcher: input.fetcher });
    const before = await snapshot(graph, row, config);
    if (!before) return err('meta_unreadable', 'No se pudo leer la configuración del número en Meta. No se cambió nada; vuelve a intentar en unos minutos.');

    const runId = randomUUID();
    const log = (ok: boolean, code: string, reason: string, after: Snapshot | null) => insertConnectionLog({
      tenantId: input.tenantId, clientId: input.clientId, accountId: row.id, runId, source: 'entry', step: null, ok, code, reason,
      detail: { action, before: before.phone, after: after?.phone ?? null, account: before.waba, recorded: row.webhook_route }, actorUserId: input.actorUserId,
    }, db);
    const record = async (route: 'app' | 'phone_override') => db.query(
      `UPDATE inbox_channel_accounts SET webhook_route=$4, webhook_override_set_at=CASE WHEN $4='phone_override' THEN now() ELSE NULL END, updated_at=now()
        WHERE tenant_id=$1 AND client_id=$2 AND id=$3`, [input.tenantId, input.clientId, row.id, route]);

    const want: UrlKind = action === 'return' ? 'none' : 'own';
    if (action === 'return' && before.phone === 'other') {
      return err('override_elsewhere', 'El desvío del número apunta a otra dirección, no a MAI. No se toca desde aquí: revísalo en Meta.');
    }
    if (action === 'move' && before.phone === 'other') {
      return err('override_elsewhere', 'El número ya tiene un desvío a otra dirección. Revísalo en Meta antes de mover la entrada.');
    }
    if (action !== 'return' && !before.appSubscribed) {
      return err('app_unsubscribed', 'La app de MAI no está suscrita a la cuenta de este número: sin eso, Meta no entrega nada. Vuelve a comprobar la conexión y pulsa «Suscribir la app».');
    }
    if (action !== 'return' && before.waba === 'other') {
      return err('waba_override_elsewhere', 'La cuenta de este número tiene un desvío a otra dirección. Revísalo en Meta antes de mover la entrada.');
    }

    // Meta already shows the wanted state (e.g. a previous click that Meta confirmed late): record it.
    // «Restaurar» never takes this shortcut (operator, 2026-12-16): it always writes MAI's own
    // address again and reads it back, so every press is a real, confirmed write in the history.
    if (before.phone === want && action !== 'restore') {
      const route = want === 'own' ? 'phone_override' : 'app';
      if (row.webhook_route === route) return { ok: true as const, changed: false };
      await record(route);
      await log(true, ACTION_CODE[action], `${ACTION_DONE[action]} Meta ya lo mostraba; se registró en MAI.`, before);
      return { ok: true as const, changed: true };
    }

    const writer: EntryGraph = createEntryGraph({ config, token, phoneNumberId: row.external_account_id, fetcher: input.fetcher });
    const wrote = want === 'own' ? await writer.setNumberOverride(ownEntry!, config.webhookVerifyToken) : await writer.removeNumberOverride();
    if (!wrote.ok) {
      const reason = wrote.kind === 'blocked'
        ? 'En pruebas solo se habla con Meta para los números de STAGING_META_PHONE_ALLOW. No se llamó a Meta.'
        : `Meta no aceptó el cambio${wrote.kind === 'graph' ? ` (código ${wrote.code ?? wrote.status})` : ''}. No se cambió nada en MAI.`;
      await log(false, wrote.kind === 'blocked' ? 'staging_blocked' : 'meta_rejected', reason, null);
      return { ok: false as const, code: 'meta_rejected', error: reason, logged: true };
    }
    let after: Snapshot | null = null;
    for (const wait of READ_BACK_WAITS_MS) {
      if (wait) await sleep(wait);
      after = await snapshot(graph, row, config);
      if (after?.phone === want) break;
    }
    if (after?.phone !== want) {
      const reason = `Meta aceptó el cambio pero todavía muestra «${KIND_WORD[after?.phone ?? before.phone]}». No se registró nada en MAI: espera un minuto y vuelve a pulsar; si ya quedó, solo se registra.`;
      await log(false, 'not_confirmed', reason, after);
      return { ok: false as const, code: 'not_confirmed', error: reason, logged: true };
    }
    await record(want === 'own' ? 'phone_override' : 'app');
    const done = action === 'restore' && before.phone === 'own'
      ? `${ACTION_DONE.restore} Ya apuntaba a MAI: se volvió a escribir y Meta lo confirmó.`
      : ACTION_DONE[action];
    await log(true, ACTION_CODE[action], done, after);
    return { ok: true as const, changed: true };
  });

  // A refusal decided before any call writes nothing; a Meta failure is logged (and committed) above.
  if (!done.ok) return { ok: false, code: done.code, error: done.error };
  const fresh = await getClientConnection(input.tenantId, input.clientId, input.accountId);
  if (!fresh) return err('not_found', 'No se encontró esta conexión.');
  return { ok: true, changed: done.changed, connection: await toStaffDTO(fresh) };
}
