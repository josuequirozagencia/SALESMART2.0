import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Pill } from '../../ui/Pill';
import { personName } from '../inbox/inboxFormat';

/** La calificación de un contacto (ADR-102): interés y si quiere horarios, precios o ambos; la pone el agente de IA o una persona. */
export interface Qualification {
  interest: string;
  wants_schedule: boolean;
  wants_price: boolean;
  source: 'ai' | 'manual';
  by: { id: string; name: string } | null;
  agent: { id: string; name: string } | null;
  conversation_id: string | null;
  created_at: string;
  updated_at: string;
}

const wants = (q: { wants_schedule: boolean; wants_price: boolean }): string => [q.wants_schedule ? 'horarios' : null, q.wants_price ? 'precios' : null].filter(Boolean).join(' y ');

/**
 * «Prospecto calificado» en la ficha y en el panel del contacto. El servidor decide quién puede ver y cambiar; `canWrite` solo oculta los botones en la vista de solo lectura.
 * `conversationId`: la conversación que se está mirando (no se ofrece enlazar a la misma).
 */
export function QualificationSection({ contactId, canWrite, revoked, conversationId }: { contactId: string; canWrite: boolean; revoked: boolean; conversationId?: string }) {
  const qc = useQueryClient();
  const key = ['qualification', contactId];
  const q = useQuery({ queryKey: key, retry: false, staleTime: 10_000, queryFn: () => api<{ qualification: Qualification | null }>(`/contacts/${contactId}/qualification`) });
  const [editing, setEditing] = useState(false);
  const [interest, setInterest] = useState('');
  const [schedule, setSchedule] = useState(false);
  const [price, setPrice] = useState(false);
  const [error, setError] = useState<string>();
  const done = (r: { qualification: Qualification | null }): void => {
    qc.setQueryData(key, r);
    setEditing(false);
    setError(undefined);
    // La marca se ve también en la fila del Inbox y en la tarjeta del tablero
    for (const k of ['contacts', 'conversations', 'opportunities']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const mark = useMutation({ mutationFn: (body: { interest: string; wants_schedule: boolean; wants_price: boolean }) => api<{ qualification: Qualification | null }>(`/contacts/${contactId}/qualification`, { method: 'PUT', body }), onSuccess: done, onError: (e) => setError(friendlyError(e, 'No pudimos guardar la calificación.')) });
  const remove = useMutation({ mutationFn: () => api<{ qualification: null }>(`/contacts/${contactId}/qualification`, { method: 'DELETE' }), onSuccess: done, onError: (e) => setError(friendlyError(e, 'No pudimos quitar la calificación.')) });

  if (q.isPending) return <Spinner label="Cargando la calificación" />;
  if (q.isError || !q.data) return <p className="text-[13px] text-muted">No pudimos cargar la calificación.</p>;
  const current = q.data.qualification ?? null;

  const open = (): void => {
    setInterest(current?.interest ?? '');
    setSchedule(current?.wants_schedule ?? false);
    setPrice(current?.wants_price ?? false);
    setError(undefined);
    setEditing(true);
  };
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    if (interest.trim() === '') return setError('Escribe el área o producto que le interesa.');
    if (!schedule && !price) return setError('Marca si quiere saber horarios, precios o ambos.');
    mark.mutate({ interest: interest.trim(), wants_schedule: schedule, wants_price: price });
  };

  if (editing) {
    return (
      <form onSubmit={submit} noValidate aria-label="Calificar prospecto" className="grid gap-2 text-[13px]">
        <label className="grid gap-1 font-semibold">
          Área o producto que le interesa
          <input value={interest} maxLength={120} onChange={(e) => setInterest(e.target.value)} className="min-h-11 w-full min-w-0 rounded-[10px] border border-line bg-surface px-3 text-[14px] font-normal" />
        </label>
        <fieldset className="flex flex-wrap gap-x-4">
          <legend className="font-semibold">Quiere saber</legend>
          <label className="inline-flex min-h-11 items-center gap-2"><input type="checkbox" checked={schedule} onChange={(e) => setSchedule(e.target.checked)} />Horarios</label>
          <label className="inline-flex min-h-11 items-center gap-2"><input type="checkbox" checked={price} onChange={(e) => setPrice(e.target.checked)} />Precios</label>
        </fieldset>
        {error ? <Alert>{error}</Alert> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={() => setEditing(false)}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={mark.isPending}>Guardar calificación</Button>
        </div>
      </form>
    );
  }

  if (!current) {
    return (
      <div className="grid gap-2 text-[13px]">
        <p className="text-muted">{revoked ? 'Pidió no ser contactado: no se puede marcar como calificado.' : 'Aún no está calificado: falta saber qué le interesa y si quiere horarios o precios.'}</p>
        {canWrite && !revoked ? <div><Button type="button" onClick={open}>Marcar como calificado</Button></div> : null}
        {error ? <Alert>{error}</Alert> : null}
      </div>
    );
  }

  return (
    <div className="grid gap-1.5 text-[13px]">
      <div><Pill kind="ok">★ Prospecto calificado</Pill></div>
      <p className="break-words"><span className="text-muted">Interés: </span><b>{current.interest}</b></p>
      <p><span className="text-muted">Quiere saber: </span>{wants(current)}</p>
      <p className="text-[12px] text-muted">{current.source === 'ai' ? `Lo marcó ${current.agent?.name ?? 'el agente de IA'}` : `Lo marcó ${current.by ? personName(current.by.name) : 'una persona'}`} · {shortDateTime(current.created_at)}</p>
      {current.conversation_id && current.conversation_id !== conversationId ? <Link to={`/inbox/${current.conversation_id}`} className="inline-flex min-h-9 items-center font-semibold text-accent underline">Ver la conversación</Link> : null}
      {canWrite ? (
        <div className="flex flex-wrap gap-2">
          {revoked ? null : <Button type="button" onClick={open}>Corregir</Button>}
          <Button type="button" loading={remove.isPending} onClick={() => remove.mutate()}>Quitar</Button>
        </div>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}
    </div>
  );
}
