// V30 — La forma de los avisos de WhatsApp que Zernio entregó en staging el 2026-12-05. Los nombres, teléfonos, identificadores de la persona y de la cuenta son INVENTADOS.
export interface RealAccount {
  readonly accountId: string;
  readonly zernioProfileId: string;
  readonly profileId: string;
}

export const CUSTOMER_DIGITS = '593990000000';
export const CUSTOMER_BSUID = 'EC.1000000000000001';
export const CONVERSATION_ID = '6b0000000000000000000001';
const CONTACT_ID = '6b0000000000000000000003';
const BUSINESS = { id: '1000000000000002', name: 'Test Number', username: '+1 555-000-0000', phoneNumber: '+1 555-000-0000' };
const PRICING = { billable: false, pricingModel: 'PMP', category: 'service', type: 'free_customer_service' };

const conversation = {
  id: CONVERSATION_ID,
  platformConversationId: CUSTOMER_DIGITS,
  participantId: CUSTOMER_DIGITS,
  participantName: 'Cliente Prueba',
  participantUsername: `+${CUSTOMER_DIGITS}`,
  status: 'active',
  contactId: CONTACT_ID,
};
const account = (a: RealAccount) => ({ id: a.accountId, platform: 'whatsapp', username: BUSINESS.username, displayName: BUSINESS.name, profileId: a.zernioProfileId, accountId: a.accountId });
const profiles = (a: RealAccount) => [{ id: a.zernioProfileId, externalId: a.profileId }];
const message = (n: number, direction: 'incoming' | 'outgoing', text: string, platformMessageId: string) => ({
  id: `6b00000000000000000001${String(n).padStart(2, '0')}`,
  conversationId: CONVERSATION_ID,
  platform: 'whatsapp',
  platformMessageId,
  direction,
  text,
  attachments: [],
  sender:
    direction === 'incoming'
      ? { id: CUSTOMER_DIGITS, name: 'Cliente Prueba', phoneNumber: `+${CUSTOMER_DIGITS}`, businessScopedUserId: CUSTOMER_BSUID, contactId: CONTACT_ID }
      : BUSINESS,
  sentAt: new Date().toISOString(),
  isRead: false,
});

export const received = (a: RealAccount, n: number, text: string) => ({
  id: `evt-real-in-${n}`,
  event: 'message.received',
  message: message(n, 'incoming', text, `wamid.PRUEBA${n}`),
  conversation,
  account: account(a),
  timestamp: new Date().toISOString(),
  profiles: profiles(a),
});

/** Lo escrito desde la bandeja de Zernio (o el eco de lo que salió por la API). */
export const sent = (a: RealAccount, n: number, text: string, platformMessageId = `wamid.PRUEBA${n}`) => ({
  ...received(a, n, text),
  id: `evt-real-out-${n}`,
  event: 'message.sent',
  message: message(n, 'outgoing', text, platformMessageId),
  source: 'cloud_api',
  sentVia: 'human',
  pricing: PRICING,
});

export const status = (a: RealAccount, n: number, event: 'message.delivered' | 'message.read', platformMessageId: string) => ({
  ...sent(a, n, 'hola', platformMessageId),
  id: `evt-real-status-${n}`,
  event,
  statusAt: new Date().toISOString(),
});

export const conversationStarted = (a: RealAccount) => ({
  id: 'evt-real-started',
  event: 'conversation.started',
  conversation: { ...conversation, platform: 'whatsapp' },
  account: { accountId: a.accountId, platform: 'whatsapp' },
  startedAt: new Date().toISOString(),
  profiles: profiles(a),
});

export const accountConnected = (a: RealAccount) => ({
  id: 'evt-real-connected',
  event: 'account.connected',
  account: { accountId: a.accountId, profileId: a.zernioProfileId, platform: 'whatsapp', username: BUSINESS.username, displayName: BUSINESS.name },
  profiles: profiles(a),
  timestamp: new Date().toISOString(),
});
