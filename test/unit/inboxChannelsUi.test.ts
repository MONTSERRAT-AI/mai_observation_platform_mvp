import {strict as assert} from 'node:assert';
import {after,afterEach,test} from 'node:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {build} from 'esbuild';
import {dom} from './support/dom.js';
import type {ChannelAccountDTO,LegacyWhatsAppLine} from '../../src/inboxChannels/types.js';

const d=await dom(),temp=await mkdtemp(join(tmpdir(),'channels-ui-')),output=join(temp,'ui.cjs'),root=resolve(process.cwd());
await build({stdin:{contents:`export {ChannelsPanel} from './web/components/inbox/ChannelsPanel.tsx'`,resolveDir:root,loader:'tsx'},
  outfile:output,bundle:true,platform:'node',format:'cjs',jsx:'automatic',external:['react','react/jsx-runtime'],loader:{'.css':'empty'},tsconfig:resolve(root,'web/tsconfig.json'),
  plugins:[{name:'channel-boundaries',setup(b){
    b.onResolve({filter:/^(?:@\/lib\/channelActions|@\/lib\/nativeAssistantActions|next\/link)$/},args=>({path:args.path,namespace:'channel-test'}));
    b.onLoad({filter:/.*/,namespace:'channel-test'},args=>({loader:'tsx',contents:args.path==='next/link'?`import React from 'react';export default function Link(props){return <a {...props}/>} `:args.path.endsWith('nativeAssistantActions')?`export const loadNativeAssistantAccount=async()=>({ok:false,error:'El piloto aún no está configurado.'});export const configureNativeAssistantAction=async()=>({ok:false,error:'No se activa nada en esta prueba.'});export const recoverNativeAssistantJobAction=async()=>({ok:false,error:'No se repite nada en esta prueba.'});`:
      ['loadChannelSettings','startChannelOnboarding','saveChannelOnboarding','beginMetaAuthorization','completeMetaAuthorization','cancelMetaAuthorization','disconnectChannel','saveLegacyWhatsAppLine','removeLegacyWhatsAppLine'].map(name=>`export const ${name}=(...args)=>globalThis.__channelsQA.${name}(...args);`).join('\n')}));
  }}]});
const web=createRequire(new URL('../../web/package.json',import.meta.url));
await writeFile(output,(await readFile(output,'utf8')).replace(/require\("(react(?:\/[^" ]+)?)"\)/g,(_,id:string)=>`require(${JSON.stringify(web.resolve(id))})`));
const {ChannelsPanel}=createRequire(import.meta.url)(output),globals=globalThis as any;
const availability=[{kind:'whatsapp',enabled:false,reason:'La autorización oficial de Meta aún no está habilitada.'},{kind:'instagram',enabled:false,reason:'Instagram aún no está habilitado.'},{kind:'messenger',enabled:false,reason:'Messenger aún no está habilitado.'}];
const makeAccount=():ChannelAccountDTO=>({id:'account-fixture',kind:'whatsapp',label:'Cuenta de prueba',address:null,state:'configuring',transport:'meta',connectedAt:null,disconnectedAt:null,lastVerifiedAt:null,issue:null,
  onboarding:{id:'onboarding-fixture',step:1,status:'in_progress',situation:null,readinessConfirmed:false,error:null,updatedAt:new Date(0).toISOString()}});
