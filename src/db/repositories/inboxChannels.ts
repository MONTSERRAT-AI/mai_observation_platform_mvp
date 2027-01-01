import { randomBytes, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../client.js';
import { validateOnboardingProgress } from '../../inboxChannels/lifecycle.js';
import type { ChannelAccountDTO, ChannelKind, ChannelOnboardingDTO, ChannelState, ChannelTransport, ConversationChannel, OnboardingSituation, OnboardingStatus, OnboardingStep } from '../../inboxChannels/types.js';

export interface ChannelAccountRow {
  id: string; tenant_id: string; client_id: string; kind: ChannelKind; transport: ChannelTransport;
  label: string; address: string | null; state: ChannelState; external_account_id: string | null;
  waba_id: string | null; access_token_encrypted: string | null; registration_pin_encrypted: string | null;
  connected_at: Date | null; disconnected_at: Date | null; last_verified_at: Date | null;
  webhook_verified_at: Date | null; issue: string | null;
  catalog_authorized_at?: Date | null;
}
interface OnboardingRow {
  id: string; tenant_id: string; client_id: string; account_id: string; situation: OnboardingSituation | null;
  step: OnboardingStep; status: OnboardingStatus; readiness_confirmed: boolean;
  error: string | null; updated_at: Date; created_by: string | null;
  authorization_claimed_at: Date | null;
}
const iso = (d: Date | string | null): string | null => d ? new Date(d).toISOString() : null;
export function toOnboardingDTO(row: OnboardingRow): ChannelOnboardingDTO {
  return { id: row.id, situation: row.situation, step: row.step, status: row.status, readinessConfirmed: row.readiness_confirmed, error: row.error, updatedAt: iso(row.updated_at)! };
}
export function toChannelAccountDTO(row: ChannelAccountRow, onboarding: ChannelOnboardingDTO | null = null): ChannelAccountDTO {
  return { id: row.id, kind: row.kind, label: row.label, address: row.address, state: row.state, transport: row.transport,
    connectedAt: iso(row.connected_at), disconnectedAt: iso(row.disconnected_at), lastVerifiedAt: iso(row.last_verified_at), catalogAuthorizedAt:iso(row.catalog_authorized_at??null), issue: row.issue, onboarding };
}
export async function listChannelAccounts(tenantId: string, clientId: string): Promise<ChannelAccountDTO[]> {
  const r = await query<ChannelAccountRow & { onboarding_row: OnboardingRow | null; coexistence_row: {contacts_state:string;history_state:string;history_progress:number;issue:string|null;updated_at:Date}|null }>(
    `SELECT a.id,a.tenant_id,a.client_id,a.kind,a.transport,a.label,a.address,a.state,
      a.connected_at,a.disconnected_at,a.last_verified_at,a.catalog_authorized_at,a.issue,row_to_json(o) AS onboarding_row,row_to_json(s) AS coexistence_row
     FROM inbox_channel_accounts a
     LEFT JOIN inbox_channel_coexistence s ON s.account_id=a.id AND s.tenant_id=a.tenant_id AND s.client_id=a.client_id
     LEFT JOIN LATERAL (SELECT id,situation,step,status,readiness_confirmed,error,updated_at
       FROM inbox_channel_onboarding WHERE account_id=a.id AND tenant_id=$1 AND client_id=$2
       ORDER BY created_at DESC LIMIT 1) o ON true
     WHERE a.tenant_id=$1 AND a.client_id=$2 ORDER BY a.created_at,a.id`, [tenantId,clientId]);
  return r.rows.map((row) => ({...toChannelAccountDTO(row, row.onboarding_row ? toOnboardingDTO(row.onboarding_row) : null),
    coexistence:row.coexistence_row?{contactsState:row.coexistence_row.contacts_state,historyState:row.coexistence_row.history_state,historyProgress:row.coexistence_row.history_progress,issue:row.coexistence_row.issue,updatedAt:iso(row.coexistence_row.updated_at)!}:null}));
}
/** Private repository primitive: never return this row through an action/route. */
export async function getChannelAccount(tenantId: string, clientId: string, accountId: string): Promise<ChannelAccountRow | null> {
  return (await query<ChannelAccountRow>('SELECT * FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 AND id=$3', [tenantId,clientId,accountId])).rows[0] ?? null;
}
export async function getChannelOnboarding(tenantId: string, clientId: string, onboardingId: string): Promise<OnboardingRow | null> {
  return (await query<OnboardingRow>('SELECT * FROM inbox_channel_onboarding WHERE tenant_id=$1 AND client_id=$2 AND id=$3', [tenantId,clientId,onboardingId])).rows[0] ?? null;
}
export async function startChannelOnboarding(input: { tenantId: string; clientId: string; actorUserId: string; kind: ChannelKind; situation?: OnboardingSituation; accountId?: string }): Promise<ChannelAccountDTO | null> {
  return withTransaction(async (db) => {
    // A client lock serializes repeated clicks before an account exists; no duplicate wizard rows.
    const owner = await db.query('SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 AND is_default=false FOR UPDATE', [input.tenantId,input.clientId]);
    if (!owner.rows.length) return null;
    const existing = await db.query<ChannelAccountRow>(`SELECT * FROM inbox_channel_accounts
      WHERE tenant_id=$1 AND client_id=$2 AND kind=$3
        AND ($4::uuid IS NULL AND state <> 'connected' OR id=$4::uuid)
      ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [input.tenantId,input.clientId,input.kind,input.accountId ?? null]);
    let account = existing.rows[0];
    if (input.accountId && !account) return null;
    if (account?.state === 'connected') return toChannelAccountDTO(account);
    if (!account) {
      account = (await db.query<ChannelAccountRow>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label,state,created_by)
        VALUES($1,$2,$3,$4,'configuring',$5) RETURNING *`, [input.tenantId,input.clientId,input.kind,
        input.kind === 'whatsapp' ? 'WhatsApp del negocio' : input.kind === 'instagram' ? 'Instagram del negocio' : 'Messenger del negocio',input.actorUserId])).rows[0];
    }
    const current = (await db.query<OnboardingRow>(`SELECT * FROM inbox_channel_onboarding WHERE account_id=$1 AND status <> 'completed' FOR UPDATE`, [account.id])).rows[0];
    let onboarding = current;
    if (!onboarding) onboarding = (await db.query<OnboardingRow>(`INSERT INTO inbox_channel_onboarding(tenant_id,client_id,account_id,situation,created_by)
      VALUES($1,$2,$3,$4,$5) RETURNING *`, [input.tenantId,input.clientId,account.id,input.situation ?? null,input.actorUserId])).rows[0];
    // Resume preserves saved step and evidence; a disconnected account's historical identity stays.
    if (account.state === 'never_connected') {
      account = (await db.query<ChannelAccountRow>(`UPDATE inbox_channel_accounts SET state='configuring',updated_at=now() WHERE id=$1 RETURNING *`, [account.id])).rows[0];
    }
    return toChannelAccountDTO(account,toOnboardingDTO(onboarding));
  });
}
export async function saveChannelOnboarding(input: {tenantId:string;clientId:string;onboardingId:string;step:number;situation?:OnboardingSituation;readinessConfirmed?:boolean}): Promise<{ok:true;onboarding:ChannelOnboardingDTO}|{ok:false;error:string}> {
  return withTransaction(async (db) => {
    const row = (await db.query<OnboardingRow>('SELECT * FROM inbox_channel_onboarding WHERE tenant_id=$1 AND client_id=$2 AND id=$3 FOR UPDATE',[input.tenantId,input.clientId,input.onboardingId])).rows[0];
    if (!row) return {ok:false,error:'No se encontró esta configuración.'};
    if(row.authorization_claimed_at&&row.status==='awaiting_meta')return {ok:false,error:'La autorización se está comprobando. Espera el resultado antes de cambiar este paso.'};
    const valid = validateOnboardingProgress(toOnboardingDTO(row),input);
    if (!valid.ok) return valid;
    const saved = (await db.query<OnboardingRow>(`UPDATE inbox_channel_onboarding SET step=$4,situation=$5,readiness_confirmed=$6,status='in_progress',error=NULL,updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 RETURNING *`, [input.tenantId,input.clientId,input.onboardingId,valid.step,valid.situation,valid.readinessConfirmed])).rows[0];
    return {ok:true,onboarding:toOnboardingDTO(saved)};
  });
}
export async function prepareChannelAuthorization(input: {tenantId:string;clientId:string;onboardingId:string;actorUserId:string}): Promise<{state:string;onboarding:ChannelOnboardingDTO}|null> {
  const state=randomBytes(32).toString('base64url');
  const hash=createHash('sha256').update(state).digest('hex');
  const r=await query<OnboardingRow>(`UPDATE inbox_channel_onboarding SET oauth_state_hash=$4,oauth_expires_at=now()+interval '15 minutes',authorization_claimed_at=NULL,
    created_by=$5,status='awaiting_meta',error=NULL,updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND step=3 AND readiness_confirmed AND situation IS NOT NULL
      AND status IN ('in_progress','awaiting_meta','cancelled') AND authorization_claimed_at IS NULL RETURNING *`,[input.tenantId,input.clientId,input.onboardingId,hash,input.actorUserId]);
  return r.rows[0]?{state,onboarding:toOnboardingDTO(r.rows[0])}:null;
}
/** Atomic one-use OAuth claim, bound to the current tenant/client/admin and a short expiry. */
export async function claimChannelAuthorization(input: {tenantId:string;clientId:string;onboardingId:string;actorUserId:string;state:string}): Promise<OnboardingRow|null> {
  const hash=createHash('sha256').update(input.state).digest('hex');
  const r=await query<OnboardingRow>(`UPDATE inbox_channel_onboarding SET authorization_claimed_at=now(),updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND created_by=$4 AND status='awaiting_meta'
      AND oauth_state_hash=$5 AND oauth_expires_at>now() AND authorization_claimed_at IS NULL RETURNING *`,
  [input.tenantId,input.clientId,input.onboardingId,input.actorUserId,hash]);
  return r.rows[0]??null;
}
export async function recordChannelOnboardingError(tenantId:string,clientId:string,onboardingId:string,error:string):Promise<void>{
  await query(`UPDATE inbox_channel_onboarding SET error=$4,
    status=CASE WHEN status='awaiting_meta' AND authorization_claimed_at IS NOT NULL THEN 'in_progress' ELSE status END,
    authorization_claimed_at=NULL,oauth_state_hash=NULL,oauth_expires_at=NULL,updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND status NOT IN ('verification_pending','completed')`,[tenantId,clientId,onboardingId,error.slice(0,500)]);
}
export async function cancelChannelAuthorization(tenantId:string,clientId:string,onboardingId:string,error:string):Promise<void>{
  await query(`UPDATE inbox_channel_onboarding SET status='cancelled',oauth_state_hash=NULL,oauth_expires_at=NULL,error=$4,updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND status='awaiting_meta' AND authorization_claimed_at IS NULL`,[tenantId,clientId,onboardingId,error.slice(0,500)]);
}
/** Reserve the verified identity and encrypted setup secrets BEFORE mutating Meta.
 * A network timeout during phone registration must not lose its generated 2FA PIN.
 * This does not confirm registration, delivery or connected state. */
