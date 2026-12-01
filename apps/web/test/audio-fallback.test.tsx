// Audio que el navegador no reproduce (OGG en un iPhone antiguo) y mensajes corregidos o explicados (ADR-54, enmienda).
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioPlayer } from '../src/features/inbox/AudioPlayer';
import { bubbleLabel, editedLabel } from '../src/features/inbox/inboxFormat';
import { MessageBubble } from '../src/features/inbox/MessageBubble';
import type { ChatMessage } from '../src/lib/types';

const audioEl = (): HTMLAudioElement => document.querySelector('audio')!;
const ORIGINAL = 'https://storage.test/nota?sig=1';

describe('copia compatible del audio', () => {
  it('si no se puede reproducir, pide la copia, avisa que la prepara y la usa', async () => {
    let give!: (url: string) => void;
    const fallback = vi.fn(() => new Promise<string>((r) => { give = r; }));
    render(<AudioPlayer id="n1" url={ORIGINAL} fallback={fallback} />);
    expect(fallback).not.toHaveBeenCalled();
    fireEvent.error(audioEl());
    fireEvent.error(audioEl());
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Preparando el audio…')).toBeInTheDocument();
    await act(async () => { give('https://storage.test/nota.m4a?sig=9'); });
    expect(audioEl().getAttribute('src')).toBe('https://storage.test/nota.m4a?sig=9');
    expect(screen.queryByText(/No se pudo reproducir/)).not.toBeInTheDocument();
  });

  it('si la copia tampoco sirve o no se puede preparar, ofrece descargar el original y no pide en bucle', async () => {
    const fallback = vi.fn(() => Promise.resolve('https://storage.test/nota.m4a'));
    render(<AudioPlayer id="n2" url={ORIGINAL} filename="nota.ogg" fallback={fallback} />);
    await act(async () => { fireEvent.error(audioEl()); });
    await act(async () => { fireEvent.error(audioEl()); });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/No se pudo reproducir este audio/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Descargar' })).toHaveAttribute('href', ORIGINAL);
  });

  it('un fallo del servidor al convertir deja el mensaje de siempre', async () => {
    render(<AudioPlayer id="n3" url={ORIGINAL} fallback={() => Promise.reject(new Error('503'))} />);
    await act(async () => { fireEvent.error(audioEl()); });
    expect(screen.getByText(/No se pudo reproducir este audio/)).toBeInTheDocument();
  });

  it('una copia que venció (más de un minuto) se vuelve a pedir', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let n = 0;
      const fallback = vi.fn(() => Promise.resolve(`https://storage.test/nota.m4a?v=${(n += 1)}`));
      render(<AudioPlayer id="n4" url={ORIGINAL} fallback={fallback} />);
      await act(async () => { fireEvent.error(audioEl()); });
      vi.setSystemTime(Date.now() + 6 * 60_000);
      await act(async () => { fireEvent.error(audioEl()); });
      expect(audioEl().getAttribute('src')).toBe('https://storage.test/nota.m4a?v=2');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('al tocar reproducir', () => {
    beforeEach(() => { vi.spyOn(HTMLMediaElement.prototype, 'play'); });
    afterEach(() => vi.restoreAllMocks());
    const failing = (name: string) => vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(() => Promise.reject(Object.assign(new Error(name), { name })));

    it('un formato no admitido pide la copia; una reproducción interrumpida no cuenta como fallo', async () => {
      const fallback = vi.fn(() => Promise.resolve('https://storage.test/nota.m4a'));
      render(<AudioPlayer id="n5" url={ORIGINAL} fallback={fallback} />);
      failing('AbortError');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reproducir el audio' })); });
      expect(fallback).not.toHaveBeenCalled();
      expect(screen.queryByText(/No se pudo reproducir/)).not.toBeInTheDocument();
      failing('NotSupportedError');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reproducir el audio' })); });
      expect(fallback).toHaveBeenCalledTimes(1);
    });
  });
});

const msg = (over: Partial<ChatMessage>): ChatMessage => ({ id: 'm1', direction: 'in', sender_type: 'contact', author: null, kind: 'text', text: 'Soy de Guayaquil', media: null, attachment: null, extra: null, reaction: null, status: 'received', error: null, sent_at: '2026-11-30T23:44:00.000Z', delivered_at: null, read_at: null, is_note: false, template: null, ...over });
const bubble = (m: ChatMessage) => render(<ul><MessageBubble m={m} canRetry={false} retrying={false} onRetry={() => undefined} /></ul>);

describe('mensajes corregidos y avisos explicados', () => {
  it('un mensaje corregido lo dice junto a la hora; si el texto nuevo no se puede ver, manda a WhatsApp', () => {
    expect(editedLabel({ edited: null })).toBeNull();
    bubble(msg({ edited: { at: '2026-11-30T23:45:00.000Z', hidden: false } }));
    expect(screen.getByText('Editado ·')).toBeInTheDocument();
  });

  it('corregido y cifrado', () => {
    bubble(msg({ edited: { at: '2026-11-30T23:45:00.000Z', hidden: true } }));
    expect(screen.getByText('Editado, ver en WhatsApp ·')).toBeInTheDocument();
    expect(screen.getByText('Soy de Guayaquil')).toBeInTheDocument();
  });

  it('un pedido y un mensaje que solo se ve en el teléfono tienen su rótulo; lo desconocido sigue «no compatible»', () => {
    expect(bubbleLabel({ kind: 'unsupported', extra: { notice: 'order' } })).toBe('Pedido del catálogo');
    expect(bubbleLabel({ kind: 'unsupported', extra: { notice: 'view_on_phone' } })).toBe('Solo en el teléfono');
    expect(bubbleLabel({ kind: 'unsupported', extra: { notice: 'otro' } })).toBe('Mensaje no compatible');
    expect(bubbleLabel({ kind: 'unsupported', extra: null })).toBe('Mensaje no compatible');
    bubble(msg({ kind: 'unsupported', text: 'Pedido del catálogo de WhatsApp.', extra: { notice: 'order' } }));
    expect(screen.getByText('Pedido del catálogo')).toBeInTheDocument();
    expect(screen.queryByText('Mensaje no compatible')).not.toBeInTheDocument();
  });
});
