import { describe, expect, it } from 'vitest';
import { parsePresenceWebhook } from '../../src/modules/qr/qr-presence';

describe('parsePresenceWebhook', () => {
  it('reconoce que un contacto empieza a escribir por Evolution (composing)', () => {
    const body = { event: 'presence.update', instance: 'ss-demo', data: { id: '593999999999@s.whatsapp.net', presences: { '593999999999@s.whatsapp.net': { lastKnownPresence: 'composing' } } } };
    expect(parsePresenceWebhook('evolution', body)).toEqual({ chatRaw: '593999999999@s.whatsapp.net', composing: true });
  });

  it('reconoce que dejó de escribir por Evolution (paused)', () => {
    const body = { event: 'presence.update', data: { id: '593999999999@s.whatsapp.net', presences: { '593999999999@s.whatsapp.net': { lastKnownPresence: 'paused' } } } };
    expect(parsePresenceWebhook('evolution', body)).toEqual({ chatRaw: '593999999999@s.whatsapp.net', composing: false });
  });

  it('también cuenta recording (nota de voz) como escribiendo', () => {
    const body = { event: 'presence.update', data: { id: '593999999999@s.whatsapp.net', presences: { a: { lastKnownPresence: 'recording' } } } };
    expect(parsePresenceWebhook('evolution', body)?.composing).toBe(true);
  });

  it('reconoce el formato de WAHA (payload.presences es un arreglo)', () => {
    const body = { event: 'presence.update', session: 'ss-demo', payload: { id: '593999999999@c.us', presences: [{ participant: '593999999999@c.us', lastKnownPresence: 'typing' }] } };
    expect(parsePresenceWebhook('waha', body)).toEqual({ chatRaw: '593999999999@c.us', composing: true });
  });

  it('ignora un grupo (varias presencias o chat @g.us)', () => {
    const grupo = { event: 'presence.update', data: { id: '12345-67890@g.us', presences: { a: { lastKnownPresence: 'composing' } } } };
    expect(parsePresenceWebhook('evolution', grupo)).toBeNull();
    const varias = { event: 'presence.update', data: { id: '593999999999@s.whatsapp.net', presences: { a: { lastKnownPresence: 'composing' }, b: { lastKnownPresence: 'paused' } } } };
    expect(parsePresenceWebhook('evolution', varias)).toBeNull();
  });

  it('ignora un estado que no reconoce, sin inventar nada', () => {
    const body = { event: 'presence.update', data: { id: '593999999999@s.whatsapp.net', presences: { a: { lastKnownPresence: 'desconocido' } } } };
    expect(parsePresenceWebhook('evolution', body)).toBeNull();
  });

  it('no es un aviso de presencia: devuelve null sin lanzar', () => {
    expect(parsePresenceWebhook('evolution', { event: 'messages.upsert', data: {} })).toBeNull();
    expect(parsePresenceWebhook('waha', { event: 'message' })).toBeNull();
    expect(parsePresenceWebhook('evolution', null)).toBeNull();
    expect(parsePresenceWebhook('evolution', 'texto')).toBeNull();
  });
});
