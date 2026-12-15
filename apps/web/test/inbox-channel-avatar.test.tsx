import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ChannelAvatar } from '../src/features/inbox/ChannelAvatar';
import { TagRow } from '../src/features/inbox/TagRow';
import type { Conversation } from '../src/lib/types';

/** Un canal sencillo para la prueba. */
const ch = (over: Partial<Conversation['channel']> = {}): Conversation['channel'] => ({ id: 'ch1', name: 'Línea', state: 'active', ...over });

describe('ChannelAvatar (ADR-88)', () => {
  it('WhatsApp oficial muestra su ícono y el título «WhatsApp»', () => {
    render(<ChannelAvatar name="Ana Torres" channel={ch()} />);
    expect(screen.getByTitle('WhatsApp')).toBeInTheDocument();
    expect(screen.getByTitle('WhatsApp').parentElement!.querySelector('svg')).not.toBeNull();
  });

  it('WhatsApp por QR usa su ícono y dice «WhatsApp por QR»', () => {
    render(<ChannelAvatar name="Ana" channel={ch({ kind: 'qr' })} />);
    expect(screen.getByTitle('WhatsApp por QR')).toBeInTheDocument();
    expect(screen.getByTitle('WhatsApp por QR').parentElement!.querySelector('svg')).not.toBeNull();
  });

  it('GoHighLevel usa la letra «G»', () => {
    render(<ChannelAvatar name="Ana" channel={ch({ kind: 'ghl' })} />);
    expect(screen.getByTitle('GoHighLevel')).toBeInTheDocument();
    expect(screen.getByText('G')).toBeInTheDocument();
  });

  it('una cuenta social de Facebook se dibuja como Messenger', () => {
    render(<ChannelAvatar name="Ana" channel={ch({ kind: 'social', network: 'facebook' })} />);
    expect(screen.getByTitle('Messenger')).toBeInTheDocument();
    expect(screen.getByTitle('Messenger').parentElement!.querySelector('svg')).not.toBeNull();
  });

  it('una cuenta social de Instagram usa su ícono', () => {
    render(<ChannelAvatar name="Ana" channel={ch({ kind: 'social', network: 'instagram' })} />);
    expect(screen.getByTitle('Instagram')).toBeInTheDocument();
    expect(screen.getByTitle('Instagram').parentElement!.querySelector('svg')).not.toBeNull();
  });

  it('una cuenta social de WhatsApp vía Zernio sigue siendo «WhatsApp»', () => {
    render(<ChannelAvatar name="Ana" channel={ch({ kind: 'social', network: 'whatsapp' })} />);
    expect(screen.getByTitle('WhatsApp (vía Zernio)')).toBeInTheDocument();
    expect(screen.getByTitle('WhatsApp (vía Zernio)').parentElement!.querySelector('svg')).not.toBeNull();
  });
});

describe('TagRow (ADR-88)', () => {
  const t = (id: string, name: string, color = '#6a44f2') => ({ id, name, color, system_key: null, is_system: false });

  it('sin etiquetas no dibuja nada', () => {
    const { container } = render(<TagRow tags={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('con menos etiquetas que el máximo las muestra todas, sin «+N»', () => {
    render(<TagRow tags={[t('a', 'Lead'), t('b', 'VIP')]} />);
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('VIP')).toBeInTheDocument();
    expect(screen.queryByText(/^\+/)).toBeNull();
  });

  it('cuando sobran, resume el resto en «+N» con la lista completa en el nombre accesible', () => {
    render(<TagRow tags={[t('a', 'Lead'), t('b', 'VIP'), t('c', 'Moroso'), t('d', 'Caliente')]} max={2} />);
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('VIP')).toBeInTheDocument();
    expect(screen.queryByText('Moroso')).toBeNull();
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /2 etiquetas más: Moroso, Caliente/ })).toBeInTheDocument();
  });
});