export async function reservePendingMetaIdentity(input:{tenantId:string;clientId:string;onboardingId:string;phoneNumberId:string;wabaId:string;tokenEncrypted:string;pinEncrypted?:string}):Promise<boolean>{
  const r=await query(`UPDATE inbox_channel_accounts a SET external_account_id=$4,waba_id=$5,access_token_encrypted=$6,
    registration_pin_encrypted=COALESCE($7,registration_pin_encrypted),updated_at=now()
    FROM inbox_channel_onboarding o WHERE o.account_id=a.id AND o.tenant_id=a.tenant_id AND o.client_id=a.client_id
      AND a.tenant_id=$1 AND a.client_id=$2 AND o.id=$3 AND o.status='awaiting_meta' AND o.authorization_claimed_at IS NOT NULL
      AND a.state<>'connected' AND (a.external_account_id IS NULL OR a.external_account_id=$4)`,
    [input.tenantId,input.clientId,input.onboardingId,input.phoneNumberId,input.wabaId,input.tokenEncrypted,input.pinEncrypted??null]);
  return !!r.rowCount;
}
export async function persistVerifiedMetaAuthorization(input:{tenantId:string;clientId:string;onboardingId:string;phoneNumberId:string;wabaId:string;label:string;address:string;tokenEncrypted:string;pinEncrypted?:string;messagingAuthorized?:boolean}):Promise<ChannelAccountDTO|null>{
  return withTransaction(async(db)=>{
    const session=(await db.query<OnboardingRow>(`SELECT * FROM inbox_channel_onboarding WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND authorization_claimed_at IS NOT NULL AND status='awaiting_meta' FOR UPDATE`,[input.tenantId,input.clientId,input.onboardingId])).rows[0];
    if(!session)return null;
    // A reconnect cannot silently replace a previously connected phone number.
    const r=await db.query<ChannelAccountRow>(`UPDATE inbox_channel_accounts SET external_account_id=$4,waba_id=$5,label=$6,address=$7,
      access_token_encrypted=$8,registration_pin_encrypted=$9,state=CASE WHEN $10 THEN 'verification_pending' ELSE 'attention' END,last_verified_at=now(),catalog_authorized_at=now(),webhook_verified_at=NULL,
      issue=CASE WHEN $10 THEN 'Falta recibir un mensaje de prueba en el webhook oficial para comprobar la recepción.'
        ELSE 'Meta autorizó consultar plantillas, pero falta el permiso de mensajería. La agencia debe completar la autorización antes de recibir o enviar.' END,updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state <> 'connected'
        AND (external_account_id IS NULL OR external_account_id=$4) RETURNING *`,[input.tenantId,input.clientId,session.account_id,input.phoneNumberId,input.wabaId,input.label,input.address,input.tokenEncrypted,input.pinEncrypted??null,input.messagingAuthorized!==false]);
    if(!r.rows[0])return null;
    const o=(await db.query<OnboardingRow>(`UPDATE inbox_channel_onboarding SET step=CASE WHEN $2 THEN 4 ELSE 3 END,
      status=CASE WHEN $2 THEN 'verification_pending' ELSE 'in_progress' END,oauth_state_hash=NULL,oauth_expires_at=NULL,authorization_claimed_at=NULL,
      error=CASE WHEN $2 THEN NULL ELSE 'El catálogo quedó autorizado, pero falta el permiso de mensajería. Revisa los permisos con la agencia y vuelve a autorizar.' END,updated_at=now() WHERE id=$1 RETURNING *`,[session.id,input.messagingAuthorized!==false])).rows[0];
    return toChannelAccountDTO(r.rows[0],toOnboardingDTO(o));
  });
}
export async function disconnectChannelAccount(tenantId:string,clientId:string,accountId:string):Promise<boolean>{
  return withTransaction(async(db)=>{
    const r=await db.query(`UPDATE inbox_channel_accounts SET state=CASE WHEN connected_at IS NULL THEN 'never_connected' ELSE 'disconnected' END,
      access_token_encrypted=NULL,registration_pin_encrypted=NULL,catalog_authorized_at=NULL,disconnected_at=now(),issue=NULL,updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3`,[tenantId,clientId,accountId]);
    if(!r.rowCount)return false;
    await db.query(`UPDATE inbox_channel_onboarding SET status='cancelled',step=LEAST(step,3),authorization_claimed_at=NULL,oauth_state_hash=NULL,oauth_expires_at=NULL,error=NULL,updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3 AND status <> 'completed'`,[tenantId,clientId,accountId]);
    return true;
  });
}
const safeChannelSelect=`a.id AS "accountId",a.kind,a.label,a.address,a.state,a.transport`;
export async function listConversationChannels(tenantId:string,clientId:string,conversationIds:readonly string[]):Promise<Map<string,ConversationChannel>>{
  if(!conversationIds.length)return new Map();
  const r=await query<ConversationChannel & {conversation_id:string}>(`SELECT cc.conversation_id,${safeChannelSelect}
    FROM inbox_channel_conversations cc JOIN inbox_channel_accounts a ON a.id=cc.account_id AND a.tenant_id=cc.tenant_id AND a.client_id=cc.client_id
    WHERE cc.tenant_id=$1 AND cc.client_id=$2 AND cc.conversation_id=ANY($3::uuid[])`,[tenantId,clientId,conversationIds]);
  return new Map(r.rows.map(({conversation_id,...channel})=>[conversation_id,channel]));
}
export async function getConversationChannel(tenantId:string,clientId:string,conversationId:string):Promise<ConversationChannel|null>{
  return (await listConversationChannels(tenantId,clientId,[conversationId])).get(conversationId)??null;
}
/**
 * saas-B — how a linked conversation's thread relates to its Meta connection: the connection's own
 * `inbox-channel:<id>` namespace ('own'), the connection's configured thread_namespace — a client's
 * n8n workflow, linked since #219 ('workflow') — or neither ('other'). null = not linked to Meta.
 */
