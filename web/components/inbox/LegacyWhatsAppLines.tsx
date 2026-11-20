'use client';

import {useState, type FormEvent} from 'react';
import Link from 'next/link';
import {Button, buttonClass, INPUT} from '@/components/ui/controls';
import {removeLegacyWhatsAppLine, saveLegacyWhatsAppLine} from '@/lib/channelActions';
import type {LegacyWhatsAppLine} from '@worker/inboxChannels/types.js';
import {ChannelMark} from './ChannelBadge';

export function LegacyWhatsAppRow({line, clientId}: {line: LegacyWhatsAppLine; clientId: string}) {
  const confirmed = line.state === 'confirmed';
  return <article className="channels-row">
    <ChannelMark kind="whatsapp" size={40} className="channels-brand"/>
    <div className="channels-identity">
      <h2>WhatsApp · {confirmed ? 'Atendido por la integración actual de MAI' : 'Revisión de agencia pendiente'}</h2>
      <p><bdi>{line.receiverNumber}</bdi></p>
      <p className="channels-detail">{confirmed ? 'Puedes atender los mensajes de este número desde Inbox.' : 'La agencia debe comprobar qué conexión atiende este número.'}</p>
    </div>
    {confirmed && <div className="channels-row-actions"><Link className={buttonClass({size:'sm'})} href={`/clients/${clientId}/inbox`}>Abrir Inbox</Link></div>}
  </article>;
}

export function LegacyWhatsAppEditor({clientId, clientName, lines, onChange}: {
  clientId: string;
  clientName: string;
  lines: LegacyWhatsAppLine[];
  onChange: () => Promise<boolean>;
}) {
  const [previous, setPrevious] = useState('');
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  function selectLine(receiver: string) {
    setPrevious(receiver);
    setNumber(receiver);
    setError('');
    setNotice('');
  }
  async function submit(remove: boolean) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = remove ? await removeLegacyWhatsAppLine(clientId, previous) : await saveLegacyWhatsAppLine(clientId, number, previous || undefined);
      if (!result.ok) { setError(result.error); return; }
      selectLine('');
      const refreshed = await onChange();
      setNotice((remove ? 'Declaración retirada.' : 'Declaración guardada.') + (refreshed ? '' : ' Actualiza Canales para ver el estado actual.'));
    } catch {
      setError('No pudimos comprobar el resultado. Actualiza Canales antes de volver a intentarlo.');
    } finally { setBusy(false); }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit(false);
  }
  return <details className="channels-legend channels-declarations">
    <summary>Líneas de la integración actual</summary>
    <form onSubmit={save}>
      <p>Confirma aquí los números que ya reciben mensajes para <strong>{clientName}</strong> mediante la integración de MAI. La declaración solo cambia lo que se muestra en Canales.</p>
      <fieldset disabled={busy}>
        {lines.length > 0 && <label>Línea que quieres gestionar
          <select className={INPUT} value={previous} onChange={event => selectLine(event.target.value)}>
            <option value="">Añadir una línea</option>
            {lines.map(line => <option key={line.receiverNumber} value={line.receiverNumber}>{line.receiverNumber}</option>)}
          </select>
        </label>}
        <label>Número receptor del negocio
          <input className={INPUT} type="tel" autoComplete="off" required value={number} onChange={event => {setNumber(event.target.value); setError(''); setNotice('');}} aria-describedby="receiver-format"/>
        </label>
        <small id="receiver-format">Incluye el prefijo internacional, por ejemplo +57.</small>
        <div className="channels-declaration-actions">
          <Button type="submit" size="sm" loading={busy}>{previous ? 'Guardar corrección' : 'Confirmar línea'}</Button>
          {previous && <Button size="sm" variant="tertiary" onClick={() => void submit(true)}>Retirar declaración</Button>}
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <p role="status">{notice}</p>
    </form>
  </details>;
}
