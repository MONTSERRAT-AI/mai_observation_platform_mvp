import 'server-only';
import { gateClientModule } from './clientModuleAccess';
import { sameOrigin } from './outboundApi';
import type { AccessScope } from './access';

export type ChannelAccessContext={tenantId:string;clientId:string;actorUserId:string;scope:AccessScope};
export async function resolveChannelAccess(clientId:string,manage=false):Promise<{ok:true;context:ChannelAccessContext}|{ok:false;error:string}>{
  const gate=await gateClientModule(clientId,'inbox',manage?'inbox.channels.manage':'inbox.view','Este negocio no está disponible o Inbox no está habilitado.');
  return gate.ok?{ok:true,context:{tenantId:gate.context.scope.tenantId,clientId,actorUserId:gate.context.scope.userId,scope:gate.context.scope}}:gate;
}
export async function withChannelAccess(req:Request,clientId:string,opts:{mutation:boolean},fn:(ctx:ChannelAccessContext)=>Promise<Response>):Promise<Response>{
  if(opts.mutation&&!sameOrigin(req))return Response.json({error:'Solicitud no autorizada.'},{status:403});
  const result=await resolveChannelAccess(clientId,opts.mutation);
  if(!result.ok)return Response.json({error:result.error},{status:404,headers:{'Cache-Control':'no-store'}});
  return fn(result.context);
}
