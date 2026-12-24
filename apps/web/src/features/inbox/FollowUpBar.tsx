import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import type { Conversation, FollowUpPanel } from '../../lib/types';
import { useNow } from '../../lib/useNow';
import { useBreakpoint } from '../../ui/breakpoints';
import { Drawer } from '../../ui/Drawer';
import { Icon } from '../../ui/Icon';
import { Modal } from '../../ui/Modal';
import { Pill, type PillKind } from '../../ui/Pill';
import { Alert, Button } from '../../ui/controls';
import { shortDateTime } from '../../lib/format';
import { REPLIED_CHIP_MS, STATUS_LABEL, STEP_STATUS, barModel, endedText, modeLabel, progressText, silenceText } from './followUpFormat';
import { personName } from './inboxFormat';
import { useFollowUp, useFollowUpAction, type FollowUpAction } from './useInbox';

const MESSAGES: Record<FollowUpAction, string> = {
  activate: 'No pudimos activar el seguimiento.',
  pause: 'No pudimos pausar el seguimiento.',
  resume: 'No pudimos reanudar el seguimiento.',
  cancel: 'No pudimos cancelar el seguimiento.',
};

/** Lo que pasará al activar: el agente, cada paso con su hora estimada y cuándo se detiene solo. */
function ActivateBody({ p, pending, error, onConfirm, onClose }: { p: FollowUpPanel; pending: boolean; error: string | undefined; onConfirm: () => void; onClose: () => void }) {
  return (
    <div className="grid gap-3 text-[13px]">
      <p>
        {p.agent ? <>El agente <b>{p.agent.name}</b> escribirá al cliente</> : <>El agente escribirá al cliente</>} si no responde. {p.preview.length === 1 ? 'Es 1 paso.' : `Son ${p.preview.length} pasos.`}
      </p>
      <ol aria-label="Pasos del seguimiento" className="grid gap-1.5">
        {p.preview.map((s) => (
          <li key={s.position} className="flex flex-wrap items-baseline justify-between gap-x-3 rounded-lg border border-line px-3 py-2">
            <span><b>Paso {s.position}</b> · {modeLabel(s.mode)}</span>
            <span className="text-muted">{shortDateTime(s.estimated_at)}</span>
            {s.outside_window ? <span className="w-full text-[12px] text-warn">{s.template ? `Cae fuera de las 24 h de WhatsApp: saldrá la plantilla «${s.template}».` : 'Cae fuera de la ventana de 24 h de WhatsApp: se omitirá.'}</span> : null}
          </li>
        ))}
      </ol>
      <p className="text-muted">Se detiene solo si el cliente responde o una persona le escribe. Las horas son estimadas y respetan el horario del departamento.</p>
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button className="min-h-11 flex-1 sm:flex-none" onClick={onClose}>Ahora no</Button>
        <Button variant="primary" className="min-h-11 flex-1 sm:flex-none" loading={pending} onClick={onConfirm}>Activar seguimiento</Button>
      </div>
    </div>
  );
}

/** La confirmación: ventana en escritorio y hoja inferior en el teléfono (con los botones al alcance del pulgar). */
function ActivateDialog({ c, p, onClose }: { c: Conversation; p: FollowUpPanel; onClose: () => void }) {
  const act = useFollowUpAction(c.id);
  const mobile = useBreakpoint() === 'mobile';
  const [error, setError] = useState<string>();
  const confirm = (): void => {
    setError(undefined);
    act.mutate('activate', { onSuccess: onClose, onError: (e) => setError(friendlyError(e, MESSAGES.activate)) });
  };
  const body = <ActivateBody p={p} pending={act.isPending} error={error} onConfirm={confirm} onClose={onClose} />;
  return mobile ? (
    <Drawer label="Activar seguimiento con IA" placement="bottom" onClose={onClose}>
      <div className="grid gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <h2 className="text-[16px] font-bold">Activar seguimiento con IA</h2>
        {body}
      </div>
    </Drawer>
  ) : (
    <Modal title="Activar seguimiento con IA" onClose={onClose}>{body}</Modal>
  );
}

