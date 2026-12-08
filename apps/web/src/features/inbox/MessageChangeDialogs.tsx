import { useState } from 'react';
import { ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import type { ChatMessage } from '../../lib/types';
import { Alert, Button, Field } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { useDeleteMessage, useEditMessage } from './useInbox';

const MAX_LENGTH = 4096;
/** El servidor ya escribe el motivo para la persona en estas respuestas (plazo, autor, sesión caída, WhatsApp no aceptó). */
const explain = (e: unknown, fallback: string): string => (e instanceof ApiError && (e.status === 403 || e.status === 409) ? e.message : friendlyError(e, fallback));

/** Editar un mensaje que ya salió (menú de mensajes, Fase 4: solo WhatsApp por QR, 15 minutos). */
export function EditMessageDialog({ m, conversationId, onClose, onDone }: { m: ChatMessage; conversationId: string; onClose: () => void; onDone: (pending: boolean) => void }) {
  const [text, setText] = useState(m.text ?? '');
  const [error, setError] = useState<string>();
  const edit = useEditMessage(conversationId);
  const value = text.trim();
  const save = (): void => {
    setError(undefined);
    edit.mutate({ messageId: m.id, text: value }, { onSuccess: (r) => onDone(r.pending === true), onError: (e) => setError(explain(e, 'No pudimos editar el mensaje.')) });
  };
  return (
    <Modal title="Editar mensaje" onClose={onClose}>
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); if (value) save(); }}>
        <Field label="Texto del mensaje" hint="El cliente verá el mensaje corregido y marcado como editado. Si ya lo leyó, pudo ver el texto anterior.">
          {(p) => <textarea {...p} autoFocus rows={5} maxLength={MAX_LENGTH} value={text} onChange={(e) => setText(e.target.value)} className="w-full resize-y rounded-[11px] border border-line bg-surface px-3 py-2 text-[16px] md:text-[14px]" />}
        </Field>
        {error ? <Alert>{error}</Alert> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={edit.isPending} disabled={value === '' || value === (m.text ?? '').trim()}>Guardar cambio</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Confirmación de «Eliminar para todos». Dice lo que ocurre y lo que no se puede asegurar. */
export function DeleteMessageDialog({ m, conversationId, onClose, onDone }: { m: ChatMessage; conversationId: string; onClose: () => void; onDone: (pending: boolean) => void }) {
  const [error, setError] = useState<string>();
  const remove = useDeleteMessage(conversationId);
  return (
    <Modal title="Eliminar para todos" onClose={onClose}>
      <p className="m-0 text-[13.5px]">
        Se pedirá a WhatsApp que quite este mensaje del chat del cliente. WhatsApp no confirma que el cliente no lo haya visto. En Sales Smart el mensaje se conserva, marcado como eliminado. No se puede deshacer.
      </p>
      {m.text ? <p className="m-0 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-surface2 px-3 py-2 text-[13px]">{m.text}</p> : null}
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button autoFocus onClick={onClose}>Cancelar</Button>
        <Button variant="danger" loading={remove.isPending} onClick={() => { setError(undefined); remove.mutate(m.id, { onSuccess: (r) => onDone(r.pending === true), onError: (e) => setError(explain(e, 'No pudimos eliminar el mensaje.')) }); }}>Sí, eliminar para todos</Button>
      </div>
    </Modal>
  );
}
