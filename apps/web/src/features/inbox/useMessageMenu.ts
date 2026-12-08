import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatMessage } from '../../lib/types';
import type { MenuAnchor } from './MessageMenu';

export interface OpenMenu {
  id: string;
  anchor: MenuAnchor;
  touch: boolean;
}

const NOTICE_MS = 2000;

/** La entrada de historial que se añade al abrir el menú con el dedo, para que «atrás» lo cierre sin salir del chat. Conserva el estado del enrutador. */
const inHistory = (): boolean => (window.history.state as { ssMenu?: boolean } | null)?.ssMenu === true;

/**
 * Estado del menú de mensajes de un hilo: cuál está abierto, las ventanas «Info», «Reenviar», «Editar» y «Eliminar» y el aviso breve («Mensaje copiado»). Al cerrar, el foco vuelve a donde estaba (o a la burbuja).
 */
export function useMessageMenu() {
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [infoId, setInfoId] = useState<string | null>(null);
  const [forwardId, setForwardId] = useState<string | null>(null);
  /** El cambio a un mensaje ya enviado que se está confirmando. */
  const [change, setChange] = useState<{ type: 'edit' | 'delete'; id: string } | null>(null);
  const [notice, setNotice] = useState('');
  const opened = useRef(false);
  const back = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const restoreFocus = useCallback((): void => {
    if (back.current?.isConnected) back.current.focus({ preventScroll: true });
  }, []);

  const open = useCallback((m: ChatMessage, anchor: MenuAnchor, touch: boolean): void => {
    // Android avisa dos veces (nuestro temporizador y su propio menú contextual): solo cuenta la primera
    if (opened.current) return;
    opened.current = true;
    back.current = anchor.trigger ?? anchor.bubble.closest<HTMLElement>('li');
    if (touch) window.history.pushState({ ...(window.history.state as object | null), ssMenu: true }, '');
    setMenu({ id: m.id, anchor, touch });
  }, []);

  const close = useCallback((focus = true): void => {
    opened.current = false;
    if (inHistory()) window.history.back();
    setMenu(null);
    if (focus) restoreFocus();
  }, [restoreFocus]);

  useEffect(() => {
    const onPop = (): void => {
      if (!opened.current || inHistory()) return;
      opened.current = false;
      setMenu(null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  const say = useCallback((text: string): void => {
    clearTimeout(timer.current);
    setNotice(text);
    timer.current = setTimeout(() => setNotice(''), NOTICE_MS);
  }, []);

  const showInfo = useCallback((): void => {
    setInfoId(menu?.id ?? null);
    close(false);
  }, [menu, close]);
  const closeInfo = useCallback((): void => {
    setInfoId(null);
    restoreFocus();
  }, [restoreFocus]);

  const showForward = useCallback((): void => {
    setForwardId(menu?.id ?? null);
    close(false);
  }, [menu, close]);
  const closeForward = useCallback((): void => {
    setForwardId(null);
    restoreFocus();
  }, [restoreFocus]);

  const showChange = useCallback((type: 'edit' | 'delete'): void => {
    setChange(menu ? { type, id: menu.id } : null);
    close(false);
  }, [menu, close]);
  const closeChange = useCallback((): void => {
    setChange(null);
    restoreFocus();
  }, [restoreFocus]);

  return { menu, infoId, forwardId, change, notice, open, close, say, showInfo, closeInfo, showForward, closeForward, showChange, closeChange };
}