export async function linkedThreadKind(tenantId:string,clientId:string,conversationId:string):Promise<{kind:'own'|'workflow'|'other';namespace:string;conversationRef:string}|null>{
  const r=await query<{kind:'own'|'workflow'|'other';namespace:string;conversation_ref:string}>(`SELECT c.n8n_workflow_id AS namespace,c.conversation_ref,
      CASE WHEN c.n8n_workflow_id='inbox-channel:'||a.id::text THEN 'own'
           WHEN a.thread_namespace IS NOT NULL AND c.n8n_workflow_id=a.thread_namespace THEN 'workflow' ELSE 'other' END AS kind
    FROM inbox_channel_conversations cc JOIN inbox_channel_accounts a ON a.id=cc.account_id AND a.tenant_id=cc.tenant_id AND a.client_id=cc.client_id
    JOIN conversations c ON c.id=cc.conversation_id AND c.tenant_id=cc.tenant_id
    WHERE cc.tenant_id=$1 AND cc.client_id=$2 AND cc.conversation_id=$3 AND a.transport='meta'`,[tenantId,clientId,conversationId]);
  const row=r.rows[0];return row?{kind:row.kind,namespace:row.namespace,conversationRef:row.conversation_ref}:null;
}
/**
 * saas-4A-2 — the ONE connected WhatsApp connection (Meta) of this client whose `thread_namespace` is
 * this n8n workflow namespace (Gallery's connection once it exists), as a channel view. null when there
 * is none or more than one: the Inbox never guesses which number answers a thread.
 */
