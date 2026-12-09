import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { Drawer } from '../../ui/Drawer';
import { Icon, type IconName } from '../../ui/Icon';
import type { SellAccess } from './contactActions';

/** Las pestañas de la ficha del contacto a las que llevan las acciones rápidas (más «Datos», donde están las etiquetas). */
export type ContactTab = 'data' | 'notes' | 'tasks' | 'opportunities' | 'activity' | 'ghl' | 'agenda';

const BTN = 'relative grid size-8 place-items-center rounded-lg text-muted transition-colors hover:bg-surface2 hover:text-fg focus-visible:text-fg disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent max-md:size-11';

interface Item {
  icon: IconName;
  /** Texto de la hoja del teléfono. */
  text: string;
  /** Nombre accesible. */
  label: string;
  title: string;
  /** Por qué no se puede (se ve en la hoja del teléfono). */
  why?: string | undefined;
  disabled?: boolean;
  badge?: number;
  /** La hoja no se cierra al tocar: la acción puede terminar diciendo algo ahí mismo. */
  keepSheet?: boolean;
  onClick?: () => void;
}

function Action({ icon, label, title, onClick, disabled, badge }: { icon: IconName; label: string; title: string; onClick?: () => void; disabled?: boolean; badge?: number }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      disabled={disabled}
      draggable={false}
      onClick={(e) => { e.stopPropagation(); onClick?.(); }}
      className={BTN}
    >
      <Icon name={icon} size={17} />
      {badge && badge > 0 ? <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 grid min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-bold leading-4 text-accent-ink">{badge}</span> : null}
    </button>
  );
}

/**
 * Fila de acciones rápidas de un contacto (v11, S2): la MISMA en las tarjetas del Kanban y en la tabla de Contactos.
 *  · Teléfono — por ahora inactivo («Llamadas aún no disponibles»: no hay telefonía). Cuando la haya, pasa a un enlace `tel:` (decisión del responsable).
 *  · Mensaje — abre la conversación del contacto en el Inbox (la que decide el servidor: la abierta más reciente que la persona pueda ver; si no hay, deshabilitado con «Sin conversaciones»).
 *  · Etiquetas (con el conteo), Nota, Tarea y Calendario — abren la ficha del contacto en esa sección.
 *  · Iniciar conversación y Registrar venta (ADR-85) — solo donde se pasan `start` y `sell` (la tabla de Contactos); sin permiso se ven desactivadas con su motivo.
 * Con `compact` (la tabla en el teléfono) todo va en un solo botón «Más» que abre una hoja inferior: nueve botones de 44 px no caben a 360 px.
 */
