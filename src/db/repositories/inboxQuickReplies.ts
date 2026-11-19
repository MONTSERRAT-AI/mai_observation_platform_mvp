import { query } from '../client.js';

export interface QuickReplyRow { id:string; title:string; body:string }
export async function listQuickReplies(tenantId:string,clientId:string):Promise<QuickReplyRow[]> {
  return (await query<QuickReplyRow>('SELECT id,title,body FROM inbox_quick_replies WHERE tenant_id=$1 AND client_id=$2 ORDER BY title,id',[tenantId,clientId])).rows;
}
export async function saveQuickReply(input:{tenantId:string;clientId:string;id?:string;title:string;body:string}):Promise<boolean> {
  const values=[input.tenantId,input.clientId,input.title,input.body];
  if(input.id) return (await query('UPDATE inbox_quick_replies SET title=$3,body=$4,updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND id=$5 RETURNING id',[...values,input.id])).rows.length>0;
  return (await query('INSERT INTO inbox_quick_replies(tenant_id,client_id,title,body) SELECT $1,$2,$3,$4 FROM clients WHERE tenant_id=$1 AND id=$2 RETURNING id',values)).rows.length>0;
}
export async function deleteQuickReply(tenantId:string,clientId:string,id:string):Promise<void> {
  await query('DELETE FROM inbox_quick_replies WHERE tenant_id=$1 AND client_id=$2 AND id=$3',[tenantId,clientId,id]);
}