/** Los botones de una cadena viva: pausar o reanudar, y cancelar (con confirmación en línea: cancelar no se deshace). */
function LiveButtons({ c, p, compact }: { c: Conversation; p: FollowUpPanel; compact?: boolean }) {
  const act = useFollowUpAction(c.id);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string>();
  const run = (a: FollowUpAction): void => {
    setError(undefined);
    act.mutate(a, { onSuccess: () => setAsking(false), onError: (e) => setError(friendlyError(e, MESSAGES[a])) });
  };
  const size = compact ? 'min-h-11 px-3 py-1 text-[13px]' : 'min-h-11 px-3 py-2 text-[13px] md:min-h-9';
  return (
    <>
      {asking ? (
        <span role="group" aria-label="Confirmar la cancelación" className="flex flex-wrap items-center gap-2 text-[12.5px]">
          ¿Cancelar el seguimiento? No se puede deshacer.
          <Button variant="danger" className={size} loading={act.isPending} onClick={() => run('cancel')}>Sí, cancelar</Button>
          <Button className={size} onClick={() => setAsking(false)}>No</Button>
        </span>
      ) : (
        <>
          {p.can.pause ? <Button className={size} loading={act.isPending} onClick={() => run('pause')}><Icon name="pause" size={14} aria-hidden="true" />Pausar</Button> : null}
          {p.can.resume ? <Button variant="primary" className={size} loading={act.isPending} onClick={() => run('resume')}><Icon name="play" size={14} aria-hidden="true" />Reanudar</Button> : null}
          {p.can.cancel ? <Button variant="danger" className={size} onClick={() => setAsking(true)}>Cancelar seguimiento</Button> : null}
        </>
      )}
      {error ? <span role="alert" className="w-full text-[12.5px] text-crit">{error}</span> : null}
    </>
  );
}

/**
 * La barra del chat sobre el redactor (ADR-87): si el último mensaje es nuestro y el cliente no ha respondido, ofrece «Activar seguimiento con IA»; con un seguimiento en curso muestra su paso,
 * el próximo envío y pausar o cancelar; al terminar, lo dice. Sin nada que decir no ocupa lugar. Es la misma barra en escritorio y en el teléfono (los botones miden 44 px al tacto).
 */
