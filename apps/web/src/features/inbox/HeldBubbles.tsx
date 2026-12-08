import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import type { Conversation, HeldMessage } from '../../lib/types';
import { Alert, Button } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { mmss } from './composerParts';
import { restoreText } from './draftStore';
import { useHeldActions, useHeldMessages } from './useInbox';

/** Por qué no salió, dicho para una persona (los códigos los pone el servidor). */
export const HELD_REASON: Record<string, string> = {
  edit_abandoned: 'La edición quedó abierta y no se envió.',
  conversation_closed: 'La conversación se finalizó antes de que saliera.',
  conversation_changed: 'La conversación cambió de manos antes de que saliera.',
  window_closed: 'Se cerró la ventana de 24 horas antes de que saliera.',
  channel_unavailable: 'La conexión no estaba disponible.',
  not_allowed: 'Quien lo escribió ya no puede enviarlo.',
  late: 'No salió a su hora y no lo enviamos tarde sin avisarte.',
};

/** Lo que está en espera o sin enviar, y cuándo lo respondió el servidor (para contar desde ahí sin depender del reloj del aparato). */
export function useThreadHeld(conversationId: string): { items: HeldMessage[]; since: number } {
  const q = useHeldMessages(conversationId);
  const items = (q.data?.items ?? []).filter((h) => h.status === 'waiting' || h.status === 'editing' || h.status === 'unsent');
  return { items, since: q.dataUpdatedAt };
}

/** Segundos que faltan, contando desde que llegó la respuesta del servidor. */
function useSecondsLeft(h: HeldMessage, since: number): number {
  const [now, setNow] = useState(() => Date.now());
  const running = h.status === 'waiting';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [running]);
  return running ? Math.max(0, h.seconds_left - Math.floor(Math.max(0, now - since) / 1000)) : 0;
}

const BUTTON = '!px-3 !py-1 !text-[12px] max-md:min-h-11';

interface Notify {
  /** Se deshizo un envío propio: para volver a poner lo que citaba. */
  onUndone: (h: HeldMessage) => void;
  /** Un aviso que debe verse aunque la burbuja ya no esté. */
  onNotice: (text: string) => void;
}