export async function findThreadNamespaceChannel(tenantId:string,clientId:string,namespace:string):Promise<ConversationChannel|null>{
  const r=await query<ConversationChannel>(`SELECT ${safeChannelSelect} FROM inbox_channel_accounts a
    WHERE a.tenant_id=$1 AND a.client_id=$2 AND a.thread_namespace=$3 AND a.transport='meta' AND a.kind='whatsapp' AND a.state='connected'
    ORDER BY a.id LIMIT 2`,[tenantId,clientId,namespace]);
  return r.rows.length===1?r.rows[0]:null;
}
/**
 * saas-4A-3 — the client's WhatsApp connections that may READ the template catalog: the same rule as
 * getChannelCatalogCredentials (src/inboxChannels/credentials.ts; keep them in step). No token here.
 */
const CATALOG_CANDIDATE_WHERE=`a.kind='whatsapp' AND a.transport='meta' AND a.state IN ('verification_pending','connected','attention')
    AND COALESCE(a.catalog_authorized_at,a.last_verified_at) IS NOT NULL AND a.waba_id IS NOT NULL AND a.external_account_id IS NOT NULL
    AND a.access_token_encrypted IS NOT NULL`;
export interface CatalogCandidateAccount{id:string;label:string|null;address:string|null;waba_id:string;state:string;thread_namespace:string|null}
export async function listCatalogCandidateAccounts(tenantId:string,clientId:string):Promise<CatalogCandidateAccount[]>{
  const r=await query<CatalogCandidateAccount>(`SELECT a.id,a.label,a.address,a.waba_id,a.state,a.thread_namespace FROM inbox_channel_accounts a
    WHERE a.tenant_id=$1 AND a.client_id=$2 AND ${CATALOG_CANDIDATE_WHERE}
    ORDER BY (a.state='connected') DESC,(a.thread_namespace IS NOT NULL) DESC,a.id`,[tenantId,clientId]);
  return r.rows;
}
/** saas-4A-3 — clients with such a connection whose catalog state does not exist yet (the daily sweep seeds them). */
export async function listClientsWithCatalogCandidatesWithoutState(limit:number):Promise<{tenant_id:string;client_id:string}[]>{
  const r=await query<{tenant_id:string;client_id:string}>(`SELECT DISTINCT a.tenant_id,a.client_id FROM inbox_channel_accounts a
    WHERE ${CATALOG_CANDIDATE_WHERE}
      AND NOT EXISTS (SELECT 1 FROM whatsapp_template_catalog_state s WHERE s.tenant_id=a.tenant_id AND s.client_id=a.client_id)
    LIMIT $1`,[limit]);
  return r.rows;
}
/**
 * saas-4A-4 — the client's WhatsApp connections that may SEND (the same rule as getChannelCredentials
 * in src/inboxChannels/credentials.ts; keep them in step). No token here.
 */