function prepare(){
  let account=makeAccount(),starts=0,authorizations=0;
  globals.__channelsQA={
    startChannelOnboarding:async()=>{starts++;return {ok:true,account:structuredClone(account)};},
    saveChannelOnboarding:async(_client:string,_id:string,patch:Record<string,unknown>)=>{account={...account,onboarding:{...account.onboarding!,...patch,updatedAt:new Date().toISOString()}};return {ok:true,onboarding:structuredClone(account.onboarding)};},
    beginMetaAuthorization:async()=>{authorizations++;return {ok:false,code:'meta_not_configured',error:availability[0].reason};},
    loadChannelSettings:async()=>({ok:true,accounts:[account],availability,canManage:true,legacyLines:[],canDeclareLegacy:false}),
    completeMetaAuthorization:async()=>{throw new Error('No real or simulated authorization allowed in this test');},
  };
  return {starts:()=>starts,authorizations:()=>authorizations};
}
afterEach(async()=>{await d.cleanup();delete globals.__channelsQA;delete (window as unknown as {FB?:unknown}).FB;});
after(async()=>{await rm(temp,{recursive:true,force:true});});
const mount=async(canManage=true,accounts:ChannelAccountDTO[]=[],legacyLines:LegacyWhatsAppLine[]=[],canDeclareLegacy=false)=>
  d.render(d.h(ChannelsPanel,{clientId:'client-fixture',clientName:'Negocio de prueba',initialAccounts:accounts,initialAvailability:availability,initialLegacyLines:legacyLines,canManage,canDeclareLegacy}));

test('saved wizard resumes the actual step and refuses unconfigured Meta without injecting its SDK',async()=>{
  const calls=prepare(),host=await mount();
  await d.click(d.getButton('Conectar WhatsApp',host));
  await d.click(d.getField('Quiero conectar un número nuevo',host));
  await d.click(d.getButton('Continuar',host.querySelector('[role="dialog"]')!));
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Paso 2 de 5/);
  await d.click(d.getField('Tengo lo necesario',host));
  await d.click(d.getButton('Continuar',host.querySelector('[role="dialog"]')!));
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Paso 3 de 5/);
  await d.click(d.getButton('Continuar con Meta',host));
  assert.match(d.textOf(host),/autorización oficial de Meta aún no está habilitada/);
  assert.equal(calls.authorizations(),1);
  assert.equal(document.querySelector('script[data-inbox-meta-sdk]'),null,'no real Meta window or fake connected state');
  await d.click(d.getButton('Guardar avance y cerrar',host));
  assert.equal(host.querySelector('[role="dialog"]'),null);
  await d.click(d.getButton('Continuar configuración',host));
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Paso 3 de 5/);
  assert.equal(calls.starts(),2);
});
test('consultation reads account state and administrator instructions without calling a mutation',async()=>{
  const calls=prepare(),host=await mount(false);
  assert.match(d.textOf(host),/Conectar o cambiar una cuenta le corresponde/);
  await d.click(d.getButton('Pedir al administrador',host));
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Dueño o Agencia/);
  assert.equal(calls.starts(),0);
  assert.equal(calls.authorizations(),0);
  await d.act(()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));
  assert.equal(host.querySelector('[role="dialog"]'),null);
});
test('official SDK cancellation keeps the saved step, shows a recoverable error and cannot finish a late callback',async()=>{
  prepare();let cancelled=0,completed=0;let callback:(response:unknown)=>void=()=>{};
  const account=makeAccount();account.onboarding={...account.onboarding!,step:3,situation:'new_number',readinessConfirmed:true};
  globals.__channelsQA.startChannelOnboarding=async()=>({ok:true,account});
  globals.__channelsQA.beginMetaAuthorization=async()=>({ok:true,onboarding:account.onboarding,authorization:{appId:'123',configId:'456',graphVersion:'v99.0',version:'v4',state:'opaque-state-fixture'}});
  globals.__channelsQA.cancelMetaAuthorization=async()=>{cancelled++;return {ok:true};};
  globals.__channelsQA.completeMetaAuthorization=async()=>{completed++;throw new Error('Unexpected completion');};
  (window as unknown as {FB:unknown}).FB={init:()=>{},login:(cb:typeof callback)=>{callback=cb;cb({});}};
  const host=await mount();await d.click(d.getButton('Conectar WhatsApp',host));
  await d.click(d.getButton('Continuar con Meta',host));
  await d.click(d.getButton('Abrir ventana de Meta',host));
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Cerraste o cancelaste/);
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Paso 3 de 5/);
  assert.equal(cancelled,1);
  await d.act(()=>{callback({authResponse:{code:'late-ephemeral-code'}});window.dispatchEvent(new MessageEvent('message',{origin:'https://www.facebook.com',data:JSON.stringify({type:'WA_EMBEDDED_SIGNUP',event:'FINISH',data:{waba_id:'123',phone_number_id:'456'}})}));});
  assert.equal(completed,0,'cancellation removed the listener and invalidated the attempt');
});
test('disconnected history remains reachable and Instagram availability cannot create a fake account',async()=>{
  const calls=prepare(),account={...makeAccount(),state:'disconnected' as const,address:'+573005550142',connectedAt:new Date(0).toISOString(),disconnectedAt:new Date(1).toISOString()},host=await mount(true,[account]);
  assert.match(d.textOf(host),/El historial sigue en Inbox/);
  assert.match(d.getButton('Ver historial',host).getAttribute('href')??'',/inbox\?channel=whatsapp$/);
  await d.click(d.getButton('Más información',host));
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Instagram aún no está habilitado/);
  assert.equal(calls.starts(),0);
});

