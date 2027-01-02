import type { ReactNode } from 'react';
import { Pill, type PillKind } from '../../ui/Pill';
import { ConnectionLogo, type ConnectionLogoKey } from './ConnectionLogo';

/** Estado de una tarjeta de Conexiones: lo mismo para canales e integraciones. Sale de lo que devuelve la API de cada conexión. */
export type ConnectionStatus = 'connected' | 'reconnect' | 'attention' | 'disconnected' | 'disabled' | 'soon';

export const CONNECTION_STATUS: Record<ConnectionStatus, { kind: PillKind; label: string }> = {
  connected: { kind: 'ok', label: 'Conectado' },
  reconnect: { kind: 'warn', label: 'Requiere reconectar' },
  attention: { kind: 'crit', label: 'Requiere atención' },
  disconnected: { kind: 'muted', label: 'Sin configurar' },
  disabled: { kind: 'muted', label: 'Desactivada' },
  soon: { kind: 'muted', label: 'Próximamente' },
};

/** Estilo de las acciones de una tarjeta: en el teléfono se tocan con el dedo (44 px). */
export const CARD_BUTTON = '!px-3 !py-1.5 !text-[12.5px] max-md:!min-h-[44px]';
export const CARD_LINK = 'inline-flex items-center justify-center rounded-[11px] border border-line bg-surface px-3 py-1.5 text-[12.5px] font-semibold hover:bg-surface2 max-md:min-h-[44px]';
export const CARD_LINK_PRIMARY = 'inline-flex items-center justify-center rounded-[11px] bg-accent px-3 py-1.5 text-[12.5px] font-semibold text-accent-ink max-md:min-h-[44px]';

interface Props {
  name: string;
  description: string;
  status: ConnectionStatus;
  logo: ConnectionLogoKey;
  /** Etiqueta junto al nombre (p. ej. «No oficial»). */
  badge?: string;
  /** De dónde es la conexión: va al pie, a la derecha. */
  category?: string;
  /** Dos o tres líneas con datos reales de la conexión. */
  details?: ReactNode[];
  /** Avisos o listas que no caben en las líneas de detalle. */
  note?: ReactNode;
  /** Acciones del pie; la principal primero. */
  children?: ReactNode;
  /** Nombre accesible de la tarjeta cuando no es `name`. */
  label?: string;
}

/**
 * Tarjeta de un canal o una integración (M5.9): monograma, estado, nombre, qué hace, datos de la conexión y, al pie, sus acciones. Las que aún no existen salen como «Próximamente» sin
 * acciones: se ven para que se sepa qué viene, pero no se pueden conectar.
 */
export function ConnectionCard({ name, description, status, logo, badge, category, details, note, children, label }: Props) {
  const st = CONNECTION_STATUS[status];
  const lines = (details ?? []).filter((d) => d !== null && d !== undefined && d !== false);
  return (
    <li aria-label={label ?? name} className={`flex min-w-0 flex-col gap-3 rounded-2xl border p-4 ${status === 'soon' ? 'border-dashed border-line-strong bg-surface2' : 'border-line bg-surface'}`}>
      <div className="flex items-center justify-between gap-2">
        <ConnectionLogo logo={logo} />
        <Pill kind={st.kind}>{st.label}</Pill>
      </div>
      <div className="grid min-w-0 gap-0.5">
        <span className="flex flex-wrap items-center gap-2 text-[15px] font-bold break-words">
          {name}
          {badge ? <span className="rounded-full border border-warn bg-warn-soft px-2 py-0.5 text-[11px] font-semibold text-warn">{badge}</span> : null}
        </span>
        <span className="text-[12.5px] break-words text-muted">{description}</span>
      </div>
      {lines.length > 0 ? (
        <div className="grid gap-1 text-[12.5px] break-words">
          {lines.map((d, i) => <div key={i}>{d}</div>)}
        </div>
      ) : null}
      {note ? <div className="min-w-0 text-[12.5px] break-words">{note}</div> : null}
      {children || category ? (
        <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
          <div className="flex min-w-0 flex-wrap gap-2">{children}</div>
          {category ? <span className="ml-auto text-[12px] text-muted">{category}</span> : null}
        </div>
      ) : null}
    </li>
  );
}
