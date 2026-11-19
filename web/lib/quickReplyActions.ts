"use server";
import { getAccessScope, can } from './access';
import { checkInboxAccess, isUuid } from './inboxData';
import { listQuickReplies,saveQuickReply,deleteQuickReply } from '@worker/db/repositories/inboxQuickReplies.js';

export async function loadQuickReplies(clientId:string) {
  const scope=await getAccessScope();
  if(!isUuid(clientId)||await checkInboxAccess(scope,clientId,'inbox.view')!=='ok') return {ok:false as const,error:'No tienes acceso a estas respuestas.'};
  return {ok:true as const,replies:await listQuickReplies(scope.tenantId,clientId),canManage:can(scope,'inbox.supervise',clientId)};
}
export async function saveQuickReplyAction(clientId:string,input:{id?:string;title:string;body:string}) {
  const scope=await getAccessScope();
  if(!isUuid(clientId)||(await checkInboxAccess(scope,clientId,'inbox.reply')!=='ok'||!can(scope,'inbox.supervise',clientId))) return {ok:false as const,error:'Necesitas permiso de supervisión del Inbox para gestionar respuestas.'};
  if(!input||typeof input.title!=='string'||typeof input.body!=='string'||!input.title.trim()||input.title.trim().length>80||!input.body.trim()||input.body.trim().length>4000||(input.id&&!isUuid(input.id))) return {ok:false as const,error:'Escribe un nombre (hasta 80 caracteres) y una respuesta (hasta 4000 caracteres).'};
  const saved=await saveQuickReply({tenantId:scope.tenantId,clientId,id:input.id,title:input.title.trim(),body:input.body.trim()});
  return saved?{ok:true as const}:{ok:false as const,error:'La respuesta ya no está disponible.'};
}
export async function deleteQuickReplyAction(clientId:string,id:string) {
  const scope=await getAccessScope();
  if(!isUuid(clientId)||!isUuid(id)||(await checkInboxAccess(scope,clientId,'inbox.reply')!=='ok'||!can(scope,'inbox.supervise',clientId))) return {ok:false as const,error:'No tienes permiso para eliminar esta respuesta.'};
  await deleteQuickReply(scope.tenantId,clientId,id); return {ok:true as const};
}