const receiver='+12025550181';
const confirmed:LegacyWhatsAppLine={receiverNumber:receiver,state:'confirmed'};
const agencySection='Líneas de la integración actual';
const legacyStatus='Atendido por la integración actual de MAI';
const inboxHref='/clients/client-fixture/inbox';

test('reception sees the confirmed receiver and can open the whole Inbox',async()=>{
  const calls=prepare();
  const host=await mount(false,[],[confirmed]);
  const open=d.getButton('Abrir Inbox',host);
  const row=open.closest('article');
  assert.ok(row);
  assert.match(d.textOf(row),/WhatsApp/);
  assert.ok(d.textOf(row).includes(receiver));
  assert.ok(d.textOf(row).includes(legacyStatus));
  assert.ok(d.textOf(row).includes('Puedes atender los mensajes de este número desde Inbox'));
  assert.equal(open.getAttribute('href'),inboxHref);
  assert.equal(d.findButton(/conectar|configura|plantilla|administrador/i,row),null);
  assert.doesNotMatch(d.textOf(host),/Líneas de la integración actual|Conectar otro WhatsApp/);
  assert.equal(document.querySelector('script[data-inbox-meta-sdk]'),null);
  assert.equal(calls.starts(),0);
});

test('a client owner can connect a different number but cannot declare lines on behalf of the agency',async()=>{
  const calls=prepare();
  const host=await mount(true,[],[confirmed]);
  assert.equal(d.findButton(/^Conectar WhatsApp$/,host),null);
  assert.ok(!d.textOf(host).includes(agencySection));
  await d.click(d.getButton('Conectar otro WhatsApp',host));
  assert.match(d.textOf(host.querySelector('[role="dialog"]')),/Tu situación/);
  assert.equal(calls.starts(),1);
  globals.__channelsQA.loadChannelSettings=async()=>({
    ok:true,accounts:[makeAccount()],availability,canManage:true,canDeclareLegacy:false,
    legacyLines:[{receiverNumber:receiver,state:'review'}],
  });
  await d.click(d.getButton('Guardar avance y cerrar',host));
  assert.ok(d.textOf(host).includes('Revisión de agencia pendiente'));
  assert.equal(d.findButton('Abrir Inbox',host),null);
});

test('a saved declaration and an independent disconnected native line keep their respective actions',async()=>{
  prepare();
  const native={...makeAccount(),address:'+12025550182',state:'disconnected' as const,onboarding:null};
  const host=await mount(true,[native],[confirmed],true);
  const legacy=d.getButton('Abrir Inbox',host).closest('article');
  const nativeRow=d.getButton('Volver a conectar',host).closest('article');
  assert.ok(legacy&&nativeRow&&legacy!==nativeRow);
  assert.ok(d.textOf(nativeRow).includes(native.address));
  assert.ok(!d.textOf(nativeRow).includes(legacyStatus));
  assert.equal(d.getButton('Ver historial',nativeRow).getAttribute('href'),inboxHref+'?channel=whatsapp');
  assert.equal(d.findButton('Ver historial',legacy),null);
  assert.ok(d.textOf(host).includes(agencySection));
});

