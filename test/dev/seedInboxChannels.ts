/** Synthetic Inbox fixtures for scripts/local-ui.py's new disposable database only.
 * Every credential below is deliberately unusable; no network requests are made. */
import { readFileSync,writeFileSync } from 'node:fs';
import { query,pool } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { normalizeTemplate } from '../../src/inboxTemplates/model.js';
import { replaceOfficialCatalog } from '../../src/db/repositories/inboxTemplates.js';
const url=new URL(process.env.DATABASE_URL!);
if(url.hostname!=='127.0.0.1'||!url.pathname.startsWith('/montserrat_ui_'))throw new Error('Disposable local database required');
const directory=(await query<{data_directory:string}>('show data_directory')).rows[0].data_directory;
if(!directory.startsWith('/private/tmp/montserrat-local-ui-'))throw new Error('Unexpected cluster');
const path=process.argv[2];const entry=JSON.parse(readFileSync(path,'utf8')) as {tenantId:string;clientId:string;inboxUrl?:string;closedUrl?:string};
if((await query('SELECT id FROM inbox_channel_accounts WHERE tenant_id=$1',[entry.tenantId])).rowCount)throw new Error('Already seeded');
const wa=(await query<{id:string}>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label,address,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at,connected_at)
VALUES($1,$2,'whatsapp','WhatsApp · Prueba local','+57 300 000 0000','connected','local-not-a-meta-phone','local-not-a-meta-account',$3,now(),now(),now()) RETURNING id`,[entry.tenantId,entry.clientId,encrypt('intentionally-unusable-local-fixture')])).rows[0].id;
const ig=(await query<{id:string}>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label,address,state,connected_at,disconnected_at) VALUES($1,$2,'instagram','Instagram · Historial de prueba','@gallery_prueba','disconnected',now()-interval '10 days',now()) RETURNING id`,[entry.tenantId,entry.clientId])).rows[0].id;
let closed='';
for(const [i,name,mode,account,old] of [[0,'Ana · Prueba local','pending',wa,false],[1,'María · Prueba local','human',wa,true],[2,'Miguel · Prueba local','human',ig,false]] as const){
  const cv=(await query<{id:string}>(`INSERT INTO conversations(tenant_id,n8n_workflow_id,conversation_ref,mode,last_user_message_at,last_message_at)
    VALUES($1,$2,$3,$4,now()-make_interval(hours=>$5),now()) RETURNING id`,[entry.tenantId,`inbox-channel:${account}`,`57300999000${i}`,mode,old?49:1])).rows[0].id;
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,$5)`,[entry.tenantId,entry.clientId,account,cv,`57300999000${i}`]);
  const contact=(await query<{id:string}>(`INSERT INTO contacts(tenant_id,client_id,name,channel,channel_user_id) VALUES($1,$2,$3,'whatsapp',$4) RETURNING id`,[entry.tenantId,entry.clientId,name,`inbox-qa-${i}`])).rows[0].id;
  await query('UPDATE conversations SET contact_id=$1 WHERE id=$2',[contact,cv]);
  await query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at) VALUES($1,$2,'user',$3,'received',now()-make_interval(hours=>$4))`,[entry.tenantId,cv,old?'Hola, quisiera consultar mi cita.':'¿Tienen espacio para un corte esta tarde?',old?49:1]);
  if(old){closed=cv;await query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at,metadata) VALUES($1,$2,'human_agent','Hola María, tu cita es mañana a las 10:00. ¿Nos confirmas?','sent',now(),$3::jsonb)`,[entry.tenantId,cv,JSON.stringify({official_template:{id:'local-template-0',name:'confirmacion_cita',language:'es_CO',accountId:wa}})]);}
}
const now=new Date().toISOString();
const templates=['APPROVED','APPROVED','PENDING','REJECTED','PAUSED','APPROVED'].map((status,i)=>normalizeTemplate({id:`local-template-${i}`,name:['confirmacion_cita','retomar_conversacion','promocion_semana','bienvenida','recordatorio_pago','cambio_horario'][i],language:i===5?'es':'es_CO',category:i===2?'MARKETING':'UTILITY',status,components:[{type:'BODY',text:'Hola {{1}}, tenemos información sobre tu cita. ¿Podemos ayudarte?',example:{body_text:[['María']]}}]},now)!);
await replaceOfficialCatalog({tenantId:entry.tenantId,clientId:entry.clientId,accountId:wa},templates,now);
await query(`INSERT INTO inbox_quick_replies(tenant_id,client_id,title,body) VALUES($1,$2,'Saludo','¡Hola! Gracias por escribirnos. ¿En qué podemos ayudarte?'),($1,$2,'Horarios','Atendemos de lunes a sábado de 9:00 a. m. a 7:00 p. m.')`,[entry.tenantId,entry.clientId]);
entry.inboxUrl=`http://localhost:3000/clients/${entry.clientId}/inbox`;
entry.closedUrl=`${entry.inboxUrl}?c=${closed}`;
writeFileSync(path,JSON.stringify(entry),{mode:0o600});console.log(JSON.stringify(entry));await pool.end();
