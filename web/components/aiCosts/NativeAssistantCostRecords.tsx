'use client';
import {useState,useTransition} from 'react';
import {registerNativeAssistantCostRecord} from '@/lib/nativeAssistantCostActions';
import {buttonClass} from '@/components/ui/controls';
import s from '@/components/value/valueDashboard.module.css';

/** Agency administration only. Customer activation never asks for these identifiers. */
export function NativeAssistantCostRecords(){
  const [raw,setRaw]=useState(''),[confirmed,setConfirmed]=useState(false),[status,setStatus]=useState('');
  const [pending,start]=useTransition();
  return <details className={s.card}>
    <summary>Administración del consumo · solo agencia</summary>
    <p className={s.sub}>Registra una tarifa oficial con vigencia, una línea del comprobante del proveedor o una regla de reparto aprobada. Estos registros conservan su fuente y versión. No generan cobros ni envíos.</p>
    <form onSubmit={e=>{e.preventDefault();start(async()=>{const result=await registerNativeAssistantCostRecord(raw);setStatus(result.ok?'Registro guardado. Actualiza el periodo para ver los importes.':result.error);if(result.ok){setRaw('');setConfirmed(false);}});}}>
      <label htmlFor="native-cost-record">Registro JSON según la guía de operación</label>
      <textarea id="native-cost-record" value={raw} onChange={e=>setRaw(e.target.value)} rows={7} maxLength={32768} required style={{width:'100%',fontFamily:'monospace',marginBlock:8}}/>
      <label style={{display:'block',marginBottom:12}}><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> Verifiqué la fuente, la moneda, las fechas y el reparto indicado.</label>
      <button type="submit" className={buttonClass({variant:'primary'})} disabled={pending||!confirmed}>{pending?'Guardando…':'Guardar registro'}</button>
      <p role="status" className={s.sub}>{status}</p>
    </form>
  </details>;
}