test('a receiver awaiting agency review is never advertised as handled',async()=>{
  prepare();
  const host=await mount(true,[],[{receiverNumber:receiver,state:'review'}],true);
  assert.ok(d.textOf(host).includes('Revisión de agencia pendiente'));
  assert.ok(!d.textOf(host).includes(legacyStatus));
  assert.equal(d.findButton('Abrir Inbox',host),null);
});

test('reloading Canales removes withdrawn declarations and restores the unassociated state',async()=>{
  prepare();
  const host=await mount(true,[],[confirmed]);
  assert.equal(d.getButton('Abrir Inbox',host).getAttribute('href'),inboxHref);
  globals.__channelsQA.loadChannelSettings=async()=>({ok:true,accounts:[],availability,canManage:true,legacyLines:[],canDeclareLegacy:false});
  await d.click(d.getButton('Actualizar estado de canales',host));
  const placeholder=d.getButton(/^Conectar WhatsApp$/,host).closest('article');
  assert.ok(placeholder);
  assert.match(d.textOf(placeholder),/Sin conectar/);
  assert.ok(!d.textOf(host).includes(receiver));
  assert.equal(d.findButton('Abrir Inbox',host),null);
});

test('agency can declare, correct and withdraw a receiver without opening native onboarding',async()=>{
  const calls=prepare();
  const corrected='+12025550183';
  let lines:LegacyWhatsAppLine[]=[];
  const saves:unknown[][]=[];
  const withdrawals:unknown[][]=[];
  globals.__channelsQA.loadChannelSettings=async()=>({ok:true,accounts:[],legacyLines:lines,availability,canManage:true,canDeclareLegacy:true});
  globals.__channelsQA.saveLegacyWhatsAppLine=async(clientId:string,number:string,previous?:string)=>{
    saves.push([clientId,number,previous]);
    lines=[{receiverNumber:number,state:'confirmed'}];
    return {ok:true};
  };
  globals.__channelsQA.removeLegacyWhatsAppLine=async(clientId:string,number:string)=>{
    withdrawals.push([clientId,number]);
    lines=[];
    return {ok:true};
  };
  const host=await mount(true,[],[],true);
  const summary=d.all('summary',host).find(element=>element.textContent===agencySection);
  assert.ok(summary);
  await d.click(summary);
  const form=host.querySelector('form');
  assert.ok(form);
  assert.ok(d.textOf(form).includes('Negocio de prueba'));
  await d.type(d.getField('Número receptor',form),receiver);
  await d.click(d.getButton('Confirmar línea',form));
  assert.ok(d.textOf(d.getButton('Abrir Inbox',host).closest('article')).includes(receiver));
  await d.type(d.getField('Línea que quieres gestionar',form),receiver);
  await d.type(d.getField('Número receptor',form),corrected);
  await d.click(d.getButton('Guardar corrección',form));
  assert.ok(d.textOf(d.getButton('Abrir Inbox',host).closest('article')).includes(corrected));
  assert.ok(!d.textOf(host).includes(receiver));
  await d.type(d.getField('Línea que quieres gestionar',form),corrected);
  await d.click(d.getButton('Retirar declaración',form));
  assert.equal(d.findButton('Abrir Inbox',host),null);
  assert.deepEqual(saves,[['client-fixture',receiver,undefined],['client-fixture',corrected,receiver]]);
  assert.deepEqual(withdrawals,[['client-fixture',corrected]]);
  assert.equal(calls.starts(),0);
  assert.equal(calls.authorizations(),0);
});
