'use client';
import {useEffect,useState} from 'react';
import {Button} from '@/components/ui/controls';
import {loadNativeAssistantAccount,configureNativeAssistantAction,recoverNativeAssistantJobAction} from '@/lib/nativeAssistantActions';

type Loaded=Extract<Awaited<ReturnType<typeof loadNativeAssistantAccount>>,{ok:true}>;
const states:Record<string,string>={queued:'En cola',dispatching:'Conectando con el motor',dispatch_unknown:'Aceptación del motor sin confirmar',generating:'Preparando respuesta',result_ready:'Respuesta lista para comprobar',sending:'Enviando',sent:'Enviado',send_unknown:'Resultado del envío desconocido',handoff:'Necesita atención de un empleado',cancelled:'Cancelado',failed:'No completado',attention:'Requiere revisión'};
const reasons:Record<string,string>={engine_failed:'El motor no pudo completar la respuesta.',generation_timeout:'La generación no terminó a tiempo.',dispatch_exhausted:'Se agotaron los intentos de contactar con el motor.',superseded_inbound:'Llegó un mensaje más reciente.',daily_job_limit:'Se alcanzó el límite diario.',unsupported_message:'Este mensaje requiere atención manual.',human_takeover:'Un empleado tomó la conversación.',window_closed:'La ventana de respuesta de WhatsApp está cerrada.',assistant_disabled:'El asistente está pausado.',account_unavailable:'Revisa la conexión de WhatsApp.'};
export function NativeAssistantAccountPanel({clientId,accountId}:{clientId:string;accountId:string}){
  const [data,setData]=useState<Loaded|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[recipients,setRecipients]=useState(''),[limit,setLimit]=useState(20),[confirmed,setConfirmed]=useState(false);
  const [recovery,setRecovery]=useState<string|null>(null),[recoveryConfirmed,setRecoveryConfirmed]=useState(false);
  const apply=(next:Loaded)=>{setData(next);setRecipients(next.settings.allowedRecipients.join('\n'));setLimit(next.settings.maxDailyJobs);};
  useEffect(()=>{let active=true;void loadNativeAssistantAccount(clientId,accountId).then(r=>{if(!active)return;if(r.ok)apply(r);else setError(r.error);}).catch(()=>{if(active)setError('No pudimos consultar el asistente. Actualiza para comprobar su estado.');});return()=>{active=false;};},[clientId,accountId]);
  const refresh=async()=>{setBusy(true);try{const r=await loadNativeAssistantAccount(clientId,accountId);if(r.ok){apply(r);setError('');}else setError(r.error);}catch{setError('No pudimos actualizar el estado. Los últimos datos guardados se conservan.');}finally{setBusy(false);}};
  const save=async(approval=false,enabled=data?.settings.enabled??false)=>{
    setBusy(true);setError('');
    try{const r=await configureNativeAssistantAction(clientId,accountId,approval?{enabled:false,approvePilot:true,acknowledgeControlledRecipients:confirmed,allowedRecipients:recipients.split(/[\n,]/).map(s=>s.trim()).filter(Boolean),maxDailyJobs:limit}:
      {enabled});if(r.ok){apply(r);setConfirmed(false);}else setError(r.error);}
    catch{setError('No pudimos confirmar el cambio. Actualiza el estado antes de volver a intentarlo.');}finally{setBusy(false);}
  };
  const recover=async(jobId:string)=>{
    if(!recoveryConfirmed)return;
    setBusy(true);setError('');
    try{const r=await recoverNativeAssistantJobAction(clientId,accountId,jobId,{acknowledgeAdditionalUsage:true});if(r.ok){apply(r);setRecovery(null);setRecoveryConfirmed(false);}else setError(r.error);}
    catch{setError('No pudimos confirmar la nueva generación. Actualiza el estado antes de repetir esta acción.');}finally{setBusy(false);}
  };
  return <details className="channels-assistant"><summary>Asistente de prueba · {data?(data.settings.enabled?data.accountConnected&&data.installationReady?'Activado':'Requiere atención':data.settings.pilotApproved?'Pausado':'Sin aprobar'):'Comprobando'}</summary>
    <div className="channels-assistant-body">
      {error&&<p className="channels-warning" role="alert">{error}</p>}
      {!data?<Button size="sm" onClick={()=>void refresh()} loading={busy}>Actualizar estado</Button>:<>
        <p>Conectar WhatsApp no activa respuestas automáticas. El piloto responde solo a los destinatarios de prueba aprobados; los demás siguen en atención manual.</p>
        {!data.installationReady&&<p className="channels-muted">La agencia debe completar y comprobar la conexión del motor antes de activar este asistente.</p>}
        {!data.accountConnected&&<p className="channels-muted">Revisa la conexión y la recepción de esta cuenta en Canales. El asistente solo puede responder cuando WhatsApp esté conectado y comprobado.</p>}
        {data.canApprove&&!data.settings.enabled&&<fieldset disabled={busy} className="channels-assistant-approval"><legend>{data.settings.pilotApproved?'Revisar aprobación de prueba':'Aprobar una cuenta piloto'}</legend>
          <label>Destinatarios controlados (máximo 5)<textarea rows={3} value={recipients} onChange={e=>setRecipients(e.target.value)} placeholder="+573001234567" aria-describedby={`pilot-recipients-${accountId}`}/></label>
          <small id={`pilot-recipients-${accountId}`}>Un número por línea, con + y código de país. Solo personas de prueba expresamente autorizadas.</small>
          <label>Límite diario de mensajes que inician una respuesta<input type="number" min={1} max={200} value={limit} onChange={e=>setLimit(Number(e.target.value))}/></label>
          <label className="channels-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>Confirmo que esta cuenta piloto está separada de Gallery y que estos destinatarios están controlados y autorizados.</label>
          <Button size="sm" disabled={!confirmed||!recipients.trim()} onClick={()=>void save(true)} loading={busy}>{data.settings.pilotApproved?'Guardar aprobación revisada':'Aprobar piloto con asistente apagado'}</Button>
        </fieldset>}
        {!data.canApprove&&!data.settings.pilotApproved&&<p className="channels-muted">La agencia debe aprobar esta cuenta y sus destinatarios antes de activar el piloto.</p>}
        {data.settings.pilotApproved&&<p className="channels-muted">Límites diarios: {data.settings.maxDailyJobs} mensajes iniciadores, {data.settings.maxDailyCalls} llamadas de IA y {data.settings.maxDailyReservedTokens.toLocaleString('es-CO')} tokens reservados. Los resultados desconocidos requieren revisión y no se reenvían automáticamente.</p>}
        <div className="channels-assistant-actions"><Button size="sm" loading={busy} disabled={!data.canManage||!data.settings.pilotApproved||!data.settings.enabled&&(!data.installationReady||!data.accountConnected)} onClick={()=>void save(false,!data.settings.enabled)}>{data.settings.enabled?'Pausar asistente':'Activar piloto'}</Button><Button size="sm" variant="tertiary" disabled={busy} onClick={()=>void refresh()}>Actualizar estado</Button></div>
        <p className="channels-muted">Pausar bloquea respuestas automáticas pendientes y conserva Inbox e historial. Para responder tú, toma la conversación en Inbox.</p>
        {!!data.jobs.length&&<div className="channels-assistant-jobs"><strong>Actividad reciente</strong><ul>{data.jobs.slice(0,5).map(job=><li key={job.id}><span>{states[job.state]??'Requiere revisión'} · intento {job.attemptNo}</span><small>{new Date(job.updatedAt).toLocaleString('es-CO')} · referencia {job.id}</small>{job.failureCode&&<small>{reasons[job.failureCode]??'La agencia puede revisar esta referencia sin perder el mensaje original.'}</small>}{job.state==='send_unknown'&&<small>El mensaje pudo haberse entregado. No repitas el envío sin comprobarlo.</small>}
          {data.canManage&&['failed','attention'].includes(job.state)&&['engine_failed','generation_timeout','dispatch_exhausted'].includes(job.failureCode??'')&&job.attemptNo<3&&<>{recovery!==job.id?<Button size="sm" variant="tertiary" disabled={busy} onClick={()=>{setRecovery(job.id);setRecoveryConfirmed(false);}}>Volver a generar</Button>:<div className="channels-notice"><p>Volver a generar puede producir nuevas llamadas de IA y consumo adicional. La respuesta se volverá a comprobar antes de enviarse.</p><label className="channels-check"><input type="checkbox" checked={recoveryConfirmed} onChange={e=>setRecoveryConfirmed(e.target.checked)}/>Entiendo y autorizo el consumo adicional de este nuevo intento.</label><div className="channels-assistant-actions"><Button size="sm" disabled={!recoveryConfirmed||busy} onClick={()=>void recover(job.id)}>Confirmar nueva generación</Button><Button size="sm" variant="tertiary" disabled={busy} onClick={()=>setRecovery(null)}>Cancelar</Button></div></div>}</>}
        </li>)}</ul></div>}
      </>}
    </div>
  </details>;
}