export function FollowUpBar({ c }: { c: Conversation }) {
  const q = useFollowUp(c.id);
  const now = useNow(60_000);
  const [open, setOpen] = useState(false);
  const p = q.data;
  if (!p || c.status === 'closed') return null;
  const m = barModel(p, now);
  if (m.kind === 'none') return null;
  const tone = m.kind === 'live' ? 'border-accent bg-accent-soft' : 'border-line bg-surface2';
  return (
    <div role="region" aria-label="Seguimiento con IA" className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-1.5 text-[12.5px] ${tone}`}>
      <Icon name="bot" size={16} aria-hidden="true" className="shrink-0 text-accent" />
      <div className="min-w-0 flex-1 basis-40">
        <p className="font-semibold">{m.text}</p>
        {m.kind === 'live' && m.detail ? <p className="text-muted">{m.detail}</p> : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {m.kind === 'offer' || (m.kind === 'ended' && m.again) ? (
          <Button variant="primary" className="min-h-11 px-3 py-1 text-[13px] md:min-h-9" onClick={() => setOpen(true)}>{m.kind === 'ended' ? 'Activar de nuevo' : 'Activar seguimiento con IA'}</Button>
        ) : null}
        {m.kind === 'live' ? <LiveButtons c={c} p={p} compact /> : null}
      </div>
      {open ? <ActivateDialog c={c} p={p} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

const PILL: Record<string, PillKind> = { active: 'accent', paused: 'warn', finished_no_reply: 'muted', replied: 'ok', cancelled: 'muted' };

/** La tarjeta del panel del contacto: el estado del seguimiento, sus pasos, y activarlo (o por qué no se puede). */
export function FollowUpPanelBlock({ c }: { c: Conversation }) {
  const q = useFollowUp(c.id);
  const now = useNow(60_000);
  const [open, setOpen] = useState(false);
  const p = q.data;
  if (!p || (!p.agent && !p.chain)) return null;
  const chain = p.chain;
  const live = chain !== null && (chain.status === 'active' || chain.status === 'paused');
  const repliedFresh = chain?.status === 'replied' && chain.replied_at !== null && now - Date.parse(chain.replied_at) < REPLIED_CHIP_MS;
  const why = chain && !live ? endedText(chain.ended_reason) : null;
  const silence = silenceText(p.silent_since, now);
  return (
    <section aria-label="Estado del seguimiento con IA" className="mx-4 mt-3 grid gap-2 rounded-xl border border-line bg-surface px-3 py-2.5 text-[13px]">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-[13px] font-bold"><Icon name="bot" size={16} aria-hidden="true" />Seguimiento con IA</h3>
        {chain ? <Pill kind={PILL[chain.status] ?? 'muted'}>{STATUS_LABEL[chain.status]}</Pill> : null}
      </div>
      {chain ? (
        <p className="text-muted">
          {progressText(chain)}
          {chain.recovered ? ' · recuperado: el cliente respondió después de terminar' : ''}
          {repliedFresh && chain.replied_step ? ` · respondió al paso ${chain.replied_step}` : ''}
          {live && chain.status === 'active' && chain.next_send_at ? ` · próximo envío ${shortDateTime(chain.next_send_at)}` : ''}
          {why && chain.status === 'cancelled' ? ` · ${why}` : ''}
          {chain.origin === 'manual' && chain.activated_by ? ` · lo activó ${personName(chain.activated_by.name)}` : chain.origin === 'auto' ? ' · automático' : chain.origin === 'form' ? ' · por un formulario' : chain.origin === 'stage' ? (chain.stage ? ` · por la etapa «${chain.stage}»` : ' · por etapa del pipeline') : ''}
        </p>
      ) : silence ? <p className="text-muted">{silence}</p> : null}
      {live ? <div className="flex flex-wrap gap-2"><LiveButtons c={c} p={p} /></div> : null}
      {!live && p.can.activate ? <Button variant="primary" className="min-h-11 w-full justify-center md:min-h-9" onClick={() => setOpen(true)}>Activar seguimiento con IA</Button> : null}
      {!live && !p.can.activate && p.block && c.status !== 'closed' ? (
        <div className="grid gap-1.5">
          <Button className="min-h-11 w-full justify-center md:min-h-9" disabled aria-describedby={`fu-why-${c.id}`}>Activar seguimiento con IA</Button>
          <p id={`fu-why-${c.id}`} className="text-[12.5px] text-muted">{p.block.message}</p>
        </div>
      ) : null}
      {p.steps.length > 0 ? (
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer items-center text-[12.5px] font-semibold text-accent md:min-h-8">Ver pasos</summary>
          <ol aria-label="Pasos del seguimiento" className="grid gap-1 pt-1">
            {p.steps.map((s) => (
              <li key={s.position} className="flex flex-wrap items-baseline justify-between gap-x-3 rounded-lg bg-surface2 px-2.5 py-1.5 text-[12.5px]">
                <span><b>Paso {s.position}</b> · {modeLabel(s.mode)}</span>
                <span className="text-muted">{STEP_STATUS[s.status]}{s.due_at ? ` · ${shortDateTime(s.processed_at ?? s.due_at)}` : ''}</span>
              </li>
            ))}
          </ol>
        </details>
      ) : null}
      {open ? <ActivateDialog c={c} p={p} onClose={() => setOpen(false)} /> : null}
    </section>
  );
}
