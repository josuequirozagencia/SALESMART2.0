import { Alert, Button } from '../../ui/controls';
import { Pill, type PillKind } from '../../ui/Pill';
import { useCopied } from '../../ui/useCopied';
import type { Appointment } from './useAppointments';

/**
 * «Videollamada (Google Meet)» (V28, ADR-67): la casilla del formulario de «Agendar». Con el calendario de Google conectado se puede encender; si no, queda apagada y dice por qué y dónde
 * arreglarlo (no se oculta, para que se descubra). Encenderla obliga a crear el evento en Google (de ahí sale el enlace).
 */
export function VideoCallToggle({ available, value, onChange }: { available: boolean; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <section aria-label="Videollamada" className="grid gap-1.5 rounded-xl border border-line p-3">
      <label className={`flex items-start gap-3 text-[13.5px] ${available ? 'cursor-pointer' : 'opacity-70'}`}>
        <input type="checkbox" role="switch" className="mt-1" checked={available && value} disabled={!available} onChange={(e) => onChange(e.target.checked)} />
        <span className="grid">
          <span className="font-semibold">Videollamada (Google Meet)</span>
          <span className="text-[12.5px] text-muted">
            {available
              ? 'Se crea un enlace de Google Meet con la cita. Si la reprogramas, el enlace se conserva. Google puede tardar unos segundos en entregarlo.'
              : 'Disponible cuando el calendario de Google de la empresa esté conectado (arriba se explica cómo).'}
          </span>
        </span>
      </label>
    </section>
  );
}

/** Las variables que se pueden usar en el mensaje, en el orden en que se ofrecen. */
const VARIABLE_HINT: Record<string, string> = {
  primer_nombre: 'primer nombre del cliente',
  nombre: 'nombre del cliente',
  fecha: 'día de la cita',
  hora: 'hora de la cita',
  tipo: 'tipo de cita',
  hecho: 'lo que pasa, con el nombre que le da el tipo (p. ej. «fecha de pago»)',
  asesor: 'quien atiende',
  agenda: 'nombre de la agenda compartida',
  enlace_videollamada: 'enlace de Google Meet',
  mi_nombre: 'tu nombre',
  empresa: 'nombre de la empresa',
};

/**
 * «Enviar mensaje de confirmación»: un texto que sale al cliente al agendar. Encendido por tipo de cita pero apagado en cada cita (se elige). El texto se puede editar; con videollamada propone
 * uno que lleva el enlace.
 */
export function ConfirmationSection({
  enabled,
  onEnabled,
  text,
  onText,
  video,
  variables,
  error,
}: {
  enabled: boolean;
  onEnabled: (v: boolean) => void;
  text: string;
  onText: (v: string) => void;
  video: boolean;
  variables: string[];
  error?: string;
}) {
  const shown = variables.filter((v) => (v === 'enlace_videollamada' ? video : v in VARIABLE_HINT));
  return (
    <section aria-label="Mensaje de confirmación" className="grid gap-2 rounded-xl border border-line p-3">
      <label className="flex cursor-pointer items-start gap-3 text-[13.5px]">
        <input type="checkbox" role="switch" className="mt-1" checked={enabled} onChange={(e) => onEnabled(e.target.checked)} />
        <span className="grid">
          <span className="font-semibold">Enviar mensaje de confirmación</span>
          <span className="text-[12.5px] text-muted">Sale a la conversación en cuanto agendas{video ? ' y lleva el enlace de la videollamada cuando Google lo entrega' : ''}. Sale desde la misma conexión del chat.</span>
        </span>
      </label>
      {enabled ? (
        <div className="grid gap-1.5">
          <label className="grid gap-1 text-[13px]">
            <span className="font-medium">Mensaje</span>
            <textarea className="min-h-[88px] rounded-lg border border-line bg-surface px-3 py-2 text-[13.5px]" value={text} maxLength={1000} onChange={(e) => onText(e.target.value)} aria-invalid={error ? true : undefined} />
          </label>
          <p className="text-[12px] text-muted">
            Variables: {shown.map((v, i) => <span key={v}>{i > 0 ? ', ' : ''}<code title={VARIABLE_HINT[v] ?? v}>{`{{${v}}}`}</code></span>)}
          </p>
          {error ? <p role="alert" className="text-[12.5px] text-crit">{error}</p> : null}
        </div>
      ) : null}
    </section>
  );
}

