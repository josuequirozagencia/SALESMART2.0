import { describe, expect, it } from 'vitest';
import { DAY_MS, HUMAN_AGENT_MS, networkOf, sendPolicy, supportsTemplates, windowClosedText, type SocialNetwork } from '../../src/modules/conversations';
import { windowOf } from '../../src/modules/inbox/inbox.access';
import { typedByPerson } from '../../src/modules/inbox/typed-by-person';

const NOW = new Date('2026-12-04T12:00:00Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const policy = (provider: string, network: SocialNetwork | null, age: number | null, typed: boolean) => sendPolicy({ provider, network, lastInboundAt: age === null ? null : ago(age), now: NOW, typedByPerson: typed });

describe('ADR-82 82.3 · cuándo se puede escribir texto libre', () => {
  it('dentro de las 24 h, siempre; GoHighLevel y WhatsApp por QR, sin ventana', () => {
    for (const [p, n] of [['meta_cloud', null], ['zernio', 'facebook'], ['zernio', 'whatsapp']] as const) expect(policy(p, n, DAY_MS - 1, false)).toBe('free');
    for (const p of ['ghl', 'evolution']) expect(policy(p, null, null, false)).toBe('free');
  });

  it('Messenger e Instagram: de 24 h a 7 días solo lo que escribe una persona en ese momento', () => {
    for (const n of ['facebook', 'instagram'] as const) {
      expect(policy('zernio', n, DAY_MS, true)).toBe('human_agent');
      expect(policy('zernio', n, DAY_MS, false)).toBe('closed');
      expect(policy('zernio', n, HUMAN_AGENT_MS - 1, true)).toBe('human_agent');
      expect(policy('zernio', n, HUMAN_AGENT_MS, true)).toBe('closed');
    }
  });

  it('WhatsApp (oficial o por Zernio) y una conversación sin mensajes del cliente: cerrado', () => {
    expect(policy('zernio', 'whatsapp', DAY_MS, true)).toBe('closed');
    expect(policy('meta_cloud', null, DAY_MS, true)).toBe('closed');
    expect(policy('zernio', 'facebook', null, true)).toBe('closed');
  });

  it('el agente de IA, las automatizaciones, las campañas y los programados no cuentan como «una persona ahora»', () => {
    for (const senderType of ['ai', 'automation', 'campaign', 'system']) expect(typedByPerson({ senderType, meta: {} })).toBe(false);
    expect(typedByPerson({ senderType: 'human', meta: { scheduled: true } })).toBe(false);
    expect(typedByPerson({ senderType: 'human', meta: {} })).toBe(true);
  });

  it('la pantalla recibe hasta cuándo puede escribir una persona, solo en Messenger e Instagram', () => {
    const inbound = ago(2 * DAY_MS);
    expect(windowOf(inbound, NOW, 'zernio', 'instagram')).toEqual({ open: false, expires_at: new Date(inbound.getTime() + DAY_MS).toISOString(), human_until: new Date(inbound.getTime() + HUMAN_AGENT_MS).toISOString() });
    expect(windowOf(inbound, NOW, 'zernio', 'whatsapp').human_until).toBeUndefined();
    expect(windowOf(inbound, NOW).human_until).toBeUndefined();
    expect(windowOf(ago(HUMAN_AGENT_MS), NOW, 'zernio', 'facebook').human_until).toBeUndefined();
  });

  it('la red solo existe en las cuentas de Zernio; las plantillas automáticas, solo en WhatsApp oficial; cada cierre se explica', () => {
    expect(networkOf('zernio', { platform: 'instagram' })).toBe('instagram');
    expect(networkOf('zernio', { platform: 'tiktok' })).toBeNull();
    expect(networkOf('meta_cloud', { platform: 'instagram' })).toBeNull();
    expect(['meta_cloud', 'zernio', 'ghl', 'evolution'].filter(supportsTemplates)).toEqual(['meta_cloud']);
    const text = (provider: string, network: SocialNetwork | null, age: number) => windowClosedText({ provider, network, lastInboundAt: ago(age), now: NOW });
    expect(text('zernio', 'facebook', 2 * DAY_MS)).toContain('una persona');
    expect(text('zernio', 'facebook', HUMAN_AGENT_MS)).toContain('7 días');
    expect(text('zernio', 'whatsapp', 2 * DAY_MS)).toBe(text('meta_cloud', null, 2 * DAY_MS));
    expect(text('meta_cloud', null, 2 * DAY_MS)).toContain('plantilla aprobada');
  });
});
