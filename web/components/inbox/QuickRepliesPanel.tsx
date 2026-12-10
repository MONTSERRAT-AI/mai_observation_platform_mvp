"use client";
import { useEffect,useState } from 'react';
import { loadQuickReplies, saveQuickReplyAction,deleteQuickReplyAction } from '@/lib/quickReplyActions';
import { BTN_PRIMARY,BTN_SECONDARY } from './InboxUi';

export function QuickRepliesPanel({clientId}:{clientId:string}) {
  const [rows,setRows]=useState<Array<{id:string;title:string;body:string}>>([]);
  const [manage,setManage]=useState(false),[loaded,setLoaded]=useState(false),[error,setError]=useState('');
  const [editing,setEditing]=useState<{id?:string;title:string;body:string}|null>(null),[busy,setBusy]=useState(false);
  async function load(){try{const r=await loadQuickReplies(clientId);if(r.ok){setRows(r.replies);setManage(r.canManage);setError('');}else setError(r.error);}catch{setError('No pudimos actualizar las respuestas. Lo que estabas editando se conserva.');}finally{setLoaded(true);}}
  useEffect(()=>{
    let active=true;
    void loadQuickReplies(clientId).then(r=>{if(!active)return;if(r.ok){setRows(r.replies);setManage(r.canManage);setError('');}else setError(r.error);})
      .catch(()=>{if(active)setError('No pudimos cargar las respuestas. Puedes volver a intentarlo.');})
      .finally(()=>{if(active)setLoaded(true);});
    return()=>{active=false;};
  },[clientId]);
  return <div className="space-y-4 p-4 md:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3"><p className="max-w-xl text-sm text-muted">Textos guardados para insertar en un borrador. No son plantillas oficiales ni habilitan el envío fuera de la ventana de WhatsApp.</p>{manage?<button className={BTN_PRIMARY} onClick={()=>setEditing({title:'',body:''})}>Añadir respuesta</button>:null}</div>
    {error?<p role="status" className="text-sm text-danger">{error} <button className="u-focus underline" onClick={()=>void load()}>Reintentar</button></p>:null}
    {editing?<form className="max-w-xl space-y-3 rounded-xl border border-line p-4" onSubmit={async e=>{e.preventDefault();setBusy(true);try{const r=await saveQuickReplyAction(clientId,editing);if(r.ok){setEditing(null);await load();}else setError(r.error);}catch{setError('No pudimos guardar la respuesta. Reintenta; el texto se conserva.');}finally{setBusy(false);}}}>
      <label className="block text-sm">Nombre<input required maxLength={80} className="u-focus mt-1 block min-h-11 w-full rounded-lg border border-line bg-surface px-3" value={editing.title} onChange={e=>setEditing({...editing,title:e.target.value})}/></label>
      <label className="block text-sm">Respuesta<textarea required maxLength={4000} rows={4} className="u-focus mt-1 block w-full rounded-lg border border-line bg-surface p-3" value={editing.body} onChange={e=>setEditing({...editing,body:e.target.value})}/></label>
      <div className="flex gap-2"><button disabled={busy} className={BTN_PRIMARY}>Guardar</button><button type="button" className={BTN_SECONDARY} onClick={()=>setEditing(null)}>Cancelar</button></div>
    </form>:null}
    {!loaded?<p className="text-sm text-muted">Cargando respuestas…</p>:!rows.length?<p className="py-10 text-sm text-muted">Todavía no hay respuestas rápidas guardadas.</p>:<ul className="grid gap-3 lg:grid-cols-2 xl:grid-cols-3">{rows.map(r=><li key={r.id} className="rounded-xl border border-line p-4"><h3 className="text-sm font-semibold">{r.title}</h3><p className="mt-2 whitespace-pre-wrap text-sm text-muted">{r.body}</p>{manage?<div className="mt-3 flex gap-3 text-xs"><button className="u-focus underline" onClick={()=>setEditing(r)}>Editar</button><button className="u-focus underline" onClick={async()=>{if(!window.confirm(`¿Eliminar la respuesta “${r.title}”?`))return;try{const result=await deleteQuickReplyAction(clientId,r.id);if(result.ok)await load();else setError(result.error);}catch{setError('No pudimos eliminar la respuesta.');}}}>Eliminar</button></div>:null}</li>)}</ul>}
  </div>;
}
