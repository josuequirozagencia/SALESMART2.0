// V30 — El lector de Zernio frente a la forma real de los avisos de WhatsApp (staging, 2026-12-05).
import { describe, expect, it } from 'vitest';
import { parseZernioMessage, readZernioEnvelope } from '../../src/modules/channels/zernio-webhook';
import * as real from '../social/whatsapp-real.fixtures';

const A = { accountId: '6b0000000000000000000aaa', zernioProfileId: '6b0000000000000000000bbb', profileId: '01890000-0000-7000-8000-000000000001' };
const parse = (body: unknown) => parseZernioMessage(body, new Date());

describe('Zernio · WhatsApp con la forma real de los avisos', () => {
  it('message.received: el cliente por teléfono y BSUID; se responde a la conversación', () => {
    expect(readZernioEnvelope(real.received(A, 1, 'hola'))).toMatchObject({ accountId: A.accountId, externalIds: [A.profileId], test: false });
    const r = parse(real.received(A, 1, 'hola'));
    expect(r.ignored).toBeNull();
    expect(r.events[0]!.messages).toMatchObject([{ externalId: 'wamid.PRUEBA1', from: `+${real.CUSTOMER_DIGITS}`, bsuid: real.CUSTOMER_BSUID, fromRaw: real.CONVERSATION_ID, profileName: 'Cliente Prueba', kind: 'text', text: 'hola' }]);
    expect(r.events[0]!.messages[0]!.origin).toBeUndefined();
  });

  it('message.sent: es de salida y el cliente sigue siendo la otra parte, nunca el número de la empresa', () => {
    const [m] = parse(real.sent(A, 2, 'hola')).events[0]!.messages;
    expect(m).toMatchObject({ externalId: 'wamid.PRUEBA2', from: `+${real.CUSTOMER_DIGITS}`, origin: 'external', profileName: 'Cliente Prueba' });
    expect(JSON.stringify(m)).not.toContain('555-000-0000');
  });

  it('message.delivered: solo el estado del mensaje', () => {
    const r = parse(real.status(A, 3, 'message.delivered', 'wamid.PRUEBA2'));
    expect(r.events[0]).toMatchObject({ messages: [], statuses: [{ externalId: 'wamid.PRUEBA2', state: 'delivered', error: null }] });
  });

  it('conversation.started y account.connected no traen mensajes', () => {
    for (const body of [real.conversationStarted(A), real.accountConnected(A)]) {
      expect(readZernioEnvelope(body)).toMatchObject({ accountId: A.accountId });
      expect(parse(body).events).toEqual([]);
    }
  });
});
