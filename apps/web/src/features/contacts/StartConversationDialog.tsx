import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { useIdempotencyKey } from '../../lib/idempotency';
import type { TemplateList } from '../../lib/types';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { TemplateChooser } from '../inbox/TemplatePicker';

export interface StartConnection {
  id: string;
  name: string;
  kind: 'qr' | 'official' | 'whatsapp_social' | 'other';
  mode: 'text' | 'template' | 'both' | null;
  blocked: 'already_open' | 'attended' | 'unsupported' | 'disabled' | 'not_your_department' | 'session_down' | null;
  reason: string | null;
  conversation_id: string | null;
  department_id: string | null;
}

export interface StartOptions {
  contact: { id: string; name: string; phone: string | null; consent: 'unknown' | 'granted' | 'revoked' };
  blocked: 'opted_out' | 'no_phone' | null;
  blocked_reason: string | null;
  connections: StartConnection[];
  departments: Array<{ id: string; name: string }>;
}

const KIND_LABEL: Readonly<Record<StartConnection['kind'], string>> = { qr: 'WhatsApp QR · no oficial', official: 'WhatsApp oficial', whatsapp_social: 'WhatsApp vía Zernio', other: 'Otro canal' };
const MAX_TEXT = 4096;

type Content = { text: string } | { template_id: string; params: Record<string, string> };

