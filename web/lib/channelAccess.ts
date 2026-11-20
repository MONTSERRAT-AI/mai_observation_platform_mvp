import 'server-only';
import { gateClientModule } from './clientModuleAccess';
import { sameOrigin } from './outboundApi';
import { can, hasFullAccess, type AccessScope } from './access';
import { listChannelAccounts } from '@worker/db/repositories/inboxChannels.js';
import { listLegacyWhatsAppLines } from '@worker/db/repositories/legacyWhatsAppLines.js';
import { channelAvailability } from '@worker/inboxChannels/meta.js';

export type ChannelAccessContext={tenantId:string;clientId:string;actorUserId:string;scope:AccessScope};
export async function resolveChannelAccess(clientId:string,manage=false):Promise<{ok:true;context:ChannelAccessContext}|{ok:false;error:string}>{
  const gate=await gateClientModule(clientId,'inbox',manage?'inbox.channels.manage':'inbox.view','Este negocio no está disponible o Inbox no está habilitado.');
  return gate.ok?{ok:true,context:{tenantId:gate.context.scope.tenantId,clientId,actorUserId:gate.context.scope.userId,scope:gate.context.scope}}:gate;
}
/** Called only after the page, action or API has gated inbox.view for this client. */
export async function readChannelSettings(scope: AccessScope, clientId: string) {
  const [accounts, legacyLines] = await Promise.all([
    listChannelAccounts(scope.tenantId, clientId),
    listLegacyWhatsAppLines(scope.tenantId, clientId),
  ]);
  const canManage = can(scope, 'inbox.channels.manage', clientId);
  return { accounts, legacyLines, availability: channelAvailability(), canManage, canDeclareLegacy: canManage && hasFullAccess(scope) };
}
export async function withChannelAccess(req:Request,clientId:string,opts:{mutation:boolean},fn:(ctx:ChannelAccessContext)=>Promise<Response>):Promise<Response>{
  if(opts.mutation&&!sameOrigin(req))return Response.json({error:'Solicitud no autorizada.'},{status:403});
  const result=await resolveChannelAccess(clientId,opts.mutation);
  if(!result.ok)return Response.json({error:result.error},{status:404,headers:{'Cache-Control':'no-store'}});
  return fn(result.context);
}