export function ContactQuickActions({ contact, onOpenTab, start, sell, compact = false }: { contact: { id: string; name: string; tags: ReadonlyArray<unknown> }; onOpenTab: (tab: ContactTab) => void; start?: SellAccess & { onStart: () => void }; sell?: SellAccess & { onSell: () => void }; compact?: boolean }) {
  const navigate = useNavigate();
  const [chat, setChat] = useState<'idle' | 'loading' | 'none' | 'error'>('idle');
  const [sheet, setSheet] = useState(false);
  const openChat = async (): Promise<void> => {
    setChat('loading');
    try {
      const r = await api<{ conversation_id: string }>(`/contacts/${contact.id}/conversation`);
      setChat('idle');
      setSheet(false);
      navigate(`/inbox/${r.conversation_id}`);
    } catch (e) {
      setChat(e instanceof ApiError && (e.status === 404 || e.status === 403) ? 'none' : 'error');
    }
  };
  const name = contact.name;
  const open = (tab: ContactTab) => () => onOpenTab(tab);
  const actions: Item[] = [
    { icon: 'call', text: 'Llamar', label: `Llamar a ${name}`, title: 'Llamadas aún no disponibles', why: 'Llamadas aún no disponibles', disabled: true },
    {
      icon: 'chat',
      text: 'Abrir la conversación',
      label: chat === 'none' ? `Sin conversaciones con ${name}` : `Abrir la conversación con ${name}`,
      title: chat === 'none' ? 'Sin conversaciones' : chat === 'error' ? 'No pudimos abrir la conversación: inténtalo de nuevo' : 'Abrir la conversación en el Inbox',
      why: chat === 'none' ? 'Sin conversaciones' : chat === 'error' ? 'No pudimos abrir la conversación: inténtalo de nuevo' : undefined,
      disabled: chat === 'loading' || chat === 'none',
      keepSheet: true,
      onClick: () => { void openChat(); },
    },
    ...(start ? [{ icon: 'send' as const, text: 'Iniciar conversación', label: `Iniciar conversación con ${name}`, title: start.reason ?? 'Iniciar conversación', why: start.reason ?? undefined, disabled: !start.allowed, onClick: start.onStart }] : []),
    ...(sell ? [{ icon: 'dollar' as const, text: 'Registrar venta', label: `Registrar venta a ${name}`, title: sell.reason ?? 'Registrar venta', why: sell.reason ?? undefined, disabled: !sell.allowed, onClick: sell.onSell }] : []),
    { icon: 'tag', text: 'Etiquetas', label: `Etiquetas de ${name}`, title: 'Etiquetas', badge: contact.tags.length, onClick: open('data') },
    { icon: 'note', text: 'Notas', label: `Notas de ${name}`, title: 'Notas', onClick: open('notes') },
    { icon: 'task', text: 'Tareas', label: `Tareas de ${name}`, title: 'Tareas', onClick: open('tasks') },
    { icon: 'calendar', text: 'Citas', label: `Citas de ${name}`, title: 'Citas', onClick: open('agenda') },
  ];

  if (compact) {
    return (
      <>
        <button type="button" aria-label={`Acciones de ${name}`} aria-haspopup="dialog" aria-expanded={sheet} title="Acciones" onClick={() => setSheet(true)} className={BTN}>
          <Icon name="more" size={19} />
        </button>
        {sheet
          ? createPortal(
              // En `body`: dentro de la celda fija de la tabla las filas siguientes se pintarían encima
              <Drawer label={`Acciones de ${name}`} placement="bottom" onClose={() => setSheet(false)}>
                <div role="group" aria-label={`Acciones rápidas de ${name}`} className="grid gap-1 p-3">
                  <p className="truncate px-2 pb-1 text-[13px] font-bold">{name}</p>
                  {actions.map((a) => (
                    <button
                      key={a.icon}
                      type="button"
                      aria-label={a.label}
                      disabled={a.disabled}
                      onClick={() => { if (!a.keepSheet) setSheet(false); a.onClick?.(); }}
                      className="flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-[14px] hover:bg-surface2 disabled:cursor-not-allowed disabled:text-muted"
                    >
                      <Icon name={a.icon} size={18} />
                      <span className="grid">
                        <span className="font-semibold">{a.text}{a.badge ? ` (${a.badge})` : ''}</span>
                        {a.why ? <span className="text-[12px] text-muted">{a.why}</span> : null}
                      </span>
                    </button>
                  ))}
                  <button type="button" onClick={() => setSheet(false)} className="mt-1 min-h-11 rounded-xl border border-line px-3 text-[14px] font-semibold">Cerrar</button>
                </div>
              </Drawer>,
              document.body,
            )
          : null}
      </>
    );
  }
  return (
    <div role="group" aria-label={`Acciones rápidas de ${name}`} className="flex items-center gap-0.5">
      {actions.map((a) => <Action key={a.icon} icon={a.icon} label={a.label} title={a.title} {...(a.disabled ? { disabled: true } : {})} {...(a.badge ? { badge: a.badge } : {})} {...(a.onClick ? { onClick: a.onClick } : {})} />)}
    </div>
  );
}