const VIDEO_MARK: Record<'pending' | 'ready' | 'failed', { label: string; kind: PillKind }> = {
  pending: { label: 'Preparando el enlace', kind: 'info' },
  ready: { label: 'Enlace listo', kind: 'ok' },
  failed: { label: 'No se pudo crear el enlace', kind: 'crit' },
};

const CONFIRMATION_LABEL: Record<NonNullable<Appointment['confirmation']>['state'], string> = {
  pending: 'Confirmación por enviar',
  sent: 'Confirmación enviada',
  sent_awaiting_link: 'Confirmación enviada; el enlace va aparte cuando esté listo',
  skipped: 'Confirmación no enviada',
};

const CONFIRMATION_REASON: Record<string, string> = {
  consent_revoked: 'el contacto pidió no recibir mensajes',
  window_closed: 'la ventana de 24 h de WhatsApp está cerrada',
  missing_variable: 'faltaba un dato del contacto',
  channel_off: 'la conexión está apagada',
  appointment_closed: 'la cita ya se cerró',
  link_unavailable: 'Google no entregó el enlace',
  error: 'hubo un error',
};

/** El bloque «Videollamada» del detalle de la cita: enlace con Copiar y Abrir, el estado mientras Google lo prepara y «Reintentar» si falló. */
export function VideoCallBlock({ appointment, onRetry, retrying, canEdit }: { appointment: Appointment; onRetry: () => void; retrying: boolean; canEdit: boolean }) {
  const [copied, markCopied] = useCopied(2000);
  const v = appointment.video;
  if (!v?.enabled) return null;
  const copy = async (url: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url);
      markCopied();
    } catch {
      /* sin permiso del portapapeles: el enlace sigue a la vista */
    }
  };
  const c = appointment.confirmation;
  return (
    <section aria-label="Videollamada" className="grid gap-1.5 rounded-xl border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-semibold">Videollamada (Google Meet)</span>
        {appointment.status === 'scheduled' && v.state !== 'none' ? <Pill kind={VIDEO_MARK[v.state].kind}>{VIDEO_MARK[v.state].label}</Pill> : null}
      </div>
      {appointment.status === 'scheduled' && v.state === 'ready' && v.url ? (
        <div className="flex flex-wrap items-center gap-2">
          <a href={v.url} target="_blank" rel="noopener noreferrer" className="break-all text-[13px] font-semibold text-accent underline">{v.url}</a>
          <Button type="button" variant="secondary" onClick={() => void copy(v.url!)}>{copied ? 'Copiado' : 'Copiar'}</Button>
        </div>
      ) : null}
      {appointment.status === 'scheduled' && v.state === 'pending' ? <p className="text-[12.5px] text-muted">Google está preparando el enlace; aparece aquí en unos segundos.</p> : null}
      {appointment.status === 'scheduled' && v.state === 'failed' ? (
        <div className="grid gap-1.5">
          <Alert>{v.error ?? 'Google no entregó el enlace de la videollamada.'}</Alert>
          {canEdit ? <Button type="button" variant="secondary" disabled={retrying} onClick={onRetry}>{retrying ? 'Reintentando…' : 'Reintentar'}</Button> : null}
        </div>
      ) : null}
      {c ? <p className="text-[12.5px] text-muted">{CONFIRMATION_LABEL[c.state]}{c.reason && c.state !== 'sent' ? ` (${CONFIRMATION_REASON[c.reason] ?? c.reason})` : ''}.</p> : null}
    </section>
  );
}

/** La confirmación también puede existir sin videollamada: este bloque corto la muestra en ese caso. */
export function ConfirmationNote({ appointment }: { appointment: Appointment }) {
  const c = appointment.confirmation;
  if (!c || appointment.video?.enabled) return null;
  return <p className="text-[12.5px] text-muted">{CONFIRMATION_LABEL[c.state]}{c.reason && c.state !== 'sent' ? ` (${CONFIRMATION_REASON[c.reason] ?? c.reason})` : ''}.</p>;
}