function StartForm({ options, onClose }: { options: StartOptions; onClose: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const idempotency = useIdempotencyKey();
  const contactId = options.contact.id;
  const usable = options.connections.filter((c) => c.blocked === null);
  const [channelId, setChannelId] = useState(usable[0]?.id ?? '');
  const connection = usable.find((c) => c.id === channelId) ?? usable[0];
  const [queue, setQueue] = useState<string>();
  const ownQueue = connection && options.departments.some((d) => d.id === connection.department_id) ? connection.department_id! : '';
  const queueId = queue ?? ownQueue;
  const [text, setText] = useState('');
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string>();

  const templates = useQuery({
    queryKey: ['start-templates', contactId, connection?.id],
    enabled: picking && connection !== undefined,
    staleTime: 0,
    retry: false,
    queryFn: () => api<TemplateList>(`/contacts/${contactId}/conversation/templates?channel_id=${connection!.id}`),
  });
  const start = useMutation({
    mutationFn: (content: Content) => {
      const body = { channel_id: connection!.id, queue_id: queueId || null, ...content };
      return api<{ conversation_id: string }>(`/contacts/${contactId}/conversation/start`, { method: 'POST', headers: { 'idempotency-key': idempotency.keyFor([contactId, body]) }, body });
    },
    onSuccess: (r) => {
      idempotency.reset();
      for (const key of ['conversations', 'contact-conversation', 'contacts', 'contact']) void qc.invalidateQueries({ queryKey: [key] });
      onClose();
      navigate(`/inbox/${r.conversation_id}`);
    },
    // Algo cambió mientras tanto (se abrió la conversación, se cayó la sesión…): se vuelve a preguntar qué se puede
    onError: () => void qc.invalidateQueries({ queryKey: ['start-options', contactId] }),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    if (text.trim() === '') return setError('Escribe el mensaje.');
    start.mutate({ text: text.trim() }, { onError: (x) => setError(friendlyError(x, 'No pudimos iniciar la conversación.')) });
  }

  const opened = options.connections.filter((c) => c.blocked === 'already_open' && c.conversation_id);
  const others = options.connections.filter((c) => c.blocked !== null && c.blocked !== 'already_open');

  return (
    <>
      <p className="text-[13px] text-muted">
        <b className="text-fg">{options.contact.name}</b>
        {options.contact.phone ? ` · ${options.contact.phone}` : ''}
      </p>

      {opened.map((c) => (
        <Alert key={c.id} kind="info">
          Ya hay una conversación abierta por «{c.name}».{' '}
          <Link to={`/inbox/${c.conversation_id}`} onClick={onClose} className="inline-block font-semibold text-accent underline max-md:py-2">Abrir conversación</Link>
        </Alert>
      ))}

      {options.blocked ? <Alert>{options.blocked_reason}.</Alert> : null}
      {!options.blocked && usable.length === 0 && opened.length === 0 ? <Alert kind="info">No hay ninguna conexión por la que puedas escribirle ahora.</Alert> : null}

      {!options.blocked && connection ? (
        <form onSubmit={submit} noValidate aria-label="Iniciar conversación" className="grid gap-3">
          <fieldset className="grid gap-1.5">
            <legend className="mb-1 text-[12.5px] font-semibold">Conexión</legend>
            {usable.map((c) => (
              <label key={c.id} className={`flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 ${c.id === connection.id ? 'border-accent bg-accent-soft' : 'border-line'}`}>
                <input type="radio" name="start-channel" value={c.id} checked={c.id === connection.id} onChange={() => { setChannelId(c.id); setQueue(undefined); setError(undefined); }} />
                <span className="grid min-w-0">
                  <b className="truncate text-[13.5px]">{c.name}</b>
                  <span className="text-[12px] text-muted">{KIND_LABEL[c.kind]}</span>
                </span>
              </label>
            ))}
          </fieldset>

          <label className="grid gap-1 text-[12.5px] font-semibold">
            Departamento
            <select value={queueId} onChange={(e) => setQueue(e.target.value)} className="min-h-11 w-full rounded-[10px] border border-line bg-surface px-2.5 py-2 text-[13.5px] font-normal md:min-h-0">
              {ownQueue === '' ? <option value="">Sin departamento</option> : null}
              {options.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>

          {options.contact.consent === 'unknown' ? <Alert kind="info">No está registrado que este contacto aceptara que le escribas: hazlo solo si te lo pidió o ya es tu cliente.</Alert> : null}
          {connection.kind === 'qr' ? <Alert kind="info">Es el primer mensaje por una línea no oficial: cuenta para su límite del día, y escribir a quien no te conoce puede hacer que WhatsApp bloquee el número.</Alert> : null}

          {connection.mode === 'text' || connection.mode === 'both' ? (
            <label className="grid gap-1 text-[12.5px] font-semibold">
              Mensaje
              <textarea value={text} onChange={(e) => { setText(e.target.value); setError(undefined); }} rows={4} maxLength={MAX_TEXT} className="w-full resize-y rounded-[10px] border border-line bg-surface px-3 py-2 text-[16px] font-normal md:text-[13.5px]" />
            </label>
          ) : (
            <p className="text-[13px] text-muted">Por esta conexión el primer mensaje tiene que ser una plantilla aprobada por Meta, que la cobra por mensaje.</p>
          )}
          {error ? <Alert>{error}</Alert> : null}

          <div className="flex flex-wrap justify-end gap-2 [&>button]:max-md:min-h-11">
            <Button type="button" onClick={onClose}>Cancelar</Button>
            {connection.mode === 'both' ? <Button type="button" onClick={() => setPicking(true)}>Usar una plantilla</Button> : null}
            {connection.mode === 'template' ? (
              <Button type="button" variant="primary" onClick={() => setPicking(true)}>Elegir plantilla</Button>
            ) : (
              <Button type="submit" variant="primary" loading={start.isPending}>Enviar mensaje</Button>
            )}
          </div>
        </form>
      ) : null}

      {others.length > 0 && !options.blocked ? (
        <ul aria-label="Conexiones no disponibles" className="grid gap-1 text-[12.5px] text-muted">
          {others.map((c) => <li key={c.id}><b>{c.name}</b>: {c.reason}.</li>)}
        </ul>
      ) : null}

      {!connection || options.blocked ? (
        <div className="flex justify-end"><Button onClick={onClose} className="max-md:min-h-11">Cerrar</Button></div>
      ) : null}

      {picking && connection ? (
        <TemplateChooser
          target={{
            channelName: connection.name,
            contact: options.contact,
            outsideWindow: connection.mode === 'template',
            list: templates,
            sending: start.isPending,
            send: (input, done) => start.mutate(input, done),
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </>
  );
}

/**
 * Escribirle primero a un contacto (ADR-85): se elige la conexión y el departamento y se manda el primer mensaje (texto por QR; plantilla por WhatsApp oficial sin ventana y por WhatsApp vía Zernio).
 * Qué se puede y por qué no, lo decide el servidor. Al salir bien, lleva a la conversación.
 */
export function StartConversationDialog({ contactId, onClose }: { contactId: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['start-options', contactId], staleTime: 0, retry: false, queryFn: () => api<StartOptions>(`/contacts/${contactId}/conversation/start-options`) });
  return (
    <Modal title="Iniciar conversación" onClose={onClose}>
      {q.isPending ? <div className="grid place-items-center py-8 text-muted"><Spinner label="Cargando conexiones" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar las conexiones.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {q.data ? <StartForm options={q.data} onClose={onClose} /> : null}
    </Modal>
  );
}
