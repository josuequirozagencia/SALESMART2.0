// ADR-87 (Fase 4) — Modelo puro: disparadores y condiciones del seguimiento de la IA, y la espera que se detiene si el cliente responde.
import { describe, expect, it } from 'vitest';
import type { DomainEvent, FollowUpEvent } from '../../src/modules/events';
import { actionSchema, conditionSchema, contextOf, definitionSchema, matchesTrigger, meetsConditions, triggerSchema, type ConditionDef, type ContactFacts, type FollowUpFacts } from '../../src/modules/automations/automation-model';

const CONTACT = '0190a000-0000-7000-8000-000000000001';
const CHAIN = '0190a000-0000-7000-8000-0000000000c1';
const CONV = '0190a000-0000-7000-8000-0000000000d1';

const ev = (type: FollowUpEvent['type'], over: Partial<FollowUpEvent> = {}): DomainEvent => ({ type, contactId: CONTACT, key: `${CHAIN}:x`, chainId: CHAIN, conversationId: CONV, step: 1, totalSteps: 3, origin: 'manual', ...over });
const facts = (over: Partial<ContactFacts> = {}): ContactFacts => ({ customs: {}, tagIds: new Set(), source: 'manual', ownerId: null, consent: 'unknown', ...over });
const fu = (over: Partial<FollowUpFacts> = {}): FollowUpFacts => ({ status: 'active', step: 1, silence: 'never_replied', idleDays: 0, ...over });
const cond = (field: string, op: string, value?: string): ConditionDef => ({ field, op, ...(value === undefined ? {} : { value }) }) as ConditionDef;

describe('disparadores del seguimiento', () => {
  it('acepta los cuatro y solo «se envió un paso» admite el paso (1 a 5)', () => {
    for (const type of ['follow_up_activated', 'follow_up_finished_no_reply', 'follow_up_replied']) expect(triggerSchema.safeParse({ type, filter: {} }).success, type).toBe(true);
    expect(triggerSchema.safeParse({ type: 'follow_up_step_sent', filter: {} }).success).toBe(true);
    expect(triggerSchema.safeParse({ type: 'follow_up_step_sent', filter: { step: 5 } }).success).toBe(true);
    expect(triggerSchema.safeParse({ type: 'follow_up_step_sent', filter: { step: 0 } }).success).toBe(false);
    expect(triggerSchema.safeParse({ type: 'follow_up_step_sent', filter: { step: 6 } }).success).toBe(false);
    expect(triggerSchema.safeParse({ type: 'follow_up_step_sent', filter: { step: '2' } }).success).toBe(false);
    expect(triggerSchema.safeParse({ type: 'follow_up_activated', filter: { step: 1 } }).success).toBe(false);
  });

  it('un hecho dispara la regla de su tipo; el filtro del paso lo acota', () => {
    expect(matchesTrigger('follow_up_activated', {}, ev('follow_up_activated', { step: 0 }))).toBe(true);
    expect(matchesTrigger('follow_up_activated', {}, ev('follow_up_replied'))).toBe(false);
    expect(matchesTrigger('follow_up_step_sent', {}, ev('follow_up_step_sent', { step: 3 }))).toBe(true);
    expect(matchesTrigger('follow_up_step_sent', { step: 3 }, ev('follow_up_step_sent', { step: 3 }))).toBe(true);
    expect(matchesTrigger('follow_up_step_sent', { step: 2 }, ev('follow_up_step_sent', { step: 3 }))).toBe(false);
    expect(matchesTrigger('follow_up_finished_no_reply', {}, ev('follow_up_finished_no_reply'))).toBe(true);
    expect(matchesTrigger('follow_up_replied', {}, ev('follow_up_replied'))).toBe(true);
  });

  it('el contexto que se guarda son solo identificadores y números', () => {
    expect(contextOf(ev('follow_up_step_sent', { step: 2 }))).toEqual({ chain_id: CHAIN, conversation_id: CONV, step: 2, total_steps: 3, origin: 'manual' });
  });
});

describe('condiciones del seguimiento: forma', () => {
  const ok = (c: unknown): boolean => conditionSchema.safeParse(c).success;
  it('valida campo, comparación y valor', () => {
    expect(ok(cond('follow_up_status', 'eq', 'finished_no_reply'))).toBe(true);
    expect(ok(cond('follow_up_status', 'neq', 'none'))).toBe(true);
    expect(ok(cond('follow_up_status', 'eq', 'otro'))).toBe(false);
    expect(ok(cond('follow_up_status', 'gte', 'active'))).toBe(false);
    expect(ok(cond('follow_up_silence', 'eq', 'stopped_replying'))).toBe(true);
    expect(ok(cond('follow_up_silence', 'eq', 'mudo'))).toBe(false);
    expect(ok(cond('follow_up_step', 'gte', '2'))).toBe(true);
    expect(ok(cond('follow_up_step', 'gt', '2'))).toBe(false); // «al menos», «es» o «como máximo»
    expect(ok(cond('follow_up_step', 'gte', '6'))).toBe(false);
    expect(ok(cond('follow_up_step', 'gte', '-1'))).toBe(false);
    expect(ok(cond('follow_up_step', 'gte', 'dos'))).toBe(false);
    expect(ok(cond('follow_up_idle_days', 'gt', '3'))).toBe(true);
    expect(ok(cond('follow_up_idle_days', 'lte', '365'))).toBe(true);
    expect(ok(cond('follow_up_idle_days', 'contains', '3'))).toBe(false);
    expect(ok(cond('follow_up_idle_days', 'gte'))).toBe(false); // falta el valor
    expect(ok(cond('client_never_replied', 'eq', 'yes'))).toBe(true);
    expect(ok(cond('client_never_replied', 'eq', 'no'))).toBe(true);
    expect(ok(cond('client_never_replied', 'neq', 'yes'))).toBe(false);
    expect(ok(cond('client_never_replied', 'eq', 'tal vez'))).toBe(false);
  });

  it('un campo personalizado no admite las comparaciones nuevas', () => {
    expect(ok(cond('custom:edad', 'gte', '3'))).toBe(false);
  });

  it('valen con cualquier disparador (no como las de la cita)', () => {
    const def = { trigger: { type: 'message_received', filter: {} }, conditions: [cond('follow_up_status', 'eq', 'active')], actions: [] };
    expect(definitionSchema.safeParse(def).success).toBe(true);
    const appt = { trigger: { type: 'message_received', filter: {} }, conditions: [cond('appointment_status', 'eq', 'scheduled')], actions: [] };
    expect(definitionSchema.safeParse(appt).success).toBe(false);
  });
});

