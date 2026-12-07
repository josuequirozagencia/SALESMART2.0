import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agenda, AppointmentType } from '../src/features/appointments/useAgendas';
import type { Appointment, AppointmentOptions } from '../src/features/appointments/useAppointments';
import { addDays, todayIn, zonedToIso } from '../src/lib/zone';
import type { ChatMessage, Conversation, ConversationList } from '../src/lib/types';
import { authed, err, ME_ADMIN, ME_ADVISOR, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const TZ = 'America/Guayaquil';
const HOUR = 3_600_000;
const NOW = new Date().toISOString();

const agenda = (over: Partial<Agenda> = {}): Agenda => ({ id: 'ag1', name: 'Sala 1', capacity: 2, buffer_minutes: 10, days: null, inherit_queue_id: null, archived: false, ...over });
const type = (over: Partial<AppointmentType> = {}): AppointmentType => ({
  id: 'ty1', name: 'Consulta', fact_name: null, modality: 'in_person', location: null, default_agenda_id: null, duration_minutes: 30, duration_min_minutes: 15, duration_max_minutes: 120, min_notice_minutes: 60, horizon_days: 14,
  max_active_per_contact: 1, confirmation_enabled: true, confirmation_text: null, reminder_text: null, reminder_offsets: [], ai_can_book: false, ai_can_reschedule: false, ai_can_cancel: false, ai_min_notice_minutes: 120,
  ai_max_reschedules: 2, ai_cancel_requires_reason: true, archived: false, ...over,
});
const VARIABLES = ['primer_nombre', 'nombre', 'telefono', 'mi_nombre', 'empresa', 'fecha', 'hora', 'tipo', 'hecho', 'asesor', 'agenda', 'enlace_videollamada'];

interface World { agendas: Agenda[]; types: AppointmentType[]; posts: Array<{ path: string; body: unknown }>; patches: Array<{ path: string; body: unknown }> }
const world = (over: Partial<World> = {}): World => ({ agendas: [agenda()], types: [type()], posts: [], patches: [], ...over });

function settingsServer(w: World, extra: Record<string, Handler> = {}): Record<string, Handler> {
  const visible = <T extends { archived: boolean }>(items: T[], q: URLSearchParams): T[] => (q.get('include_archived') ? items : items.filter((x) => !x.archived));
  return {
    ...authed(ME_ADMIN),
    'GET /queues': () => ({ body: { items: [], limits: { max_queues: 10 } } }),
    'GET /agendas': (c) => ({ body: { items: visible(w.agendas, c.query), limits: { max_agendas: 50 } } }),
    'GET /appointment-types': (c) => ({ body: { items: visible(w.types, c.query), limits: { max_types: 50 }, variables: VARIABLES } }),
    'POST /agendas': (c) => { w.posts.push({ path: c.path, body: c.body }); return { status: 201, body: agenda({ id: 'ag2', ...(c.body as Partial<Agenda>) }) }; },
    'POST /appointment-types': (c) => { w.posts.push({ path: c.path, body: c.body }); return { status: 201, body: type({ id: 'ty2', ...(c.body as Partial<AppointmentType>) }) }; },
    'PATCH /appointment-types/ty1': (c) => { w.patches.push({ path: c.path, body: c.body }); return { body: type({ ...(c.body as Partial<AppointmentType>) }) }; },
    'POST /agendas/ag1/archive': (c) => { w.posts.push({ path: c.path, body: c.body }); w.agendas = w.agendas.map((a) => (a.id === 'ag1' ? { ...a, archived: true } : a)); return { body: agenda({ archived: true }) }; },
    ...extra,
  };
}

describe('Configuración › Citas', () => {
  it('lista las agendas y los tipos con su resumen', async () => {
    const w = world({ agendas: [agenda(), agenda({ id: 'ag3', name: 'Consultorio', capacity: 1, buffer_minutes: 0, days: { mon: [['09:00', '13:00']], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] } })], types: [type({ confirmation_enabled: true, reminder_offsets: [60, 1440], default_agenda_id: 'ag1', modality: 'video', ai_can_book: true })] });
    mockApi(settingsServer(w));
    renderApp('/settings/appointments');
    const agendas = within(await screen.findByRole('region', { name: 'Agendas compartidas' }));
    expect(await agendas.findByText('Sala 1')).toBeInTheDocument();
    expect(agendas.getByText(/2 citas a la vez · descanso 10 min · Horario de la empresa/)).toBeInTheDocument();
    expect(agendas.getByText(/1 cita a la vez · descanso 0 min · Horario propio: Lun 09:00–13:00/)).toBeInTheDocument();
    const types = within(screen.getByRole('region', { name: 'Tipos de cita' }));
    expect(await types.findByText('Consulta')).toBeInTheDocument();
    expect(types.getByText(/Videollamada · 30 min · Sala 1 · con confirmación · 2 recordatorios · IA habilitada/)).toBeInTheDocument();
  });

  it('la pestaña «Citas» está en Configuración para el administrador y no para un asesor', async () => {
    mockApi(settingsServer(world()));
    const first = renderApp('/settings/fields');
    expect(await screen.findByRole('link', { name: 'Citas' })).toHaveAttribute('href', '/settings/appointments');
    first.unmount();
    resetWorld();
    mockApi({ ...settingsServer(world()), ...authed(ME_ADVISOR) });
    renderApp('/settings/fields');
    await screen.findByRole('navigation', { name: 'Secciones de configuración' });
    expect(screen.queryByRole('link', { name: 'Citas' })).not.toBeInTheDocument();
  });

  it('crea una agenda con horario propio y manda los días completos', async () => {
    const w = world({ agendas: [], types: [] });
    mockApi(settingsServer(w));
    renderApp('/settings/appointments');
    await userEvent.click(await screen.findByRole('button', { name: 'Nueva agenda' }));
    const d = within(await screen.findByRole('dialog', { name: 'Nueva agenda' }));
    await userEvent.type(d.getByLabelText('Nombre'), 'Sala de reuniones');
    await userEvent.clear(d.getByLabelText('Citas a la vez'));
    await userEvent.type(d.getByLabelText('Citas a la vez'), '3');
    await userEvent.click(d.getByLabelText('Un horario propio'));
    await userEvent.click(d.getByRole('button', { name: 'Crear agenda' }));
    await waitFor(() => expect(w.posts).toHaveLength(1));
    const body = w.posts[0]!.body as { name: string; capacity: number; buffer_minutes: number; days: Record<string, unknown> | null; inherit_queue_id: string | null };
    expect(body).toMatchObject({ name: 'Sala de reuniones', capacity: 3, buffer_minutes: 0, inherit_queue_id: null });
    expect(body.days).toMatchObject({ mon: [['08:30', '18:00']], sat: [], sun: [] });
  });

  it('valida antes de enviar: nombre, cupo y que un departamento heredado esté elegido', async () => {
    const w = world({ agendas: [], types: [] });
    mockApi(settingsServer(w));
    renderApp('/settings/appointments');
    await userEvent.click(await screen.findByRole('button', { name: 'Nueva agenda' }));
    const d = within(await screen.findByRole('dialog', { name: 'Nueva agenda' }));
    await userEvent.clear(d.getByLabelText('Citas a la vez'));
    await userEvent.type(d.getByLabelText('Citas a la vez'), '99');
    await userEvent.click(d.getByLabelText('El de un departamento'));
    await userEvent.click(d.getByRole('button', { name: 'Crear agenda' }));
    expect(await d.findByText('Escribe el nombre de la agenda')).toBeInTheDocument();
    expect(d.getByText('Un número entre 1 y 20')).toBeInTheDocument();
    expect(d.getByText('Elige el departamento')).toBeInTheDocument();
    expect(w.posts).toHaveLength(0);
  });

  it('muestra el motivo del servidor cuando el nombre ya existe', async () => {
    const w = world({ agendas: [], types: [] });
    mockApi(settingsServer(w, { 'POST /agendas': () => err(409, 'AGENDA_EXISTS', 'Ya hay una agenda con ese nombre') }));
    renderApp('/settings/appointments');
    await userEvent.click(await screen.findByRole('button', { name: 'Nueva agenda' }));
    const d = within(await screen.findByRole('dialog', { name: 'Nueva agenda' }));
    await userEvent.type(d.getByLabelText('Nombre'), 'Sala 1');
    await userEvent.click(d.getByRole('button', { name: 'Crear agenda' }));
    expect(await d.findByText('Ya hay una agenda con ese nombre')).toBeInTheDocument();
  });

  it('archiva una agenda y deja de verse; «ver archivadas» la devuelve con «Restaurar»', async () => {
    const w = world({ types: [] });
    mockApi(settingsServer(w));
    renderApp('/settings/appointments');
    const agendas = within(await screen.findByRole('region', { name: 'Agendas compartidas' }));
    await userEvent.click(await agendas.findByRole('button', { name: 'Archivar la agenda Sala 1' }));
    await waitFor(() => expect(agendas.queryByText('Sala 1')).not.toBeInTheDocument());
    expect(w.posts.map((p) => p.path)).toEqual(['/agendas/ag1/archive']);
    await userEvent.click(agendas.getByLabelText('Ver también las archivadas'));
    expect(await agendas.findByRole('button', { name: 'Restaurar la agenda Sala 1' })).toBeInTheDocument();
  });

  it('crea un tipo con sus mensajes y recordatorios; los permisos de la IA avisan que aún no tienen efecto', async () => {
    const w = world({ agendas: [agenda()], types: [] });
    mockApi(settingsServer(w));
    renderApp('/settings/appointments');
    await userEvent.click(await screen.findByRole('button', { name: 'Nuevo tipo' }));
    const d = within(await screen.findByRole('dialog', { name: 'Nuevo tipo de cita' }));
    await userEvent.type(d.getByLabelText('Nombre'), 'Pago de cuota');
    await userEvent.type(d.getByLabelText('Cómo le llamas a «lo que pasa» (opcional)'), 'fecha de pago');
    await userEvent.selectOptions(d.getByLabelText('Modalidad'), 'video');
    await userEvent.selectOptions(d.getByLabelText('Agenda por omisión'), 'Sala 1');
    await userEvent.click(d.getByLabelText('1 día antes'));
    await userEvent.click(d.getByLabelText('Texto del recordatorio'));
    await userEvent.paste('Tu {{hecho}} es el {{fecha}}');
    expect(d.getByText(/solo para los agentes que tengan la agenda de citas activa/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Crear tipo' }));
    await waitFor(() => expect(w.posts).toHaveLength(1));
    expect(w.posts[0]!.body).toMatchObject({ name: 'Pago de cuota', fact_name: 'fecha de pago', modality: 'video', default_agenda_id: 'ag1', duration_minutes: 30, reminder_offsets: [1440], reminder_text: 'Tu {{hecho}} es el {{fecha}}', confirmation_enabled: true, ai_can_book: false, location: null });
  });

  it('valida los números del tipo antes de enviar', async () => {
    const w = world({ agendas: [], types: [] });
    mockApi(settingsServer(w));
    renderApp('/settings/appointments');
    await userEvent.click(await screen.findByRole('button', { name: 'Nuevo tipo' }));
    const d = within(await screen.findByRole('dialog', { name: 'Nuevo tipo de cita' }));
    await userEvent.clear(d.getByLabelText('Duración mínima (min)'));
    await userEvent.type(d.getByLabelText('Duración mínima (min)'), '200');
    await userEvent.click(d.getByRole('button', { name: 'Crear tipo' }));
    expect(await d.findByText('Escribe el nombre del tipo')).toBeInTheDocument();
    expect(d.getByText('La mínima no puede ser mayor que la máxima')).toBeInTheDocument();
    expect(w.posts).toHaveLength(0);
  });

  it('editar un tipo manda el cambio y un error de variable del servidor se muestra con su motivo', async () => {
    const w = world();
    mockApi(settingsServer(w));
    renderApp('/settings/appointments');
    await userEvent.click(await screen.findByRole('button', { name: 'Editar el tipo Consulta' }));
    const d = within(await screen.findByRole('dialog', { name: 'Editar tipo de cita' }));
    await userEvent.clear(d.getByLabelText('Nombre'));
    await userEvent.type(d.getByLabelText('Nombre'), 'Consulta inicial');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.patches).toHaveLength(1));
    expect(w.patches[0]!.body).toMatchObject({ name: 'Consulta inicial' });
  });

  it('un VALIDATION_ERROR con motivo redactado por el servidor se muestra tal cual', async () => {
    const w = world();
    mockApi(settingsServer(w, { 'PATCH /appointment-types/ty1': () => ({ status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'x', request_id: 'r', details: [{ path: 'reminder_text', code: 'unknown_variable', message: 'La variable {{zzz}} no existe' }] } } }) }));
    renderApp('/settings/appointments');
    await userEvent.click(await screen.findByRole('button', { name: 'Editar el tipo Consulta' }));
    const d = within(await screen.findByRole('dialog', { name: 'Editar tipo de cita' }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('La variable {{zzz}} no existe')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------- «Agendar» con tipos y agendas

const conv = (): Conversation =>
  ({
    id: 'c1', status: 'working', unread_count: 0, last_message_at: NOW, last_inbound_at: NOW, assigned_at: NOW, closed_at: null, created_at: NOW,
    contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' }, owner: { id: 'u2', name: 'Luis Navas' }, participants: [], my_access: 'owner',
    queue: null, channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }, tags: [],
    last_message: { direction: 'in', kind: 'text', preview: 'Hola', status: 'received', at: NOW }, window: { open: true, expires_at: new Date(Date.now() + HOUR).toISOString() },
    can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false }, sla: null,
  }) as Conversation;
const TYPES: NonNullable<AppointmentOptions['types']> = [
  { id: 'ty1', name: 'Consulta', modality: 'in_person', duration_minutes: 30, default_agenda_id: null, confirmation_enabled: false, confirmation_text: null, reminder_offsets: [] },
  { id: 'ty2', name: 'Reunión virtual', modality: 'video', duration_minutes: 45, default_agenda_id: 'ag1', confirmation_enabled: true, confirmation_text: 'Hola, tu {{hecho}} es el {{fecha}}', reminder_offsets: [1440, 60] },
];
const OPTIONS: AppointmentOptions = {
  timezone: TZ,
  max_reminders: 3,
  window: { open: true, expires_at: new Date(Date.now() + 60 * HOUR).toISOString() },
  templates: [],
  blocked: null,
  calendar: { state: 'connected' },
  video: { available: true },
  confirmation: { default_text: 'Tu cita quedó agendada para {{fecha}} a las {{hora}}.', default_text_video: 'Tu cita quedó agendada para {{fecha}} a las {{hora}}. Enlace: {{enlace_videollamada}}', variables: ['fecha', 'hora', 'hecho', 'agenda', 'enlace_videollamada'] },
  types: TYPES,
  agendas: [{ id: 'ag1', name: 'Sala 1' }],
};
const CREATED: Appointment = { id: 'a1', contact: { id: 'k1', name: 'Ana Torres' }, conversation_id: 'c1', owner: { id: 'u2', name: 'Luis Navas' }, starts_at: new Date(Date.now() + 3 * HOUR).toISOString(), ends_at: new Date(Date.now() + 3.5 * HOUR).toISOString(), duration_minutes: 30, kind: 'Consulta', notes: null, status: 'scheduled', cancel_reason: null, created_at: NOW, reminders: [], reminder_offsets: [], reminder_template: null, can: { edit: true, cancel: true, complete: true } };

function bookingServer(options: AppointmentOptions, posts: unknown[]): Record<string, Handler> {
  return {
    ...authed(ME_ADVISOR),
    'GET /conversations': () => ({ body: { items: [conv()], next_cursor: null, counts: { working: 1, pending: 0, closed: 0, unread: 0 } } satisfies ConversationList }),
    'GET /conversations/options': () => ({ body: { queues: [], channels: [], owners: [], tags: [] } }),
    'GET /conversations/c1': () => ({ body: conv() }),
    'GET /conversations/c1/messages': () => ({ body: { items: [] as ChatMessage[], next_cursor: null } }),
    'GET /conversations/c1/scheduled': () => ({ body: { items: [] } }),
    'GET /appointments/options': () => ({ body: options }),
    'POST /appointments': (c) => { posts.push(c.body); return { status: 201, body: CREATED }; },
  };
}
const tomorrow = (): string => addDays(todayIn(TZ), 1);
const openDialog = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Agendar' }));
  return within(await screen.findByRole('dialog', { name: 'Agendar cita' }));
};
const fillWhen = async (d: ReturnType<typeof within>, date: string, time: string) => {
  const day = await d.findByLabelText('Día');
  await userEvent.clear(day);
  await userEvent.type(day, date);
  const hour = d.getByLabelText('Hora');
  await userEvent.clear(hour);
  await userEvent.type(hour, time);
};

describe('Agendar con tipos de cita y agendas (V28)', () => {
  it('el primer tipo viene elegido con sus valores; se manda type_id (sin texto libre) y la agenda personal como nula', async () => {
    const posts: unknown[] = [];
    mockApi(bookingServer(OPTIONS, posts));
    renderApp('/inbox/c1');
    const d = await openDialog();
    const select = (await d.findByLabelText('Tipo de cita')) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual(['Consulta', 'Reunión virtual']);
    expect(select.value).toBe('ty1');
    expect(d.queryByLabelText('Escribe el tipo de cita')).not.toBeInTheDocument();
    await fillWhen(d, tomorrow(), '10:30');
    await userEvent.click(d.getByRole('button', { name: 'Agendar' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ conversation_id: 'c1', starts_at: zonedToIso(tomorrow(), '10:30', TZ), duration_minutes: 30, type_id: 'ty1', agenda_id: null, reminders: [60], calendar_event: true });
  });

  it('elegir otro tipo propone su duración, agenda, recordatorios, videollamada y confirmación', async () => {
    const posts: unknown[] = [];
    mockApi(bookingServer(OPTIONS, posts));
    renderApp('/inbox/c1');
    const d = await openDialog();
    await userEvent.selectOptions(await d.findByLabelText('Tipo de cita'), 'Reunión virtual');
    expect((d.getByLabelText('Duración') as HTMLSelectElement).value).toBe('45');
    expect((d.getByLabelText('Agenda') as HTMLSelectElement).value).toBe('ag1');
    expect(d.getByText(/Elegidos: 1 día antes, 1 hora antes/)).toBeInTheDocument();
    expect(d.getByRole('switch', { name: /Videollamada/ })).toBeChecked();
    expect(d.getByLabelText('Mensaje')).toHaveValue('Hola, tu {{hecho}} es el {{fecha}}');
    await fillWhen(d, tomorrow(), '16:00');
    await userEvent.click(d.getByRole('button', { name: 'Agendar' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ type_id: 'ty2', agenda_id: 'ag1', duration_minutes: 45, reminders: [1440, 60], video_call: true, calendar_event: true, confirmation_text: 'Hola, tu {{hecho}} es el {{fecha}}' });
    expect(posts[0]).not.toHaveProperty('kind');
  });

  it('la persona puede dejar la cita en su agenda personal aunque el tipo proponga una agenda', async () => {
    const posts: unknown[] = [];
    mockApi(bookingServer(OPTIONS, posts));
    renderApp('/inbox/c1');
    const d = await openDialog();
    await userEvent.selectOptions(await d.findByLabelText('Tipo de cita'), 'Reunión virtual');
    await userEvent.selectOptions(d.getByLabelText('Agenda'), 'Agenda personal');
    await fillWhen(d, tomorrow(), '16:00');
    await userEvent.click(d.getByRole('button', { name: 'Agendar' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ type_id: 'ty2', agenda_id: null });
  });

  it('sin agendas compartidas no muestra el selector de agenda; sin tipos sigue la lista fija de siempre', async () => {
    const posts: unknown[] = [];
    mockApi(bookingServer({ ...OPTIONS, agendas: [] }, posts));
    const first = renderApp('/inbox/c1');
    const d = await openDialog();
    await d.findByLabelText('Tipo de cita');
    expect(d.queryByLabelText('Agenda')).not.toBeInTheDocument();
    first.unmount();
    resetWorld();
    mockApi(bookingServer({ ...OPTIONS, types: [], agendas: [] }, posts));
    renderApp('/inbox/c1');
    const legacy = await openDialog();
    const kind = (await legacy.findByLabelText('Tipo de cita')) as HTMLSelectElement;
    expect([...kind.options].map((o) => o.text)).toContain('Visita al local');
  });
});
