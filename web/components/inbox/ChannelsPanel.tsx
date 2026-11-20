'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import Link from 'next/link';
import {ModuleSurface,SurfaceHeader} from '@/components/ui/module/ModuleSurface';
import {Button,IconButton,buttonClass} from '@/components/ui/controls';
import {useFocusTrap} from '@/components/ui/Overlay';
import {ChannelIcon,ChannelMark,CHANNEL_LABEL} from './ChannelBadge';
import {loadChannelSettings,startChannelOnboarding,saveChannelOnboarding,beginMetaAuthorization,completeMetaAuthorization,cancelMetaAuthorization,disconnectChannel} from '@/lib/channelActions';
import {CHANNEL_KINDS,type ChannelAccountDTO,type ChannelAvailability,type ChannelKind,type LegacyWhatsAppLine,type ChannelState,type OnboardingSituation} from '@worker/inboxChannels/types.js';
import {LegacyWhatsAppRow, LegacyWhatsAppEditor} from './LegacyWhatsAppLines';
import './channels.css';
import {parseEmbeddedSignupAssets} from '@worker/inboxChannels/signup.js';
import {NativeAssistantAccountPanel} from '@/components/NativeAssistantAccountPanel';

const stateLabel:Record<ChannelState,string>={never_connected:'Sin conectar',configuring:'Configuración en curso',verification_pending:'Comprobación pendiente',connected:'Conectado',attention:'Requiere atención',disconnected:'Desconectado'};
/** Every state is an icon AND its words, never colour alone (handoff C01–C02). */
function StateIcon({state}:{state:ChannelState}){
  const p={width:14,height:14,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.8,strokeLinecap:'round' as const,strokeLinejoin:'round' as const,'aria-hidden':true};
  if(state==='never_connected')return <svg {...p} strokeDasharray="3 3"><circle cx="12" cy="12" r="8.5"/></svg>;
  if(state==='configuring'||state==='verification_pending')return <svg {...p}><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>;
  if(state==='connected')return <svg {...p}><circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/></svg>;
  if(state==='attention')return <svg {...p}><circle cx="12" cy="12" r="8.5"/><path d="M12 7.8v5M12 16.2h.01"/></svg>;
  return <svg {...p}><circle cx="12" cy="12" r="8.5"/><path d="M8.5 12h7"/></svg>;
}
const LEGEND:ChannelState[]=['never_connected','configuring','verification_pending','connected','attention','disconnected'];
const situations:{value:OnboardingSituation;title:string;description:string}[]=[
  {value:'business_app',title:'Uso WhatsApp Business en mi celular',description:'Revisaremos si tu cuenta puede conservar la app del celular. Depende de la compatibilidad de Meta y de una preparación técnica adicional.'},
  {value:'new_number',title:'Quiero conectar un número nuevo',description:'Un número que puedas verificar y que no tenga una conexión activa con otra plataforma.'},
  {value:'other_platform',title:'Ya uso WhatsApp en otra plataforma',description:'Primero hay que revisar la conexión actual y acordar una transferencia segura. No moveremos el número automáticamente.'},
];
const date=(v:string|null)=>v?new Intl.DateTimeFormat('es-CO',{day:'numeric',month:'long'}).format(new Date(v)):'';
function AccountState({account}:{account:ChannelAccountDTO|null}){
  const state=account?.state??'never_connected';
  return <span className={`channels-state channels-state-${state}`}><StateIcon state={state}/>{stateLabel[state]}{state==='configuring'&&account?.onboarding?` · paso ${account.onboarding.step} de 5`:''}</span>;
}
function CoexistenceProgress({account}:{account:ChannelAccountDTO}){
  const sync=account.coexistence;
  if(!sync)return null;
  const labels:Record<string,string>={not_requested:'Sin solicitar',requesting:'Solicitando',requested:'Solicitud aceptada; esperando datos',receiving:'Recibiendo datos',complete:'Importación compartida completada',not_authorized:'No autorizado por el negocio',unknown:'Resultado de solicitud sin confirmar',error:'Requiere revisión'};
  return <div className="channels-sync" role="status"><strong>WhatsApp Business del celular</strong><p>Contactos: {labels[sync.contactsState]??'Requiere revisión'}. Historial: {labels[sync.historyState]??'Requiere revisión'}{sync.historyProgress>0?` (${sync.historyProgress} %)`:''}.</p><p>Solo se importa lo compartido y admitido por Meta, hasta 180 días de chats individuales. Esto no abre una ventana de respuesta ni activa el asistente.</p>{sync.issue&&<p>{sync.issue}</p>}</div>;
}
type MetaSDK={init:(options:Record<string,unknown>)=>void;login:(callback:(response:{authResponse?:{code?:string}})=>void,options:Record<string,unknown>)=>void};
const sdk=()=> (window as unknown as {FB?:MetaSDK}).FB;
async function loadMetaSDK():Promise<MetaSDK>{
  if(sdk())return sdk()!;
  await new Promise<void>((resolve,reject)=>{
    let script=document.querySelector<HTMLScriptElement>('script[data-inbox-meta-sdk]');
    const timeout=window.setTimeout(()=>reject(new Error('sdk_timeout')),15_000);
    const finish=()=>{window.clearTimeout(timeout);if(sdk())resolve();else reject(new Error('sdk_unavailable'));};
    if(!script){script=document.createElement('script');script.src='https://connect.facebook.net/es_LA/sdk.js';script.async=true;script.defer=true;script.crossOrigin='anonymous';script.dataset.inboxMetaSdk='true';document.head.appendChild(script);}
    script.addEventListener('load',finish,{once:true});
    script.addEventListener('error',()=>{window.clearTimeout(timeout);script?.remove();reject(new Error('sdk_error'));},{once:true});
  });
  return sdk()!;
}
function ChannelWizard({clientId,account,availability,onUpdate,onClose}:{clientId:string;account:ChannelAccountDTO;availability:ChannelAvailability;onUpdate:(account:ChannelAccountDTO)=>void;onClose:()=>void}){
  const panel=useRef<HTMLDivElement>(null),cleanup=useRef<(()=>void)|null>(null);
  useFocusTrap(panel,{active:true,onClose});
  const [current,setCurrent]=useState(account),[situation,setSituation]=useState<OnboardingSituation|null>(account.onboarding?.situation??null);
  const [ready,setReady]=useState(account.onboarding?.readinessConfirmed??false),[busy,setBusy]=useState(false),[error,setError]=useState(account.onboarding?.error??''),[copied,setCopied]=useState(false);
  const [prepared,setPrepared]=useState<Awaited<ReturnType<typeof beginMetaAuthorization>>|null>(null);
  const step=current.onboarding?.step??1;
  useEffect(()=>()=>cleanup.current?.(),[]);
  const update=(next:ChannelAccountDTO)=>{setCurrent(next);onUpdate(next);};
  const check=async()=>{
    setBusy(true);setError('');
    try{const r=await loadChannelSettings(clientId);if(!r.ok){setError(r.error);return;}const next=r.accounts.find(a=>a.id===current.id);if(next)update(next);}
    catch{setError('No pudimos comprobar la conexión. Lo que ya hiciste sigue guardado.');}finally{setBusy(false);}
  };
  useEffect(()=>{
    if(step!==4)return;
    let active=true;
    const timer=window.setInterval(()=>{void loadChannelSettings(clientId).then(r=>{if(active&&r.ok){const next=r.accounts.find(a=>a.id===account.id);if(next){setCurrent(next);onUpdate(next);}}}).catch(()=>{if(active)setError('No pudimos actualizar la comprobación. Usa Comprobar de nuevo.');});},10_000);
    return()=>{active=false;window.clearInterval(timer);};
  },[step,clientId,account.id,onUpdate]);
  const save=async(nextStep:number,nextSituation=situation,nextReady=ready)=>{
    if(!current.onboarding)return;
    setBusy(true);setError('');setPrepared(null);
    try{const r=await saveChannelOnboarding(clientId,current.onboarding.id,{step:nextStep,situation:nextSituation??undefined,readinessConfirmed:nextReady});
      if(r.ok)update({...current,onboarding:r.onboarding});else setError(r.error);
    }catch{setError('No pudimos guardar este paso. Mantén esta ventana abierta y vuelve a intentarlo.');}finally{setBusy(false);}
  };
  const adminInstructions=`Para conectar WhatsApp, abre Inbox > Canales con un acceso de Dueño o Agencia. ${error||availability.reason||'Necesitamos una persona que administre el negocio y la cuenta en Meta para completar la autorización oficial.'}`;
  const copy=async()=>{try{await navigator.clipboard.writeText(adminInstructions);setCopied(true);}catch{setError(`${error} Puedes copiar estas instrucciones: ${adminInstructions}`);}};
  const prepare=async()=>{
    if(!current.onboarding)return;
    setBusy(true);setError('');
    try{
      const r=await beginMetaAuthorization(clientId,current.onboarding.id);
      if(!r.ok){setError(r.error);return;}
      // Preparing the SDK precedes a separate user click, so FB.login opens from a true gesture.
      await loadMetaSDK();
      setPrepared(r);update({...current,onboarding:r.onboarding});
    }catch{setError('No pudimos preparar la ventana oficial de Meta. Revisa la conexión y vuelve a intentar; tu preparación sigue guardada.');}finally{setBusy(false);}
  };
  const launch=()=>{
    if(!prepared?.ok||!current.onboarding||!sdk())return;
    const auth=prepared.authorization,onboardingId=current.onboarding.id;
    let code='',wabaId='',phoneNumberId='',finished=false;
    setBusy(true);setError('');
    const finish=()=>{window.removeEventListener('message',receive);window.clearTimeout(timeout);cleanup.current=null;};
    const cancel=(message:string)=>{if(finished)return;finished=true;finish();setBusy(false);setPrepared(null);setError(message);void cancelMetaAuthorization(clientId,onboardingId);};
    const complete=async()=>{
      if(finished||!code||!wabaId||!phoneNumberId)return;
      finished=true;finish();setPrepared(null);
      try{const r=await completeMetaAuthorization(clientId,onboardingId,{code,wabaId,phoneNumberId,state:auth.state});if(r.ok){update(r.account);setError(r.account.onboarding?.error??'');}else setError(r.error);}
      catch{setError('No pudimos confirmar el resultado de la autorización. Comprueba la cuenta antes de volver a autorizar.');}
      finally{setBusy(false);code='';}
    };
    const receive=(event:MessageEvent)=>{
      if(!['https://www.facebook.com','https://web.facebook.com'].includes(event.origin))return;
      let data:Record<string,unknown>;
      try{data=typeof event.data==='string'?JSON.parse(event.data):event.data;if(!data||data.type!=='WA_EMBEDDED_SIGNUP')return;}catch{return;}
      if(data.event==='CANCEL'||data.event==='ERROR'){cancel('No se completó la autorización de Meta. Lo que ya hiciste sigue guardado.');return;}
      const assets=parseEmbeddedSignupAssets(data);
      if(assets){wabaId=assets.wabaId;phoneNumberId=assets.phoneNumberId;void complete();}
    };
    const timeout=window.setTimeout(()=>cancel('La autorización no se confirmó a tiempo. Lo que ya hiciste sigue guardado; vuelve a abrir Meta.'),120_000);
    cleanup.current=()=>{finished=true;finish();};
    window.addEventListener('message',receive);
    try{
      sdk()!.init({appId:auth.appId,cookie:true,xfbml:false,autoLogAppEvents:false,version:auth.graphVersion});
      sdk()!.login(response=>{if(response.authResponse?.code){code=response.authResponse.code;void complete();}else cancel('Cerraste o cancelaste la autorización de Meta. Lo que ya hiciste sigue guardado.');},
        {config_id:auth.configId,response_type:'code',override_default_response_type:true,extras:auth.extras});
    }catch{cancel('No pudimos abrir la ventana oficial de Meta. Revisa que el navegador permita abrirla y vuelve a intentar; tu avance sigue guardado.');}
  };
  return <div className="channels-layer"><button type="button" className="channels-scrim" onClick={onClose} aria-label="Guardar avance y cerrar configuración"/><div ref={panel} role="dialog" aria-modal="true" aria-labelledby="channel-wizard-title" className="channels-wizard" tabIndex={-1}>
    <header><div><p className="channels-eyebrow">CONECTAR WHATSAPP</p><h2 id="channel-wizard-title">{['Tu situación','Preparación','Autorizar en Meta','Comprobación','Tu cuenta está conectada'][step-1]}</h2></div><IconButton label="Guardar avance y cerrar" onClick={onClose}><path d="m4 4 8 8m0-8-8 8"/></IconButton></header>
    <div className="channels-progress" aria-label={`Paso ${step} de 5`}><span>Paso {step} de 5</span><ol>{[1,2,3,4,5].map(n=><li key={n} aria-current={n===step?'step':undefined} className={n<=step?'complete':''}><span className="sr-only">Paso {n}</span></li>)}</ol></div>
    <div className="channels-wizard-body">
      {error&&<div role="alert" className="channels-notice channels-warning"><strong>No pudimos completar este paso</strong><p>{error}</p><p>Lo que ya hiciste sigue guardado.</p><Button size="sm" onClick={()=>void copy()}>{copied?'Instrucciones copiadas':'Copiar instrucciones para el administrador'}</Button></div>}
      {step===1&&<fieldset disabled={busy}><legend>¿Cómo usas WhatsApp hoy?</legend><p className="channels-muted">Esto nos ayuda a preparar el camino adecuado para tu negocio.</p><div className="channels-situations">{situations.map(s=><label key={s.value} className={situation===s.value?'selected':''}><input type="radio" name="whatsapp-situation" value={s.value} checked={situation===s.value} onChange={()=>{setSituation(s.value);setReady(false);void save(1,s.value,false);}}/><span><strong>{s.title}</strong><small>{s.description}</small></span></label>)}</div></fieldset>}
      {step===2&&<><h3>Ten esto a mano</h3><ul className="channels-checklist"><li>Una persona que administre el negocio y sus activos en Meta.</li><li>{situation==='new_number'?'Acceso al número nuevo para recibir el código de verificación de Meta.':situation==='business_app'?'El celular con WhatsApp Business actualizado y acceso a la cuenta actual.':'El nombre de la plataforma actual y una persona que pueda revisar esa conexión.'}</li><li>El nombre del negocio que quieres mostrar a tus clientes.</li></ul><div className="channels-notice"><strong>Quién puede hacer este paso</strong><p>Una persona con permisos para administrar el negocio y la cuenta en Meta. Si no tienes ese acceso, comparte las instrucciones con quien lo tenga.</p></div>{situation==='business_app'&&<p className="channels-muted">Meta decide si la cuenta admite coexistencia. Mantén WhatsApp Business abierto en el celular durante la sincronización y elige allí si compartes el historial. La agencia debe comprobar primero los permisos y el receptor; si falta algo, conservaremos tu preparación.</p>}{situation==='other_platform'&&<p className="channels-muted">Primero revisaremos la conexión anterior. No desconectes la plataforma ni elimines tu cuenta actual.</p>}<label className="channels-check"><input type="checkbox" checked={ready} disabled={busy} onChange={e=>{setReady(e.target.checked);void save(2,situation,e.target.checked);}}/>Tengo lo necesario para continuar o ya sé quién me ayudará.</label></>}
      {step===3&&<><div className="channels-meta-mark" aria-hidden><ChannelIcon kind="whatsapp" className="size-8"/></div><h3>La autorización ocurre en Meta</h3><p className="channels-muted">Iniciarás sesión y elegirás el negocio y el número en su ventana oficial. MONTSERRAT_AI no te pedirá la contraseña de Meta.</p><div className="channels-notice"><strong>Tu cuenta actual se conserva</strong><p>Preparar este paso no conecta un número ni cambia otra plataforma. Solo mostraremos “Conectado” después de comprobar una autorización y la recepción real de mensajes.</p></div>{!availability.enabled&&<p className="channels-muted">{availability.reason}</p>}{prepared?.ok&&<p role="status" className="channels-muted">La ventana está lista. Pulsa “Abrir ventana de Meta” para autorizar.</p>}{busy&&<p role="status" className="channels-muted">Esperando la ventana oficial o su comprobación… Puedes guardar el avance y volver a Canales.</p>}</>}
      {step===4&&<><div className="channels-meta-mark" aria-hidden>◷</div><h3>Falta comprobar la recepción</h3><p className="channels-muted">Meta confirmó la cuenta {current.address??current.label}. Ahora escribe a ese número desde otro celular. Aquí no enviamos ningún mensaje de prueba automáticamente.</p><div className="channels-notice"><strong>Autorización recibida · recepción pendiente</strong><p>{current.issue??'Esperamos un mensaje entrante firmado por Meta. Cuando llegue, esta cuenta pasará a Conectado.'}</p></div><CoexistenceProgress account={current}/><Link className={buttonClass({variant:'tertiary'})} href={`/clients/${clientId}/inbox/plantillas`}>Ver catálogo autorizado</Link><Button onClick={()=>void check()} loading={busy}>Comprobar de nuevo</Button></>}
      {step===5&&<><div className="channels-meta-mark" aria-hidden>✓</div><h3>{current.label}</h3><p className="channels-account-number">{current.address}</p><AccountState account={current}/><p className="channels-muted">Se verificó la autorización y recibimos un mensaje real por la conexión oficial. Ya puedes ver el hilo en Inbox.</p><p className="channels-muted">WhatsApp permite texto libre durante las 24 horas posteriores al último mensaje del cliente. Fuera de esa ventana, usa una plantilla aprobada.</p></>}
    </div>
    <footer>{step<=3?<><Button variant="tertiary" disabled={busy} onClick={()=>step===1?onClose():void save(step-1)}>{step===1?'Volver a Canales':'Atrás'}</Button>{step<3?<Button variant="primary" disabled={busy||step===1&&!situation||step===2&&!ready} loading={busy} onClick={()=>void save(step+1)}>Continuar</Button>:<Button variant="primary" loading={busy} onClick={()=>prepared?.ok?launch():void prepare()}>{prepared?.ok?'Abrir ventana de Meta':'Continuar con Meta'}</Button>}</>:step===4?<Button variant="secondary" onClick={onClose}>Guardar y volver a Canales</Button>:<><Link className={buttonClass()} href={`/clients/${clientId}/inbox/plantillas`}>Ver plantillas</Link><Link className={buttonClass({variant:'primary'})} href={`/clients/${clientId}/inbox`}>Ir a Inbox</Link></>}</footer>
    <p className="channels-saved-note">Tu avance se guarda por negocio. Puedes continuar más tarde.</p>
  </div></div>;
}

