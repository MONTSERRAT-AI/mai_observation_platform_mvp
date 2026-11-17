/** Synthetic data for the REAL app, only inside scripts/local-ui.py's disposable cluster. */
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {writeFileSync} from 'node:fs';
import {query,pool} from '../../src/db/client.js';
import {encrypt} from '../../src/crypto.js';
import {seedScenario,seedContact,seedWorkflow,seedMember,seedProduct} from '../integration/fixtures.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {getOrCreateConversation} from '../../src/db/repositories/handoff.js';
const url=new URL(process.env.DATABASE_URL!);
if(url.hostname!=='127.0.0.1'||!url.pathname.startsWith('/montserrat_ui_'))throw new Error('Only the disposable local UI database is allowed');
const directory=(await query<{data_directory:string}>('show data_directory')).rows[0].data_directory;
if(!directory.startsWith('/private/tmp/montserrat-local-ui-'))throw new Error('Unexpected cluster');
if((await query('select id from "user" where email=$1',['demo@montserrat.test'])).rowCount)throw new Error('Already seeded; refusing duplicate data');
const s=await seedScenario({enableCrm:true,enableScheduling:true,enableCatalog:true,enableCampaigns:true});
await setClientModuleEnabled({tenantId:s.tenantId,clientId:s.clientId,moduleKey:'inbox',enabled:true});
await query('UPDATE clients SET name=$1 WHERE id=$2',['Gallery · Prueba local',s.clientId]);
await query('UPDATE clients SET name=$1 WHERE id=$2',['Segundo negocio de prueba',s.otherClientId]);
await query('UPDATE sites SET name=$1 WHERE id=$2',['Gallery',s.siteId]);
await query('UPDATE services SET name=$1, price=60000 WHERE id=$2',['Corte',s.serviceHaircut]);
const user=await seedMember(s.tenantId,{role:'owner'});
await query('UPDATE "user" SET name=$1,email=$2 WHERE id=$3',['Recepción de prueba','demo@montserrat.test',user]);
const req=createRequire(new URL('../../web/package.json',import.meta.url));
const {hashPassword}=await import(req.resolve('better-auth/crypto'));
await query('INSERT INTO account(id,"accountId","providerId","userId",password,"updatedAt") VALUES($1,$2,\'credential\',$2,$3,now())',[randomUUID(),user,await hashPassword('MontseLocal2026!')]);
await seedProduct(s.tenantId,s.clientId,{name:'Cera mate',price:12000});
await seedProduct(s.tenantId,s.clientId,{name:'Champú',price:28000});
const wf='local-gallery';const {connectionId}=await seedWorkflow(s.tenantId,s.clientId,wf);
await query('UPDATE n8n_connections SET n8n_base_url=$1,n8n_api_key_encrypted=$2 WHERE id=$3',['http://127.0.0.1:9',encrypt('local-disabled'),connectionId]);
await query('UPDATE workflows SET name=$1 WHERE tenant_id=$2 AND n8n_workflow_id=$3',['Asistente de prueba',s.tenantId,wf]);
const clock=new Date();const month=new Date(Date.UTC(clock.getUTCFullYear(),clock.getUTCMonth(),1,5));
await query(`INSERT INTO payment_settings(tenant_id,client_id,payments_tracking_started_at) VALUES($1,$2,$3) ON CONFLICT(tenant_id,client_id) DO UPDATE SET payments_tracking_started_at=excluded.payments_tracking_started_at`,[s.tenantId,s.clientId,month]);
await query(`INSERT INTO payment_methods(tenant_id,client_id,key,label) VALUES($1,$2,'transferencia','Transferencia') ON CONFLICT DO NOTHING`,[s.tenantId,s.clientId]);
const names=['María Castro','Diego Rojas','Camila Torres','Andrés León','Laura Méndez','Nicolás Vera','Valeria Ruiz','Tomás Pardo','Daniela Gil','Mateo Salas','Sofía Luna','Juan Molina','Paula Ríos','Samuel Vega','Lucía Peña','Emilio Soto','Sara Cruz','Felipe Arias','Ana Prieto','David Mora'];
let serial=0;
for(const previous of [false,true]){
 const began=new Date(month);if(previous)began.setUTCMonth(began.getUTCMonth()-1);began.setUTCDate(2);
 const sizes=previous?[16,12,8,4,20,16,4]:[20,15,10,5,25,20,5];
 for(let group=0;group<sizes.length;group++)for(let i=0;i<sizes[group];i++){
  const stage=['lead','qualified','booked','attended','paid'][group<5?group:group===5?0:1],lost=group>4;
  const name=names[serial%names.length]+(previous?' · anterior':'');
  const contact=await seedContact(s.tenantId,s.clientId,{channelUserId:`local-${serial}`,name});
  await query('UPDATE contacts SET origin_kind=$1,phone_e164=$2 WHERE id=$3',[serial%2?'manual':'organic_whatsapp',`+57300000${String(serial).padStart(4,'0')}`,contact]);
  const cv=await getOrCreateConversation(s.tenantId,wf,`local-${serial++}`);
  const reply=!lost&&((group===0&&i<9)||(group===1&&i<5));
  const waiting=!lost&&((group===0&&i>=9&&i<14)||(group===1&&i>=5&&i<8));
  const msgAt=new Date(clock.getTime()-(reply?35*60000:waiting?2*86400000:5*3600000));
  await query(`UPDATE conversations SET contact_id=$1,mode=$2,last_message_at=$3,last_user_message_at=$4 WHERE id=$5`,[contact,reply?'pending':'human',msgAt,clock,cv.id]);
  await query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,status,text,content_type,occurred_at,created_at) VALUES($1,$2,$3,$4,$5,'text',$6,$6)`,[s.tenantId,cv.id,reply?'user':'human_agent',reply?'received':'sent',reply?'Hola, ¿tienen disponibilidad para un corte?':'Te comparto nuestros horarios. ¿Qué día prefieres?',msgAt]);
  const opp=(await query<{id:string}>(`INSERT INTO opportunities(tenant_id,client_id,contact_id,conversation_id,status,stage,lead_at,created_at,qualified_at,booked_at,attended_at,paid_at,qualification_service,qualification_timeframe,closed_at,lost_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,[s.tenantId,s.clientId,contact,cv.id,lost?'lost':group>=3?'won':'open',stage,began,stage!=='lead'?began:null,group>=2&&group<=4?began:null,group>=3&&group<=4?began:null,group===4?began:null,group>=1?'Corte':null,group>=1?'esta semana':null,lost||group>=3?clock:null,lost?group===5?'no_respondio':'precio':null])).rows[0].id;
  if(group>=2&&group<=4){
   const start=new Date(began);start.setUTCDate(group===4?10:6);start.setUTCHours(6+i*2+group*2);
   if(group===2&&!previous)start.setTime(clock.getTime()+(i+1)*2*3600000);
   if(group===3&&i===4)start.setUTCFullYear(start.getUTCFullYear()-1);
   const end=new Date(start.getTime()+3600000);
   const appt=(await query<{id:string}>(`INSERT INTO appointments(tenant_id,client_id,site_id,staff_id,service_id,contact_id,source_conversation_id,opportunity_id,start_at,service_end_at,blocked_from,blocked_until,service_name_snapshot,duration_min_snapshot,price_snapshot,status,origin,created_by_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$9,$10,'Corte',60,60000,$11,'internal','agent') RETURNING id`,[s.tenantId,s.clientId,s.siteId,group===2?s.staffA:s.staffB,s.serviceHaircut,contact,cv.id,opp,start,end,group===2?i%2?'confirmed':'scheduled':'completed'])).rows[0].id;
   if(group===4)await query(`INSERT INTO payments(tenant_id,client_id,appointment_id,contact_id,opportunity_id,method_key,total,recorded_by) VALUES($1,$2,$3,$4,$5,'transferencia',60000,$6)`,[s.tenantId,s.clientId,appt,contact,opp,user]);
  }
 }
}
// Reproducible entry point; contains IDs, never passwords or tokens.
const output={clientId:s.clientId,tenantId:s.tenantId,url:`http://localhost:3000/clients/${s.clientId}/pipeline`};
if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(output),{mode:0o600});
console.log(JSON.stringify(output));await pool.end();
