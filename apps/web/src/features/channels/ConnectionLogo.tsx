/**
 * Monogramas de las conexiones (no son los logos oficiales: no hay recursos de marca con licencia en el repositorio). Cuando los haya, este es el único sitio que hay que cambiar.
 * Son decorativos (el nombre de la tarjeta lo dice); los colores viven en `index.css` y su texto cumple el contraste AA.
 */
export type ConnectionLogoKey = 'whatsapp' | 'qr' | 'messenger' | 'instagram' | 'zernio' | 'ghl' | 'meta' | 'google' | 'phone';

const LOGOS: Record<ConnectionLogoKey, { text: string; className: string }> = {
  whatsapp: { text: 'WA', className: 'bg-[var(--mono-whatsapp)] text-white' },
  qr: { text: 'QR', className: 'bg-[var(--mono-qr)] text-white' },
  messenger: { text: 'M', className: 'bg-[var(--mono-messenger)] text-white' },
  instagram: { text: 'IG', className: 'bg-[var(--mono-instagram)] text-white' },
  zernio: { text: 'WA', className: 'bg-[var(--mono-whatsapp)] text-white' },
  ghl: { text: 'GHL', className: 'bg-[var(--mono-ghl)] text-white' },
  meta: { text: 'f', className: 'bg-[var(--mono-meta)] text-white' },
  google: { text: '31', className: 'border border-line bg-white text-[var(--mono-meta)]' },
  phone: { text: 'Tel', className: 'bg-surface text-muted border border-line' },
};

export function ConnectionLogo({ logo }: { logo: ConnectionLogoKey }) {
  const l = LOGOS[logo];
  return (
    <span aria-hidden="true" data-logo={logo} className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl text-[13px] font-bold ${l.className}`}>
      {l.text}
    </span>
  );
}
