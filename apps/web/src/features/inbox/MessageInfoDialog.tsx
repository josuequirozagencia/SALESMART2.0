import type { ReactNode } from 'react';
import type { ChatMessage, Conversation } from '../../lib/types';
import { Button } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { channelTag, editedLabel, outsideLabel, personName } from './inboxFormat';

const STATUS: Record<string, string> = { queued: 'Enviando', sent: 'Enviado', delivered: 'Entregado', read: 'Leído', failed: 'No se pudo enviar', received: 'Recibido' };

const when = (iso: string): string => new Date(iso).toLocaleString('es-EC', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** Quién habló: nunca un correo. */
function who(m: ChatMessage, contactName: string): string {
  if (m.direction === 'in') return contactName;
  if (m.sender_type === 'ai') return 'Agente de IA';
  if (m.sender_type === 'automation') return 'Mensaje automático';
  if (m.sender_type === 'campaign') return 'Campaña';
  if (m.author) return personName(m.author.name);
  return outsideLabel(m.extra?.['origin']) ?? 'Equipo';
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-3 border-b border-line py-2 last:border-0">
      <dt className="text-[12.5px] text-muted">{label}</dt>
      <dd className="m-0 min-w-0 break-words text-[13px]">{children}</dd>
    </div>
  );
}

/**
 * «Info. del mensaje»: quién lo envió, por dónde, cuándo y en qué estado está. Las horas de entregado y leído solo aparecen si el canal las informó (el cliente puede tener apagadas las
 * confirmaciones de lectura). El texto se puede seleccionar aquí (en el teléfono, mantener pulsado la burbuja abre el menú).
 */
export function MessageInfoDialog({ m, c, onClose }: { m: ChatMessage; c: Conversation; onClose: () => void }) {
  const out = m.direction === 'out';
  const tag = channelTag(c.channel);
  const outside = outsideLabel(m.extra?.['origin']);
  const edited = editedLabel(m);
  return (
    <Modal title="Info. del mensaje" onClose={onClose}>
      <dl className="m-0">
        <Row label="De">{who(m, c.contact.name)}</Row>
        <Row label="Canal">{c.channel.name}{tag ? ` · ${tag}` : ''}</Row>
        {out ? (
          <>
            <Row label="Escrito">{when(m.sent_at)}</Row>
            {m.dispatched_at ? <Row label="Salió">{when(m.dispatched_at)}</Row> : null}
            {m.delivered_at ? <Row label="Entregado">{when(m.delivered_at)}</Row> : null}
            {m.read_at ? <Row label="Leído">{when(m.read_at)}</Row> : null}
          </>
        ) : (
          <>
            <Row label="Enviado por el cliente">{when(m.sent_at)}</Row>
            {m.created_at ? <Row label="Llegó aquí">{when(m.created_at)}</Row> : null}
          </>
        )}
        {out ? <Row label="Estado">{STATUS[m.status] ?? m.status}</Row> : null}
        {m.status === 'failed' && m.error ? <Row label="Motivo"><span className="text-crit">{m.error}</span></Row> : null}
        {out && outside ? <Row label="Origen">{outside}</Row> : null}
        {m.template ? <Row label="Plantilla">{m.template.name}</Row> : null}
        {m.forwarded ? <Row label="Reenviado">Desde otra conversación</Row> : null}
        {edited && m.edited ? <Row label={edited}>{when(m.edited.at)}</Row> : null}
        {m.deleted_at ? <Row label="Eliminado para todos">{when(m.deleted_at)}</Row> : null}
        {m.client_deleted_at ? <Row label="Eliminado por el cliente">{when(m.client_deleted_at)}</Row> : null}
        {m.reaction ? <Row label="Reacción del cliente">{m.reaction}</Row> : null}
        {m.my_reaction ? <Row label="Tu reacción">{m.my_reaction}</Row> : null}
        {m.text ? <Row label="Texto"><span className="block max-h-48 select-text overflow-y-auto whitespace-pre-wrap">{m.text}</span></Row> : null}
        {m.transcript ? <Row label="Transcripción por IA"><span className="block max-h-48 select-text overflow-y-auto whitespace-pre-wrap">{m.transcript.text}</span></Row> : null}
      </dl>
      <div className="flex justify-end">
        <Button autoFocus onClick={onClose}>Cerrar</Button>
      </div>
    </Modal>
  );
}
