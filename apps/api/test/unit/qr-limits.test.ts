// Ritmo de envío por WhatsApp QR (ADR-54, enmienda del 2026-12-20): sin tope diario ni calentamiento; solo la pausa mínima. Función PURA: sin base de datos.
import { describe, expect, it } from 'vitest';
import { MIN_GAP_MS, sendGate } from '../../src/modules/qr/qr-limits';

const NOW = new Date('2026-11-20T12:00:00.000Z');

describe('sendGate', () => {
  it('sin envíos anteriores, o pasada la pausa mínima, se puede enviar', () => {
    expect(sendGate({ lastSentAt: null, now: NOW })).toEqual({ ok: true });
    expect(sendGate({ lastSentAt: new Date(NOW.getTime() - MIN_GAP_MS), now: NOW })).toEqual({ ok: true });
  });

  it('dentro de la pausa mínima espera justo hasta que se cumple', () => {
    const last = new Date(NOW.getTime() - 1_000);
    expect(sendGate({ lastSentAt: last, now: NOW })).toEqual({ ok: false, retryAt: new Date(last.getTime() + MIN_GAP_MS) });
  });
});
