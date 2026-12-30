import { describe, expect, it } from 'vitest';
import { connectionFailureText, followUpNoteState, followUpNoteText } from '../../src/modules/conversations';

describe('el error de envío dice qué conexión falló', () => {
  it('distingue la oficial de la de QR y lleva su nombre', () => {
    expect(connectionFailureText('meta_cloud', 'Ventas', 'invalid_token')).toMatch(/conexión oficial de WhatsApp «Ventas», no por QR/);
    expect(connectionFailureText('waha', 'Tienda', 'qr_session_down')).toMatch(/QR «Tienda»/);
    expect(connectionFailureText('evolution', 'Tienda', 'channel_off')).toMatch(/QR «Tienda»/);
  });
  it('un fallo que no es de la conexión, o de otro canal, no cambia de texto', () => {
    expect(connectionFailureText('meta_cloud', 'Ventas', 'recipient_invalid')).toBeNull();
    expect(connectionFailureText('waha', 'Tienda', 'invalid_token')).toBeNull();
    expect(connectionFailureText('zernio', 'Página', 'channel_off')).toBeNull();
  });
  it('siempre cabe en la columna (300), aun con un nombre larguísimo', () => {
    for (const [p, codes] of [['meta_cloud', ['invalid_token', 'number_not_found', 'channel_off', 'credentials']], ['waha', ['channel_off', 'qr_session_down', 'not_found']]] as const) {
      for (const c of codes) expect(connectionFailureText(p, 'x'.repeat(200), c)!.length, c).toBeLessThanOrEqual(300);
    }
  });
});

describe('la nota de un seguimiento según sus mensajes', () => {
  it('estado', () => {
    expect(followUpNoteState(['queued'])).toBe('pending');
    expect(followUpNoteState(['sent', 'queued'])).toBe('pending');
    expect(followUpNoteState(['delivered', 'read'])).toBe('sent');
    expect(followUpNoteState(['failed', 'failed'])).toBe('failed');
    expect(followUpNoteState(['sent', 'failed'])).toBe('partial');
  });
  it('texto', () => {
    const n = { step: 2, agent: 'Sofía', detail: ' con 2 archivos' };
    expect(followUpNoteText(n, 'sent')).toBe('Seguimiento 2 enviado por el agente Sofía con 2 archivos');
    expect(followUpNoteText(n, 'partial')).toBe('Seguimiento 2 salió incompleto: una parte no se envió. Lo preparó el agente Sofía con 2 archivos. El motivo está en el mensaje');
  });
});
