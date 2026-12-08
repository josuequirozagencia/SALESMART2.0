import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from '../../ui/Icon';
import { QUICK_REACTIONS } from './emoji';
import { EmojiPicker } from './EmojiPicker';
import { placeMenu, type Box, type MenuOptions } from './menuRules';

/** De dónde salió el menú: la burbuja (siempre) y, según cómo se abrió, el punto del clic derecho o la flechita. */
export interface MenuAnchor {
  bubble: HTMLElement;
  point?: { x: number; y: number };
  trigger?: HTMLElement;
}

const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), input:not([disabled])';

/** La parte de la ventana que se ve (con el teclado del teléfono abierto, menos que la ventana). */
function visibleArea(): Box {
  const v = window.visualViewport;
  return v ? { left: v.offsetLeft, top: v.offsetTop, width: v.width, height: v.height } : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

/** El fondo atenuado de la vista táctil, con un hueco redondeado sobre la burbuja elegida (así queda resaltada sin copiarla). */
function holeAround(r: DOMRect): string {
  const x = r.left;
  const y = r.top;
  const w = r.width;
  const h = r.height;
  const k = Math.min(10, w / 2, h / 2);
  return `path(evenodd, "M0 0H${window.innerWidth}V${window.innerHeight}H0Z M${x + k} ${y}H${x + w - k}A${k} ${k} 0 0 1 ${x + w} ${y + k}V${y + h - k}A${k} ${k} 0 0 1 ${x + w - k} ${y + h}H${x + k}A${k} ${k} 0 0 1 ${x} ${y + h - k}V${y + k}A${k} ${k} 0 0 1 ${x + k} ${y}Z")`;
}

/**
 * Menú de un mensaje: la barra de reacciones rápidas y las opciones, en un panel translúcido sobre toda la pantalla. Se cierra tocando fuera, con Esc (o con «atrás» en el
 * teléfono, que maneja quien lo abre). Teclado: flechas, Inicio, Fin y la primera letra se mueven entre las opciones; Tab no sale del menú.
 */
export function MessageMenu({ anchor, options, touch, alignEnd, myReaction, onClose, onReply, onCopy, onInfo, onReact, onForward, onEdit, onDelete }: {
  anchor: MenuAnchor;
  options: MenuOptions;
  touch: boolean;
  alignEnd: boolean;
  myReaction: string | null;
  onClose: () => void;
  onReply: () => void;
  onCopy: (text: string) => void;
  onInfo: () => void;
  onReact: (emoji: string | null) => void;
  onForward: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [picker, setPicker] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [hole, setHole] = useState('');

  const place = useCallback((): void => {
    const el = box.current;
    if (!el) return;
    const rectOf = (n: HTMLElement): Box => {
      const r = n.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    };
    const at = anchor.point ? { point: anchor.point } : { rect: rectOf(anchor.trigger ?? anchor.bubble), alignEnd };
    const next = placeMenu(visibleArea(), { width: el.offsetWidth, height: el.offsetHeight }, at);
    setPos((p) => (p && p.left === next.left && p.top === next.top ? p : next));
    if (touch) setHole(holeAround(anchor.bubble.getBoundingClientRect()));
  }, [anchor, alignEnd, touch]);

  // En cada pintado (el hilo puede moverse por debajo) y cuando cambia la zona visible (el teclado que se cierra)
  useLayoutEffect(() => { place(); });
  useEffect(() => {
    const v = window.visualViewport;
    window.addEventListener('resize', place);
    v?.addEventListener('resize', place);
    return () => {
      window.removeEventListener('resize', place);
      v?.removeEventListener('resize', place);
    };
  }, [place]);
  useEffect(() => {
    if (picker) return;
    box.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [picker]);

  const react = (emoji: string): void => onReact(myReaction === emoji ? null : emoji);

  const items: Array<{ id: string; label: string; icon: IconName; run: () => void; /** En rojo y separada del resto. */ danger?: boolean }> = [];
  if (options.info) items.push({ id: 'info', label: 'Info. del mensaje', icon: 'info', run: onInfo });
  if (options.reply) items.push({ id: 'reply', label: 'Responder', icon: 'reply', run: onReply });
  if (options.copy !== null) items.push({ id: 'copy', label: 'Copiar', icon: 'copy', run: () => onCopy(options.copy!) });
  if (options.react) items.push({ id: 'react', label: 'Reaccionar', icon: 'smile', run: () => setPicker(true) });
  if (options.forward) items.push({ id: 'forward', label: 'Reenviar', icon: 'forward', run: onForward });
  if (options.edit) items.push({ id: 'edit', label: 'Editar', icon: 'pencil', run: onEdit });
  if (options.remove) items.push({ id: 'delete', label: 'Eliminar', icon: 'trash', run: onDelete, danger: true });

  const onKeys = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (picker) return;
    const root = box.current;
    if (!root) return;
    const focused = document.activeElement as HTMLElement | null;
    const rows = [...root.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    if (e.key === 'Tab') {
      // Tab alterna entre la barra de reacciones y las opciones, sin salir del menú
      const stops = [...root.querySelectorAll<HTMLElement>(FOCUSABLE), ...rows.slice(0, 1)];
      if (stops.length === 0) return;
      e.preventDefault();
      const now = focused && rows.includes(focused) ? stops.length - 1 : stops.indexOf(focused as HTMLElement);
      stops[(now + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
      return;
    }
    const reactions = [...root.querySelectorAll<HTMLElement>('[data-reaction]')];
    const inBar = focused ? reactions.indexOf(focused) : -1;
    if (inBar >= 0 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      reactions[(inBar + (e.key === 'ArrowRight' ? 1 : -1) + reactions.length) % reactions.length]?.focus();
      return;
    }
    const at = focused ? rows.indexOf(focused) : -1;
    const go = (i: number): void => { e.preventDefault(); rows[(i + rows.length) % rows.length]?.focus(); };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at < 0 ? rows.length - 1 : at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(rows.length - 1);
    else if (e.key.length === 1 && /\p{L}/u.test(e.key)) {
      const letter = e.key.toLocaleLowerCase('es');
      const order = [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
      const hit = order.find((r) => (r.textContent ?? '').trim().toLocaleLowerCase('es').startsWith(letter));
      if (hit) { e.preventDefault(); hit.focus(); }
    }
  };

  const row = touch ? 'min-h-11' : 'min-h-9';
  const cell = touch ? 'size-11' : 'size-9';
  return createPortal(
    <>
      <div data-testid="menu-backdrop" aria-hidden="true" className="fixed inset-0 z-[60]" onPointerDown={onClose} onContextMenu={(e) => e.preventDefault()} />
      {touch ? <div aria-hidden="true" className="msg-menu-dim pointer-events-none fixed inset-0 z-[60]" style={{ clipPath: hole }} /> : null}
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label="Opciones del mensaje"
        onKeyDown={onKeys}
        onContextMenu={(e) => e.preventDefault()}
        className={`fixed z-[61] flex max-w-[calc(100vw-16px)] select-none flex-col gap-2 ${alignEnd ? 'items-end' : 'items-start'}`}
        style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, opacity: pos ? 1 : 0 }}
      >
        {picker ? (
          <EmojiPicker label="Elegir una reacción" className="static" onPick={(e) => onReact(e)} onClose={onClose} />
        ) : (
          <>
            {options.react ? (
              <div role="group" aria-label="Reacciones rápidas" className={`glass msg-menu-in flex max-w-full flex-wrap gap-0.5 p-1 ${touch ? 'rounded-[22px]' : 'rounded-full'}`}>
                {QUICK_REACTIONS.map((e) => (
                  <button key={e} data-reaction="" type="button" aria-label={`Reaccionar con ${e}`} aria-pressed={myReaction === e} onClick={() => react(e)} className={`grid ${cell} place-items-center rounded-full text-[19px] hover:bg-surface2 ${myReaction === e ? 'bg-accent-soft' : ''}`}>{e}</button>
                ))}
                <button data-reaction="" type="button" aria-label="Más reacciones" onClick={() => setPicker(true)} className={`grid ${cell} place-items-center rounded-full hover:bg-surface2`}><Icon name="plus" size={18} /></button>
              </div>
            ) : null}
            {items.length > 0 ? (
              <div role="menu" aria-label="Opciones del mensaje" className={`glass msg-menu-in grid min-w-[210px] p-1.5 ${touch ? 'rounded-[22px]' : 'rounded-xl'}`}>
                {items.map((it) => (
                  <Fragment key={it.id}>
                    {it.danger ? <div role="separator" className="mx-2 my-1 h-px bg-line" /> : null}
                    <button type="button" role="menuitem" tabIndex={-1} onClick={it.run} className={`flex ${row} items-center gap-3 px-3 text-left text-[14px] font-medium hover:bg-surface2 focus:bg-surface2 focus:outline-none focus-visible:outline-2 ${it.danger ? 'text-crit' : ''} ${touch ? 'rounded-2xl' : 'rounded-lg'}`}>
                      <Icon name={it.icon} size={18} />
                      {it.label}
                    </button>
                  </Fragment>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>
    </>,
    document.body,
  );
}
