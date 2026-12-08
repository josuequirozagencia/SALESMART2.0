import { useEffect, useState } from 'react';
import { ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import type { ChatMessage, Conversation } from '../../lib/types';
import { Alert, Button, Input, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { channelTag } from './inboxFormat';
import { forwardBlock } from './menuRules';
import { useForwardMessage, useForwardTargets } from './useInbox';

const FILE_LABEL: Record<string, string> = { image: 'Foto', video: 'Video', audio: 'Audio', document: 'Documento' };
const SEARCH_MS = 250;
/** Respuestas cuyo motivo ya viene escrito para la persona: ventana, baja del contacto, archivo no disponible o no admitido, almacenamiento caído. */
const EXPLAINED = new Set([409, 413, 415, 422, 503]);

const where = (c: Conversation): string => [c.contact.phone, channelTag(c.channel) ?? c.channel.name].filter(Boolean).join(' · ');

/** Lo que se va a reenviar, en pocas líneas (nunca el nombre del archivo). */
function Preview({ m }: { m: ChatMessage }) {
  const file = FILE_LABEL[m.kind];
  return (
    <div className="max-h-40 overflow-y-auto rounded-xl bg-surface2 px-3 py-2 text-[13px]">
      {file ? <span className="block text-[12px] font-semibold text-muted">{file}</span> : null}
      {m.text ? <span className="block whitespace-pre-wrap break-words">{m.text}</span> : null}
    </div>
  );
}

/**
 * Reenviar un mensaje a otra conversación (menú de mensajes, Fase 2): se busca el destino, se confirma y sale como un mensaje nuevo de quien reenvía. Las que no admiten el reenvío se ven
 * apagadas con su motivo.
 */
export function ForwardDialog({ m, from, onClose, onSent }: { m: ChatMessage; from: string; onClose: () => void; onSent: (name: string) => void }) {
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  // La llave se fija al elegir el destino: reintentar tras un fallo de red no lo manda dos veces
  const [chosen, setChosen] = useState<{ c: Conversation; key: string } | null>(null);
  const [error, setError] = useState<string>();
  const targets = useForwardTargets(search);
  const send = useForwardMessage(from);
  useEffect(() => {
    const t = setTimeout(() => setSearch(text.trim()), SEARCH_MS);
    return () => clearTimeout(t);
  }, [text]);

  const withFile = FILE_LABEL[m.kind] !== undefined;
  const list = (targets.data ?? []).filter((c) => c.id !== from);

  const submit = (): void => {
    if (!chosen || send.isPending) return;
    setError(undefined);
    send.mutate(
      { messageId: m.id, to: chosen.c.id, key: chosen.key },
      {
        onSuccess: () => onSent(chosen.c.contact.name),
        onError: (e) => setError(e instanceof ApiError && EXPLAINED.has(e.status) ? e.message : friendlyError(e, 'No pudimos reenviar el mensaje.')),
      },
    );
  };

  if (chosen) {
    return (
      <Modal title="Reenviar mensaje" onClose={onClose}>
        <p className="text-[13.5px]">Vas a reenviar a <strong className="break-words">{chosen.c.contact.name}</strong> <span className="text-muted">({where(chosen.c)})</span>.</p>
        <Preview m={m} />
        <p className="text-[12.5px] text-muted">El cliente lo recibe como un mensaje normal.</p>
        {error ? <Alert>{error}</Alert> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={() => { setChosen(null); setError(undefined); }} disabled={send.isPending}>Volver</Button>
          <Button variant="primary" autoFocus loading={send.isPending} onClick={submit}>Reenviar</Button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Reenviar mensaje" onClose={onClose}>
      <Preview m={m} />
      <Input type="search" autoFocus aria-label="Buscar la conversación de destino" placeholder="Buscar por nombre o teléfono" value={text} onChange={(e) => setText(e.target.value)} />
      {targets.isPending ? <div className="grid place-items-center py-6 text-muted"><Spinner label="Cargando conversaciones" /></div> : null}
      {targets.isError ? <Alert>{friendlyError(targets.error, 'No pudimos cargar las conversaciones.')} <Button variant="link" onClick={() => void targets.refetch()}>Reintentar</Button></Alert> : null}
      {targets.data && list.length === 0 ? <p className="py-3 text-center text-[13px] text-muted">{search ? 'Ninguna conversación abierta coincide con la búsqueda.' : 'No hay otra conversación abierta a la que reenviar.'}</p> : null}
      {list.length > 0 ? (
        <ul aria-label="Conversaciones" className="grid max-h-[45vh] gap-1 overflow-y-auto">
          {list.map((c) => {
            const block = forwardBlock(c, withFile);
            return (
              <li key={c.id}>
                <button type="button" disabled={block !== null} onClick={() => { setChosen({ c, key: crypto.randomUUID() }); setError(undefined); }} className="grid min-h-11 w-full rounded-xl px-3 py-1.5 text-left hover:bg-surface2 disabled:cursor-not-allowed disabled:hover:bg-transparent">
                  <span className={`truncate text-[13.5px] font-semibold ${block ? 'text-muted' : ''}`}>{c.contact.name}</span>
                  <span className="truncate text-[12px] text-muted">{block ?? where(c)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex justify-end"><Button onClick={onClose}>Cancelar</Button></div>
    </Modal>
  );
}