type ChannelsPanelProps = {
  clientId: string;
  clientName: string;
  initialAccounts: ChannelAccountDTO[];
  initialAvailability: ChannelAvailability[];
  initialLegacyLines: LegacyWhatsAppLine[];
  canManage: boolean;
  canDeclareLegacy: boolean;
};

export function ChannelsPanel({clientId,clientName,initialAccounts,initialAvailability,initialLegacyLines,canManage:initialManage,canDeclareLegacy:initialDeclare}:ChannelsPanelProps){
  const [legacyLines,setLegacyLines]=useState(initialLegacyLines);
  const [canManage,setCanManage]=useState(initialManage),[canDeclareLegacy,setCanDeclareLegacy]=useState(initialDeclare);
  const [accounts,setAccounts]=useState(initialAccounts),[availability,setAvailability]=useState(initialAvailability),[wizard,setWizard]=useState<ChannelAccountDTO|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [help,setHelp]=useState<ChannelKind|null>(null),[disconnecting,setDisconnecting]=useState<ChannelAccountDTO|null>(null),[copied,setCopied]=useState(false);
  const dialog=useRef<HTMLDivElement>(null);useFocusTrap(dialog,{active:!!help||!!disconnecting,onClose:()=>{setHelp(null);setDisconnecting(null);}});
  const update=useCallback((account:ChannelAccountDTO)=>setAccounts(previous=>previous.some(a=>a.id===account.id)?previous.map(a=>a.id===account.id?account:a):[...previous,account]),[]);
  const refreshVersion=useRef(0);
  const refresh=async()=>{
    const version=++refreshVersion.current;
    setBusy(true);
    try {
      const r=await loadChannelSettings(clientId);
      if(version!==refreshVersion.current)return false;
      if(!r.ok){setError(r.error);return false;}
      setAccounts(r.accounts);
      setLegacyLines(r.legacyLines);
      setCanManage(r.canManage);
      setCanDeclareLegacy(r.canDeclareLegacy);
      setAvailability(r.availability);
      setError('');
      return true;
    } catch {
      if(version===refreshVersion.current)setError('No pudimos actualizar los canales. Sigues viendo el último estado disponible.');
      return false;
    } finally {if(version===refreshVersion.current)setBusy(false);}
  };
  const open=async(kind:ChannelKind,account?:ChannelAccountDTO)=>{
    setError('');if(!canManage){setHelp(kind);return;}
    if(kind!=='whatsapp'){setHelp(kind);return;}
    setBusy(true);try{const r=await startChannelOnboarding(clientId,{kind,accountId:account?.id});if(r.ok){update(r.account);setWizard(r.account);}else setError(r.error);}catch{setError('No pudimos abrir la configuración. No cambiamos ninguna cuenta; vuelve a intentarlo.');}finally{setBusy(false);}
  };
  const rows=CHANNEL_KINDS.flatMap<{kind:ChannelKind;account:ChannelAccountDTO|null}>(kind=>{const found=accounts.filter(a=>a.kind===kind);if(found.length)return found.map(account=>({kind,account}));return kind==='whatsapp'&&legacyLines.length?[]:[{kind,account:null}];});
  return <ModuleSurface label="Canales de Inbox"><SurfaceHeader title="Canales" summary="Las cuentas por las que tus clientes te escriben. Por ahora solo mensajes directos: comentarios, publicaciones y anuncios no entran aquí." primary={canManage&&(legacyLines.length>0||accounts.some(a=>a.kind==='whatsapp'&&a.state==='connected'))?<Button size="sm" onClick={()=>void open('whatsapp')}>Conectar otro WhatsApp</Button>:undefined} actions={<IconButton label="Actualizar estado de canales" disabled={busy} onClick={()=>void refresh()}><path d="M13 5a5 5 0 1 0 0 6M13 2v3H10"/></IconButton>}/><div className="channels-page">
    {!canManage&&<div className="channels-notice"><p>Puedes ver el estado de cada canal. Conectar o cambiar una cuenta le corresponde al Dueño del negocio o a la agencia.</p></div>}
    {error&&<div className="channels-notice channels-warning" role="alert"><p>{error}</p><Button size="sm" onClick={()=>void refresh()} loading={busy}>Reintentar</Button></div>}
    <div className="channels-table" aria-label="Cuentas y estado de conexión">
      {legacyLines.map(line=><LegacyWhatsAppRow key={line.receiverNumber} line={line} clientId={clientId}/>)}
      {rows.map(({kind,account})=>{const state=account?.state??'never_connected',support=availability.find(a=>a.kind===kind)!;
        return <article key={account?.id??kind} className="channels-row"><ChannelMark kind={kind} size={40} className="channels-brand"/><div className="channels-identity"><h2>{CHANNEL_LABEL[kind]}</h2><p>{account?.address?`${account.label} · ${account.address}`:(account?.connectedAt?account.label:kind==='instagram'?'Cuenta profesional del negocio':kind==='messenger'?'Página del negocio':'Número del negocio')}</p><AccountState account={account}/><p className="channels-detail">{state==='connected'?account?.issue??'Los mensajes de esta cuenta llegan a Inbox.':state==='disconnected'?`Estuvo conectado${account?.disconnectedAt?` hasta el ${date(account.disconnectedAt)}`:''}. El historial sigue en Inbox; no llegan mensajes nuevos ni se puede enviar.${kind!=='whatsapp'?' Volver a conectarlo aún no está disponible aquí.':''}`:state==='attention'?account?.issue??'El envío está pausado. Revisa la conexión; el historial y los borradores se conservan.':state==='verification_pending'?account?.issue??'Esperamos la comprobación oficial de la cuenta.':kind!=='whatsapp'?support?.reason:account?.onboarding?'Tu avance está guardado. Continúa desde donde lo dejaste.':'Responde desde Inbox y consulta las plantillas oficiales de tu cuenta.'}</p>{account&&<CoexistenceProgress account={account}/>}</div><div className="channels-row-actions">{state==='connected'?canManage?<Button size="sm" onClick={()=>setDisconnecting(account)}>Desconectar</Button>:<span className="channels-readonly">Solo consulta</span>:<Button size="sm" disabled={busy} onClick={()=>void open(kind,account??undefined)}>{!canManage?'Pedir al administrador':kind!=='whatsapp'?'Más información':state==='disconnected'?'Volver a conectar':state==='attention'?'Revisar conexión':account?.onboarding?'Continuar configuración':'Conectar WhatsApp'}</Button>}{['disconnected','attention'].includes(state)&&<Link className={buttonClass({size:'sm',variant:'tertiary'})} href={`/clients/${clientId}/inbox?channel=${kind}`}>Ver historial</Link>}</div>{account&&account.transport==='meta'&&kind==='whatsapp'&&<NativeAssistantAccountPanel clientId={clientId} accountId={account.id}/>}</article>;})}
    </div>
    {canDeclareLegacy&&<LegacyWhatsAppEditor clientId={clientId} clientName={clientName} lines={legacyLines} onChange={refresh}/>}
    <details className="channels-legend"><summary>Qué significa cada estado</summary><div className="channels-legend-items">{LEGEND.map(state=><span key={state} className="channels-legend-item"><StateIcon state={state}/>{stateLabel[state]}</span>)}</div><p>El historial se conserva al desconectar o cuando una cuenta requiere atención; el envío queda pausado.</p></details>
    {wizard&&<ChannelWizard clientId={clientId} account={wizard} availability={availability.find(a=>a.kind===wizard.kind)!} onUpdate={update} onClose={()=>{setWizard(null);if(legacyLines.length)void refresh();}}/>}
    {(help||disconnecting)&&<div className="channels-layer"><button className="channels-scrim" aria-label="Cerrar aviso" onClick={()=>{setHelp(null);setDisconnecting(null);}}/><div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="channels-help-title" className="channels-confirm" tabIndex={-1}><header><h2 id="channels-help-title">{disconnecting?'¿Desconectar esta cuenta?':canManage?`${CHANNEL_LABEL[help!]} aún no está habilitado`:'Comparte esto con el administrador'}</h2><IconButton label="Cerrar aviso" onClick={()=>{setHelp(null);setDisconnecting(null);}}><path d="m4 4 8 8m0-8-8 8"/></IconButton></header>{disconnecting?<><p>Dejarán de entrar mensajes y se pausará el envío desde esta conexión. Su historial y tus borradores se conservan. Otras integraciones del negocio siguen administrándose por separado.</p><footer><Button onClick={()=>setDisconnecting(null)}>Mantener conectada</Button><Button variant="destructive" loading={busy} onClick={()=>{setBusy(true);void disconnectChannel(clientId,disconnecting.id).then(async r=>{if(r.ok){setDisconnecting(null);await refresh();}else setError(r.error);}).catch(()=>setError('No pudimos confirmar la desconexión. Actualiza el estado antes de volver a intentarlo.')).finally(()=>setBusy(false));}}>Desconectar</Button></footer></>:<><p>{canManage?availability.find(a=>a.kind===help)?.reason:`Necesitamos revisar la cuenta de ${CHANNEL_LABEL[help!]} de este negocio. Entra con un acceso de Dueño o Agencia y abre Inbox > Canales para completar la configuración.`}</p>{canManage&&<p>Lo mostraremos como conectado cuando exista una integración operativa y comprobada.</p>}<footer><Button onClick={()=>{setHelp(null);setCopied(false);}}>Entendido</Button>{!canManage&&<Button variant="primary" onClick={()=>void navigator.clipboard.writeText(`Revisa la cuenta de ${CHANNEL_LABEL[help!]} de nuestro negocio. Entra con un acceso de Dueño o Agencia y abre Inbox > Canales.`).then(()=>setCopied(true)).catch(()=>setCopied(false))}>{copied?'Instrucciones copiadas':'Copiar instrucciones'}</Button>}</footer></>}</div></div>}
  </div></ModuleSurface>;
}
