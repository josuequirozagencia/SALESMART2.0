import { describe, expect, it } from 'vitest';
import { cancelReason, type Snapshot } from '../../src/modules/follow-ups/follow-up-rules';
import { activationBlock, dueAfterResume, endOfChain, firstDueAt, RECOVERY_WINDOW_MS, replyApplies, silenceKindOf, type ActivationFacts } from '../../src/modules/follow-ups/follow-up-state';

const base: ActivationFacts = {
  canReply: true,
  conversation: { status: 'working', deleted: false },
  consent: 'granted',
  agent: { exists: true, active: true, steps: 3, enabled: true },
  liveChain: false,
  lastMessage: 'out',
  channel: { provider: 'evolution', status: 'active' },
  windowOpen: true,
  hasCredits: true,
};

describe('silenceKindOf', () => {
  it('un contacto que jamás escribió es «nunca respondió»; si escribió alguna vez, «dejó de responder»', () => {
    expect(silenceKindOf(0)).toBe('never_replied');
    expect(silenceKindOf(1)).toBe('stopped_replying');
    expect(silenceKindOf(40)).toBe('stopped_replying');
  });
});

describe('activationBlock', () => {
  it('se puede activar cuando todo está en orden', () => expect(activationBlock(base)).toBeNull());
  it('sin permiso, lo primero que se dice es el permiso', () => expect(activationBlock({ ...base, canReply: false, consent: 'revoked' })).toBe('no_permission'));
  it('una conversación finalizada o eliminada no admite seguimiento', () => {
    expect(activationBlock({ ...base, conversation: { status: 'closed', deleted: false } })).toBe('conversation_closed');
    expect(activationBlock({ ...base, conversation: { status: 'working', deleted: true } })).toBe('conversation_closed');
  });
  it('quien pidió no ser contactado nunca recibe seguimiento', () => expect(activationBlock({ ...base, consent: 'revoked' })).toBe('consent_revoked'));
  it('si ya hay una cadena viva, lo dice antes que los demás motivos', () => expect(activationBlock({ ...base, liveChain: true, agent: null })).toBe('already_active'));
  it('explica cada falta del agente por separado', () => {
    expect(activationBlock({ ...base, agent: null })).toBe('no_agent');
    expect(activationBlock({ ...base, agent: { exists: true, active: false, steps: 3, enabled: true } })).toBe('agent_inactive');
    expect(activationBlock({ ...base, agent: { exists: true, active: true, steps: 0, enabled: true } })).toBe('no_steps');
    expect(activationBlock({ ...base, agent: { exists: true, active: true, steps: 3, enabled: false } })).toBe('disabled');
  });
  it('GoHighLevel y las conexiones apagadas no admiten seguimiento', () => {
    expect(activationBlock({ ...base, channel: { provider: 'ghl', status: 'active' } })).toBe('channel_unsupported');
    expect(activationBlock({ ...base, channel: { provider: 'evolution', status: 'disabled' } })).toBe('channel_unavailable');
  });
  it('hace falta un mensaje saliente al que el cliente deba responder', () => {
    expect(activationBlock({ ...base, lastMessage: null })).toBe('no_messages');
    expect(activationBlock({ ...base, lastMessage: 'in' })).toBe('client_replied');
  });
  it('en WhatsApp oficial con la ventana cerrada (o un cliente que nunca escribió) se bloquea', () => expect(activationBlock({ ...base, channel: { provider: 'meta_cloud', status: 'active' }, windowOpen: false })).toBe('window_closed'));
  it('sin créditos se bloquea, pero lo anterior manda', () => {
    expect(activationBlock({ ...base, hasCredits: false })).toBe('no_credits');
    expect(activationBlock({ ...base, hasCredits: false, windowOpen: false })).toBe('window_closed');
  });
});

