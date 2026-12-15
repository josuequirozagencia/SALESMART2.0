import { Avatar } from '../../ui/Avatar';
import { Icon } from '../../ui/Icon';
import type { Conversation } from '../../lib/types';
import { channelLook } from './inboxChannel';

/**
 * Avatar de la lista con el canal integrado (ADR-88): la foto va rodeada por un anillo del color del canal y un badge pequeño abajo-derecha con el ícono del canal (o su inicial).
 * Sustituye el chip textual «QR / GoHighLevel» que vivía dentro de la fila: el canal ya se ve en el avatar, así queda más espacio para las etiquetas.
 *
 * El anillo se hace con dos `box-shadow` superpuestos (color de superficie + color del canal) para que funcione sobre cualquier fondo. El badge es decorativo
 * (`aria-hidden`); su etiqueta accesible va en el `title` y la fila ya la añade al `aria-label`.
 */
export function ChannelAvatar({ name, src, channel, size = 48, className = '' }: { name: string; src?: string | null | undefined; channel: Conversation['channel']; size?: number; className?: string }) {
  const look = channelLook(channel);
  const badge = Math.max(16, Math.round(size * 0.38));
  const ring = 2;
  return (
    <span className={`relative shrink-0 ${className}`} style={{ width: size, height: size }}>
      <span className="block rounded-full" style={{ padding: ring, background: look.color }} title={look.label}>
        <span className="block rounded-full" style={{ padding: ring, background: 'var(--surface)' }}>
          <Avatar name={name} src={src} size={size - ring * 4} />
        </span>
      </span>
      <span
        aria-hidden="true"
        className="absolute bottom-0 right-0 grid place-items-center rounded-full font-bold text-white"
        style={{ width: badge, height: badge, background: look.color, border: '2px solid var(--surface)', fontSize: Math.round(badge * 0.55) }}
      >
        {look.icon ? <Icon name={look.icon} size={badge - 6} strokeWidth={2.2} /> : look.letter}
      </span>
    </span>
  );
}
