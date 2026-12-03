// V28 · PR 5b en la web: disparadores, condiciones y la acción «Asignar asesor a la cita» en el editor; los avisos de citas de la campana y su enlace a la cita; y «Agendar» sin asesor (agenda compartida).
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Appointment, AppointmentOptions } from '../src/features/appointments/useAppointments';
import type { Automation } from '../src/features/automations/useAutomations';
import { addDays, todayIn, zonedToIso } from '../src/lib/zone';
import type { AppNotification, ChatMessage, Conversation, ConversationList } from '../src/lib/types';
import { authed, ME_ADMIN, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const TZ = 'America/Guayaquil';
const HOUR = 3_600_000;
const NOW = new Date().toISOString();
const TYPE_ID = '00000000-0000-7000-8000-000000000001';
const APPT_ID = '00000000-0000-7000-8000-0000000000a1';

const saved: Automation = {
  id: 'a1', name: 'Citas sin asesor', description: null, status: 'draft', trigger: { type: 'appointment_scheduled', filter: {} }, conditions: [], actions: [], version: 1,
  recent: { done: 0, skipped: 0, failed: 0, queued: 0, waiting: 0 }, created_at: NOW, updated_at: NOW,
};

function editorServer(created: unknown[]): Record<string, Handler> {
  return {
    ...authed(ME_ADMIN),
    'GET /custom-fields': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /tags': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /pipelines': () => ({ body: { items: [], access: { manage: true, write: true, view_all: true } } }),
    'GET /queues': () => ({ body: { items: [{ id: 'q1', name: 'Captación' }], limits: { max_queues: 20 } } }),
    'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
    'GET /contacts/owners': () => ({ body: { items: [{ id: 'u9', name: 'Carolina Vera', email: 'caro@empresa.test', role: 'advisor' }] } }),
    'GET /appointment-types': () => ({ body: { items: [{ id: TYPE_ID, name: 'Consulta', archived: false }], limits: { max_types: 50 }, variables: [] } }),
    'GET /agendas': () => ({ body: { items: [{ id: 'ag1', name: 'Sala 1', archived: false }], limits: { max_agendas: 50 } } }),
    'GET /automations/settings': () => ({ body: { http_allowed_hosts: [], limits: { max_hosts: 20 } } }),
    'GET /automations': () => ({ body: { items: created.length ? [{ ...saved, ...(created.at(-1) as Partial<Automation>) }] : [], limits: { max_automations: 50 } } }),
    'POST /automations': (c) => { created.push(c.body); return { status: 201, body: { ...saved, ...(c.body as Partial<Automation>) } }; },
    'GET /automations/a1/runs': () => ({ body: { items: [], next_cursor: null } }),
  };
}

describe('Automatizaciones · citas', () => {
  it('con un disparador de citas ofrece las condiciones de la cita y la acción «Asignar asesor a la cita»', async () => {
    const created: unknown[] = [];
    mockApi(editorServer(created));
    renderApp('/automations/new');
    await userEvent.type(await screen.findByLabelText(/^Nombre/), 'Citas sin asesor');
    await userEvent.selectOptions(screen.getByLabelText('Cuando ocurre'), 'Se agenda una cita');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar condición' }));
    await userEvent.selectOptions(screen.getByLabelText('Condición 1: campo'), 'Asesor de la cita');
    // «sin asesor» es la comparación por omisión y no pide valor
    expect(screen.getByLabelText('Condición 1: comparación')).toHaveDisplayValue('sin asesor');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar condición' }));
    await userEvent.selectOptions(screen.getByLabelText('Condición 2: campo'), 'Tipo de cita');
    await userEvent.selectOptions(await screen.findByLabelText('Condición 2: tipo de cita'), 'Consulta');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar condición' }));
    await userEvent.selectOptions(screen.getByLabelText('Condición 3: campo'), 'Quién creó la cita');
    await userEvent.selectOptions(screen.getByLabelText('Condición 3: valor'), 'La IA');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar acción' }));
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: qué hacer'), 'Asignar asesor a la cita');
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: a quién'), 'Repartir en un departamento');
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: departamento'), 'Captación');
    await userEvent.click(screen.getByRole('checkbox', { name: /Dejarla también como responsable/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Guardar como borrador' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({
      trigger: { type: 'appointment_scheduled', filter: {} },
      conditions: [{ field: 'appointment_owner', op: 'is_unset' }, { field: 'appointment_type', op: 'eq', value: TYPE_ID }, { field: 'appointment_created_by', op: 'eq', value: 'ai' }],
      actions: [{ type: 'assign_appointment_owner', mode: 'queue', queue_id: 'q1', also_owner: true }],
    });
  });

  it('con otro disparador no hay condiciones de cita, y cambiar de disparador quita las que hubiera', async () => {
    mockApi(editorServer([]));
    renderApp('/automations/new');
    await screen.findByLabelText(/^Nombre/);
    await userEvent.click(screen.getByRole('button', { name: 'Agregar condición' }));
    expect(within(screen.getByLabelText('Condición 1: campo')).queryByRole('option', { name: 'Tipo de cita' })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Cuando ocurre'), 'Se cancela una cita');
    await userEvent.selectOptions(screen.getByLabelText('Condición 1: campo'), 'Agenda de la cita');
    await userEvent.selectOptions(screen.getByLabelText('Cuando ocurre'), 'Se crea un contacto');
    expect(screen.queryByLabelText('Condición 1: campo')).not.toBeInTheDocument();
    expect(screen.getByText('Sin condiciones.')).toBeInTheDocument();
  });
});

const appt: Appointment = {
  id: APPT_ID, contact: { id: 'k1', name: 'Ana Torres' }, conversation_id: 'c1', owner: null, starts_at: new Date(Date.now() + 26 * HOUR).toISOString(), ends_at: new Date(Date.now() + 26.5 * HOUR).toISOString(),
  duration_minutes: 30, kind: 'Consulta', agenda: { id: 'ag1', name: 'Sala 1' }, notes: null, status: 'scheduled', cancel_reason: null, created_at: NOW, reminders: [], reminder_offsets: [], reminder_template: null,
  can: { edit: true, cancel: true, complete: true },
};
const notice = (type: AppNotification['type'], id: string, actor: AppNotification['actor'] = null): AppNotification => ({
  id, type, created_at: NOW, read_at: null, actor, conversation: null, message_id: null, excerpt: null, task: null,
  appointment: { id: APPT_ID, kind: 'Consulta', starts_at: appt.starts_at, status: 'scheduled', contact: { id: 'k1', name: 'Ana Torres' } },
});

describe('Avisos de citas', () => {
  it('la campana dice qué pasó con cada cita y lleva a ella en la Agenda', async () => {
    mockApi({
      ...authed(ME_ADMIN),
      'GET /notifications': () => ({ body: { items: [notice('appointment_unassigned', 'n1'), notice('appointment_assigned', 'n2', { id: 'u9', name: 'Carolina Vera' }), notice('appointment_clash', 'n3')], next_cursor: null, unread: 3 } }),
      'POST /notifications/n1/read': () => ({ body: { id: 'n1', read_at: NOW } }),
      'GET /appointments': () => ({ body: { items: [appt], timezone: TZ } }),
      [`GET /appointments/${APPT_ID}`]: () => ({ body: appt }),
      'GET /calendar/connection': () => ({ body: { status: 'disconnected' } }),
    });
    renderApp('/agenda');
    await userEvent.click((await screen.findAllByRole('button', { name: /^Avisos \(3 sin leer\)/ }))[0]!);
    const list = within(await screen.findByRole('list', { name: 'Avisos' }));
    expect(list.getByText(/^Cita sin asesor con Ana Torres · Consulta/)).toBeInTheDocument();
    expect(list.getByText(/^Carolina Vera te asignó una cita con Ana Torres/)).toBeInTheDocument();
    expect(list.getByText(/^Dos citas a la misma hora: revisa la cita con Ana Torres/)).toBeInTheDocument();
    const link = list.getAllByRole('link')[0]!;
    expect(link).toHaveAttribute('href', `/agenda?appointment=${APPT_ID}`);
    await userEvent.click(link);
    const dialog = await screen.findByRole('dialog', { name: 'Cita' });
    expect(await within(dialog).findByText(/Sala 1 · .*Sin asesor/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Cerrar' }).at(-1)!);
    expect(screen.queryByRole('dialog', { name: 'Cita' })).not.toBeInTheDocument();
  });

  it('un enlace con un identificador que no lo es no consulta nada', async () => {
    const api = mockApi({ ...authed(ME_ADMIN), 'GET /appointments': () => ({ body: { items: [], timezone: TZ } }), 'GET /calendar/connection': () => ({ body: { status: 'disconnected' } }) });
    renderApp('/agenda?appointment=..%2F..%2Fusers');
    expect(await screen.findByRole('heading', { name: 'Agenda' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Cita' })).not.toBeInTheDocument();
    expect(api.calls.some((c) => c.path.includes('users'))).toBe(false);
  });
});

const unassigned = (): Conversation =>
  ({
    id: 'c1', status: 'unassigned', unread_count: 0, last_message_at: NOW, last_inbound_at: NOW, assigned_at: null, closed_at: null, created_at: NOW,
    contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' }, owner: null, participants: [], my_access: 'supervisor',
    queue: null, channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }, tags: [],
    last_message: { direction: 'in', kind: 'text', preview: 'Hola', status: 'received', at: NOW }, window: { open: true, expires_at: new Date(Date.now() + 60 * HOUR).toISOString() },
    can: { reply: false, note: true, accept: false, take: true, close: false, transfer: false, share: false }, sla: null,
  }) as Conversation;
const OPTIONS: AppointmentOptions = {
  timezone: TZ, max_reminders: 3, window: { open: true, expires_at: new Date(Date.now() + 60 * HOUR).toISOString() }, templates: [], blocked: null, needs_agenda: true, calendar: { state: 'none' },
  agendas: [{ id: 'ag1', name: 'Sala 1' }, { id: 'ag2', name: 'Consultorio' }], types: [],
};

function chatServer(options: AppointmentOptions, posts: unknown[], dayQueries: string[]): Record<string, Handler> {
  return {
    ...authed(ME_ADMIN),
    'GET /conversations': () => ({ body: { items: [unassigned()], next_cursor: null, counts: { working: 0, pending: 1, closed: 0, unread: 0 } } satisfies ConversationList }),
    'GET /conversations/options': () => ({ body: { queues: [], channels: [], owners: [], tags: [] } }),
    'GET /conversations/c1': () => ({ body: unassigned() }),
    'GET /conversations/c1/messages': () => ({ body: { items: [] as ChatMessage[], next_cursor: null } }),
    'GET /conversations/c1/scheduled': () => ({ body: { items: [] } }),
    'GET /appointments/options': () => ({ body: options }),
    'GET /appointments/availability': (c) => {
      dayQueries.push(c.query.toString());
      const date = c.query.get('date')!;
      return { body: { timezone: TZ, date, windows: [], slots: [{ starts_at: zonedToIso(date, '11:00', TZ)!, remaining: 1 }] } };
    },
    'POST /appointments': (c) => { posts.push(c.body); return { status: 201, body: appt }; },
  };
}

describe('«Agendar» en una conversación sin asesor', () => {
  it.each([
    ['sin tipos de cita', OPTIONS, { kind: 'Cita', agenda_id: 'ag2' }],
    ['con tipos de cita', { ...OPTIONS, types: [{ id: TYPE_ID, name: 'Consulta', modality: 'in_person', duration_minutes: 30, default_agenda_id: null, confirmation_enabled: false, confirmation_text: null, reminder_offsets: [] }] }, { type_id: TYPE_ID, agenda_id: 'ag2' }],
  ])('quien ve todo agenda en una agenda compartida (%s)', async (_what, options, expected) => {
    const posts: unknown[] = [];
    const dayQueries: string[] = [];
    mockApi(chatServer(options as AppointmentOptions, posts, dayQueries));
    renderApp('/inbox/c1');
    await userEvent.click((await screen.findAllByRole('button', { name: 'Agendar' }))[0]!);
    const d = within(await screen.findByRole('dialog', { name: 'Agendar cita' }));
    expect(await d.findByText(/aún no tiene asesor: la cita quedará en una agenda compartida/)).toBeInTheDocument();
    const select = d.getByLabelText('Agenda');
    expect(within(select).queryByRole('option', { name: 'Agenda personal' })).not.toBeInTheDocument();
    expect(select).toHaveValue('ag1'); // la primera, ya elegida
    await userEvent.selectOptions(select, 'Consultorio');
    const day = d.getByLabelText('Día');
    await userEvent.clear(day);
    await userEvent.type(day, addDays(todayIn(TZ), 1));
    await userEvent.click(await d.findByRole('button', { name: '11:00' }));
    expect(dayQueries.at(-1)).toContain('agenda_id=ag2');
    await userEvent.click(d.getByRole('button', { name: 'Agendar' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ conversation_id: 'c1', ...expected });
  });
});