describe('condiciones del seguimiento: evaluación', () => {
  const meets = (c: ConditionDef, f: ContactFacts): boolean => meetsConditions([c], f);
  it('estado: «sin seguimiento» es lo que no tiene cadena', () => {
    expect(meets(cond('follow_up_status', 'eq', 'none'), facts({ followUp: null }))).toBe(true);
    expect(meets(cond('follow_up_status', 'eq', 'none'), facts({ followUp: fu() }))).toBe(false);
    expect(meets(cond('follow_up_status', 'eq', 'active'), facts({ followUp: fu() }))).toBe(true);
    expect(meets(cond('follow_up_status', 'neq', 'active'), facts({ followUp: fu({ status: 'paused' }) }))).toBe(true);
    expect(meets(cond('follow_up_status', 'neq', 'active'), facts({ followUp: null }))).toBe(true);
  });

  it('pasos enviados: es, al menos, como máximo; sin seguimiento no hay paso', () => {
    const f = facts({ followUp: fu({ step: 2 }) });
    expect(meets(cond('follow_up_step', 'eq', '2'), f)).toBe(true);
    expect(meets(cond('follow_up_step', 'gte', '2'), f)).toBe(true);
    expect(meets(cond('follow_up_step', 'gte', '3'), f)).toBe(false);
    expect(meets(cond('follow_up_step', 'lte', '2'), f)).toBe(true);
    expect(meets(cond('follow_up_step', 'lte', '1'), f)).toBe(false);
    expect(meets(cond('follow_up_step', 'lte', '5'), facts({ followUp: null }))).toBe(false);
  });

  it('silencio y días sin respuesta', () => {
    expect(meets(cond('follow_up_silence', 'eq', 'never_replied'), facts({ followUp: fu() }))).toBe(true);
    expect(meets(cond('follow_up_silence', 'neq', 'never_replied'), facts({ followUp: fu() }))).toBe(false);
    expect(meets(cond('follow_up_silence', 'eq', 'never_replied'), facts({ followUp: null }))).toBe(false);
    const f = facts({ followUp: fu({ idleDays: 3 }) });
    expect(meets(cond('follow_up_idle_days', 'gte', '3'), f)).toBe(true);
    expect(meets(cond('follow_up_idle_days', 'gt', '3'), f)).toBe(false);
    expect(meets(cond('follow_up_idle_days', 'lt', '4'), f)).toBe(true);
    expect(meets(cond('follow_up_idle_days', 'eq', '3'), f)).toBe(true);
    expect(meets(cond('follow_up_idle_days', 'lte', '2'), f)).toBe(false);
  });

  it('«nunca ha respondido»: sí / no; si no se cargó el dato, no se cumple ninguno', () => {
    expect(meets(cond('client_never_replied', 'eq', 'yes'), facts({ neverReplied: true }))).toBe(true);
    expect(meets(cond('client_never_replied', 'eq', 'no'), facts({ neverReplied: true }))).toBe(false);
    expect(meets(cond('client_never_replied', 'eq', 'no'), facts({ neverReplied: false }))).toBe(true);
    expect(meets(cond('client_never_replied', 'eq', 'yes'), facts())).toBe(false);
    expect(meets(cond('client_never_replied', 'eq', 'no'), facts())).toBe(false);
  });

  it('todas deben cumplirse', () => {
    const f = facts({ followUp: fu({ step: 3, status: 'finished_no_reply', idleDays: 5 }), neverReplied: true });
    expect(meetsConditions([cond('follow_up_status', 'eq', 'finished_no_reply'), cond('follow_up_step', 'gte', '3'), cond('client_never_replied', 'eq', 'yes'), cond('follow_up_idle_days', 'gte', '2')], f)).toBe(true);
    expect(meetsConditions([cond('follow_up_status', 'eq', 'finished_no_reply'), cond('follow_up_idle_days', 'gte', '9')], f)).toBe(false);
  });
});

describe('esperar y detenerse si el cliente responde', () => {
  it('la opción es un booleano opcional', () => {
    expect(actionSchema.safeParse({ type: 'wait', amount: 3, unit: 'days' }).success).toBe(true);
    expect(actionSchema.safeParse({ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true }).success).toBe(true);
    expect(actionSchema.safeParse({ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: 'sí' }).success).toBe(false);
    expect(actionSchema.safeParse({ type: 'wait', amount: 31, unit: 'days', cancel_if_client_replies: true }).success).toBe(false); // el máximo sigue siendo 30 días
  });
});