export interface SendableAccount{id:string;phone_number_id:string;thread_namespace:string|null}
export async function listSendableWhatsappAccounts(tenantId:string,clientId:string,db?:PoolClient):Promise<SendableAccount[]>{
  const run = db ? db.query.bind(db) : query;
  const r=await run<SendableAccount>(`SELECT a.id,a.external_account_id AS phone_number_id,a.thread_namespace FROM inbox_channel_accounts a
    WHERE a.tenant_id=$1 AND a.client_id=$2 AND a.kind='whatsapp' AND a.transport='meta' AND a.state='connected'
      AND a.last_verified_at IS NOT NULL AND a.webhook_verified_at IS NOT NULL AND a.waba_id IS NOT NULL
      AND a.external_account_id IS NOT NULL AND a.access_token_encrypted IS NOT NULL
    ORDER BY a.id`,[tenantId,clientId]);
  return r.rows;
}
export async function getConversationRecipient(tenantId:string,clientId:string,conversationId:string,accountId:string):Promise<string|null>{
  const r=await query<{recipient_address:string}>(`SELECT recipient_address FROM inbox_channel_conversations WHERE tenant_id=$1 AND client_id=$2 AND conversation_id=$3 AND account_id=$4`,[tenantId,clientId,conversationId,accountId]);
  return r.rows[0]?.recipient_address??null;
}