describe('replyApplies', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  it('una cadena viva pasa a «respondió»', () => {
    expect(replyApplies({ status: 'active', endedAt: null }, now)).toBe('replied');
    expect(replyApplies({ status: 'paused', endedAt: null }, now)).toBe('replied');
  });
  it('una cadena que terminó sin respuesta se «recupera» solo dentro de 7 días', () => {
    const ended = new Date(now.getTime() - 3 * 24 * 3_600_000);
    expect(replyApplies({ status: 'finished_no_reply', endedAt: ended }, now)).toBe('recovered');
    const old = new Date(now.getTime() - RECOVERY_WINDOW_MS - 1000);
    expect(replyApplies({ status: 'finished_no_reply', endedAt: old }, now)).toBeNull();
  });
  it('una cadena cancelada o ya respondida no vuelve a cambiar', () => {
    expect(replyApplies({ status: 'cancelled', endedAt: now }, now)).toBeNull();
    expect(replyApplies({ status: 'replied', endedAt: now }, now)).toBeNull();
  });
});

describe('endOfChain', () => {
  it('un paso enviado con otro por venir no termina la cadena', () => expect(endOfChain({ stepStatus: 'sent', reason: null, endsChain: false, sequenceDone: false })).toBeNull());
  it('el último paso enviado termina «sin respuesta»', () => expect(endOfChain({ stepStatus: 'sent', reason: null, endsChain: false, sequenceDone: true })).toEqual({ status: 'finished_no_reply', reason: 'sequence_finished' }));
  it('una cancelación por respuesta del cliente es «respondió»', () => expect(endOfChain({ stepStatus: 'cancelled', reason: 'client_replied', endsChain: true, sequenceDone: false })).toEqual({ status: 'replied', reason: 'client_replied' }));
  it('cualquier otra cancelación conserva su motivo', () => expect(endOfChain({ stepStatus: 'cancelled', reason: 'human_intervened', endsChain: true, sequenceDone: false })).toEqual({ status: 'cancelled', reason: 'human_intervened' }));
  it('un paso omitido que corta la secuencia la cancela con su motivo', () => expect(endOfChain({ stepStatus: 'skipped', reason: 'window_closed', endsChain: true, sequenceDone: false })).toEqual({ status: 'cancelled', reason: 'window_closed' }));
});

describe('horas', () => {
  const t = new Date('2026-12-10T12:00:00Z');
  it('el primer paso de una activación manual se cuenta desde la activación', () => expect(firstDueAt(t, 30).toISOString()).toBe('2026-12-10T12:30:00.000Z'));
  it('al reanudar, lo ya vencido sale ahora y lo que no vence conserva su hora', () => {
    const past = new Date(t.getTime() - 60_000);
    const future = new Date(t.getTime() + 60_000);
    expect(dueAfterResume(past, t)).toEqual(t);
    expect(dueAfterResume(future, t)).toEqual(future);
  });
});

describe('cancelReason con una cadena manual', () => {
  const snap: Snapshot = {
    conversation: { status: 'working', deleted: false, ownerId: 'u1', lastInboundAt: null },
    consent: 'granted',
    agentActive: true,
    agentLinked: true,
    agentState: 'paused', // la persona aceptó el chat: el agente quedó pausado
    humanWroteAfterAnchor: false,
    enabled: true,
    stepExists: true,
  };
  const run = { chainInboundAt: new Date('2026-12-10T12:00:00Z'), ownerId: 'u1' };
  it('una cadena automática se corta si el agente dejó de atender', () => expect(cancelReason({ ...run, origin: 'auto' }, snap)).toBe('agent_stopped'));
  it('una cadena manual NO se corta porque el agente esté pausado', () => expect(cancelReason({ ...run, origin: 'manual' }, snap)).toBeNull());
  it('una cadena manual se corta si una persona escribe después de activarla', () => expect(cancelReason({ ...run, origin: 'manual' }, { ...snap, humanWroteAfterAnchor: true })).toBe('human_intervened'));
  it('una cadena manual se corta si el agente deja de estar vinculado o se apaga', () => {
    expect(cancelReason({ ...run, origin: 'manual' }, { ...snap, agentLinked: false })).toBe('agent_unavailable');
    expect(cancelReason({ ...run, origin: 'manual' }, { ...snap, agentActive: false })).toBe('agent_unavailable');
  });
});
