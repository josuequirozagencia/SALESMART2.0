import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { Button } from '../../ui/controls';
import { Icon } from '../../ui/Icon';

const ICON_BTN = 'grid size-8 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-surface2 hover:text-fg focus-visible:text-fg disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent max-md:size-11';

type State = 'idle' | 'loading' | 'none' | 'error';
const gone = (e: unknown): boolean => e instanceof ApiError && (e.status === 404 || e.status === 403);

/**
 * Acceso directo a la conversación de una venta, como «Abrir la conversación» de Contactos. Primero la conversación en la que se registró la venta; si la venta se
 * registró desde el contacto, o esa conversación ya no es visible para la persona, la que decide el servidor para el contacto (la abierta más reciente que pueda ver).
 * Sin ninguna, queda deshabilitado con «Sin conversaciones». La visibilidad la decide siempre el servidor (404 uniforme).
 */
export function useOpenSaleConversation(sale: { contact: { id: string }; conversation_id: string | null }) {
  const navigate = useNavigate();
  const [state, setState] = useState<State>('idle');
  const open = async (): Promise<void> => {
    setState('loading');
    try {
      if (sale.conversation_id) {
        try {
          await api(`/conversations/${sale.conversation_id}`);
          setState('idle');
          navigate(`/inbox/${sale.conversation_id}`);
          return;
        } catch (e) {
          if (!gone(e)) throw e;
        }
      }
      const r = await api<{ conversation_id: string }>(`/contacts/${sale.contact.id}/conversation`);
      setState('idle');
      navigate(`/inbox/${r.conversation_id}`);
    } catch (e) {
      setState(gone(e) ? 'none' : 'error');
    }
  };
  const title = state === 'none' ? 'Sin conversaciones' : state === 'error' ? 'No pudimos abrir la conversación: inténtalo de nuevo' : 'Ver la conversación en el Inbox';
  return { state, open, title };
}

/** Icono para la fila de la lista de ventas. */
export function SaleConversationIcon({ sale }: { sale: { contact: { id: string; name: string }; conversation_id: string | null } }) {
  const { state, open, title } = useOpenSaleConversation(sale);
  const name = sale.contact.name;
  return (
    <button
      type="button"
      aria-label={state === 'none' ? `Sin conversaciones con ${name}` : `Ver la conversación con ${name}`}
      title={title}
      disabled={state === 'loading' || state === 'none'}
      onClick={() => { void open(); }}
      className={ICON_BTN}
    >
      <Icon name="chat" size={17} />
    </button>
  );
}

/** Botón para el detalle de la venta. */
export function SaleConversationButton({ sale, className }: { sale: { contact: { id: string; name: string }; conversation_id: string | null }; className?: string }) {
  const { state, open, title } = useOpenSaleConversation(sale);
  return (
    <Button className={className} title={title} loading={state === 'loading'} disabled={state === 'none'} onClick={() => { void open(); }}>
      {state === 'none' ? 'Sin conversaciones' : 'Ver conversación'}
    </Button>
  );
}