/** Only called from the authenticated ingress transaction. Explicit association, never contact metadata.
 * ON CONFLICT without a target: two concurrent deliveries of the same message race on BOTH unique keys
 * (conversation_id, and account_id + recipient_address); a targeted ON CONFLICT only absorbs its own
 * key, so the loser raised a unique violation (a 503 Meta retried). The «same» check below still
 * refuses a link to another account or recipient.
 * saas-B: the thread is the connection's own `inbox-channel:<id>` namespace, or the connection's
 * configured thread_namespace (its client's n8n workflow id — the ingress checked the owner first). */
export async function associateChannelConversation(db:PoolClient,input:{tenantId:string;clientId:string;accountId:string;conversationId:string;recipientAddress:string}):Promise<boolean>{
  const r=await db.query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address)
    SELECT $1,$2,$3,c.id,$5 FROM conversations c
    JOIN inbox_channel_accounts a ON a.id=$3 AND a.tenant_id=$1 AND a.client_id=$2
    WHERE c.id=$4 AND c.tenant_id=$1 AND (c.n8n_workflow_id='inbox-channel:'||a.id::text OR (a.thread_namespace IS NOT NULL AND c.n8n_workflow_id=a.thread_namespace))
    ON CONFLICT DO NOTHING RETURNING conversation_id`,[input.tenantId,input.clientId,input.accountId,input.conversationId,input.recipientAddress]);
  if(r.rowCount)return true;
  const same=await db.query(`SELECT 1 FROM inbox_channel_conversations WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3 AND conversation_id=$4 AND recipient_address=$5`,[input.tenantId,input.clientId,input.accountId,input.conversationId,input.recipientAddress]);
  return !!same.rowCount;
}

/**
 * saas-ES — did the phone `digits` write to this connection's number in the last 24 hours (Meta's
 * customer-service window)? The Dueño's text test send only reaches such a phone. Matched by the
 * thread's recipient on THIS connection, or by the thread contact's phone identity. Not ownership:
 * a yes/no for one account the caller already holds.
 */
export async function phoneWroteInLast24Hours(tenantId:string,clientId:string,accountId:string,digits:string):Promise<boolean>{
  const r=await query(`SELECT 1 FROM inbox_channel_conversations cc
       JOIN conversations c ON c.id=cc.conversation_id AND c.tenant_id=cc.tenant_id
      WHERE cc.tenant_id=$1 AND cc.client_id=$2 AND cc.account_id=$3
        AND c.last_user_message_at > now() - interval '24 hours'
        AND (cc.recipient_address=$4 OR EXISTS (SELECT 1 FROM contact_identities ci
              WHERE ci.contact_id=c.contact_id AND ci.tenant_id=cc.tenant_id AND ci.client_id=cc.client_id
                AND ci.kind='phone' AND ci.value='+'||$4))
      LIMIT 1`,[tenantId,clientId,accountId,digits]);
  return (r.rowCount??0)>0;
}