function Bubble({ h, c, since, onUndone, onNotice }: { h: HeldMessage; c: Conversation; since: number } & Notify) {
  const qc = useQueryClient();
  const { edit, save, discard, sendNow } = useHeldActions(c.id);
  const left = useSecondsLeft(h, since);
  // El cuadro de edición se abre en ESTA pantalla al pulsar «Editar»; si la fila ya venía en edición (otra pestaña, o se salió y volvió), se ofrece seguir
  const [draft, setDraft] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const editing = draft !== null && h.status !== 'sent';
  const due = h.status === 'waiting' && left === 0;
  const unsent = h.status === 'unsent';

  // Al llegar a cero el servidor lo envía: se vuelve a mirar enseguida y otra vez un poco después, por si aún no había confirmado
  useEffect(() => {
    if (!due) return;
    const look = (): void => {
      void qc.invalidateQueries({ queryKey: ['held', c.id] });
      void qc.invalidateQueries({ queryKey: ['messages', c.id] });
    };
    const first = setTimeout(look, 700);
    const again = setTimeout(look, 2_500);
    return () => {
      clearTimeout(first);
      clearTimeout(again);
    };
  }, [due, c.id, qc]);
  useEffect(() => {
    if (editing) field.current?.focus();
  }, [editing]);

  const failed = [edit, save, discard, sendNow].find((m) => m.isError);
  const busy = edit.isPending || save.isPending || discard.isPending || sendNow.isPending;
  // Si el mensaje ya salió, la burbuja desaparece al refrescar: lo que se hace después de la respuesta no puede depender de que siga en pantalla (por eso `mutateAsync`)
  const tooLate = (e: unknown): void => {
    if (e instanceof ApiError && e.code === 'HELD_ALREADY_SENT') onNotice('Ese mensaje ya salió');
  };
  const startEdit = (): void => void edit.mutateAsync(h.id).then(() => setDraft(h.text), tooLate);
  const submit = (): void => {
    const text = draft?.trim() ?? '';
    if (text === '' || save.isPending) return;
    save.mutate({ heldId: h.id, text }, { onSuccess: () => setDraft(null) });
  };
  const undo = (): void =>
    void discard.mutateAsync(h.id).then((r) => {
      setDraft(null);
      restoreText(c.id, r.text);
      onUndone(r);
    }, tooLate);

  const label = unsent ? 'Mensaje que no salió' : h.status === 'editing' ? 'Mensaje en edición, todavía no sale' : 'Mensaje en espera de salir';
  return (
    <li className="mt-2.5 flex justify-end">
      <div role="group" aria-label={label} className={`grid max-w-[min(80%,420px)] gap-1.5 rounded-2xl border-2 border-dashed px-3 py-2 text-[13px] ${editing ? 'w-full' : 'w-fit'} ${unsent ? 'border-crit bg-crit-soft text-fg' : 'border-accent/60 bg-surface text-fg'}`}>
        <p className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-semibold text-muted">
          <Icon name="clock" size={13} />
          {unsent ? (
            <span>No salió</span>
          ) : h.status === 'editing' ? (
            <span>Editando · no sale hasta que guardes</span>
          ) : due ? (
            <span>Enviando…</span>
          ) : (
            <>
              {/* La cuenta cambia cada segundo: al lector de pantalla se le dice una sola vez */}
              <span aria-hidden="true">Sale en {mmss(left)}</span>
              <span className="sr-only">Sale en unos segundos. Puedes editarlo o deshacer el envío.</span>
            </>
          )}
        </p>
        {editing ? (
          <textarea
            ref={field}
            aria-label="Editar el mensaje antes de que salga"
            rows={3}
            maxLength={4096}
            value={draft}
            className="w-full resize-y rounded-[10px] border border-line bg-surface px-3 py-2 text-[16px] text-fg md:text-[13px]"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia?.('(pointer: coarse)').matches) {
                e.preventDefault();
                submit();
              }
            }}
          />
        ) : (
          <p className="whitespace-pre-wrap break-words">{h.text}</p>
        )}
        {unsent ? <p className="text-[12px] text-muted">{HELD_REASON[h.reason ?? ''] ?? 'No pudo salir.'}</p> : null}
        {due || (!c.can.reply && !unsent) ? null : (
          <div className="flex flex-wrap justify-end gap-2">
            {editing ? (
              <>
                <Button variant="primary" className={BUTTON} loading={save.isPending} disabled={busy || draft.trim() === ''} onClick={submit}>Guardar</Button>
                <Button className={BUTTON} loading={discard.isPending} disabled={busy} onClick={undo}>Deshacer envío</Button>
              </>
            ) : unsent ? (
              <>
                {h.mine && c.can.reply ? <Button variant="primary" className={BUTTON} loading={sendNow.isPending} disabled={busy} onClick={() => sendNow.mutate(h.id)}>Enviar ahora</Button> : null}
                {h.mine && c.can.reply ? <Button className={BUTTON} loading={edit.isPending} disabled={busy} onClick={startEdit}>Editar</Button> : null}
                <Button className={BUTTON} loading={discard.isPending} disabled={busy} onClick={h.mine ? undo : () => discard.mutate(h.id)}>Descartar</Button>
              </>
            ) : (
              <>
                <Button className={BUTTON} loading={edit.isPending} disabled={busy} onClick={startEdit}>{h.status === 'editing' ? 'Seguir editando' : 'Editar'}</Button>
                <Button className={BUTTON} loading={discard.isPending} disabled={busy} onClick={undo}>Deshacer envío</Button>
              </>
            )}
          </div>
        )}
        {failed ? <Alert>{friendlyError(failed.error, 'No pudimos cambiar el mensaje.')}</Alert> : null}
      </div>
    </li>
  );
}

/**
 * Los mensajes en espera DENTRO del chat (ADR-83): al final del hilo, con borde punteado y la cuenta regresiva, «Editar» y «Deshacer envío»; al vencer pasan a ser un mensaje normal. Lo que no
 * pudo salir se queda con su motivo para enviarlo, corregirlo o descartarlo.
 */
export function HeldBubbles({ c, items, since, onUndone, onNotice }: { c: Conversation; items: HeldMessage[]; since: number } & Notify) {
  if (items.length === 0) return null;
  return (
    <ul aria-label="Mensajes en espera de esta conversación" className="grid">
      {items.map((h) => <Bubble key={h.id} h={h} c={c} since={since} onUndone={onUndone} onNotice={onNotice} />)}
    </ul>
  );
}
