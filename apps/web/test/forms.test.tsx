import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMark } from '../src/features/forms/formDraft';
import type { FormCard, FormDetail, FormField, FormSubmission } from '../src/features/forms/useForms';
import { authed, err, ME_ADMIN, ME_ADVISOR, mockApi, renderApp, resetWorld, type Call, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const AT = '2026-10-27T15:00:00.000Z';
const FIELDS: FormField[] = [
  { id: 'x1', key: 'nombre', kind: 'text', label: 'Nombre', maps_to: 'name', required: true, options: null, placeholder: 'Tu nombre' },
  { id: 'x2', key: 'whatsapp', kind: 'phone', label: 'WhatsApp', maps_to: 'phone', required: true, options: null, placeholder: null },
  { id: 'x3', key: 'correo', kind: 'email', label: 'Correo', maps_to: 'email', required: false, options: null, placeholder: null },
];
const detail = (over: Partial<FormDetail> = {}): FormDetail => ({
  id: 'f1', name: 'Landing de cursos', description: null, status: 'draft', field_count: 3, submissions: 0, last_submission_at: null, public_token: '8a1d2e3f-0000-4000-8000-000000000001', created_at: AT,
  queue_id: null, pipeline_id: null, stage_id: null, extra_tag_id: null, mark_lead: false, mark_registration: false, consent_text: 'Acepto que me contacten por WhatsApp y por teléfono para atender mi solicitud.', thanks_message: '¡Gracias! Recibimos tus datos y te contactaremos en breve.', redirect_url: null,
  allowed_domains: [], phone_prefix: '+593', follow_up: { task: true, channel_id: null, template_id: null, params: {}, text: null, ai: false }, owner_id: null, design: { button_color: '#6a44f2', button_shape: 'rounded', button_text: 'Enviar' }, booking: { type_id: null, agenda_id: null, order: 'form_first', channel_id: null, template_id: null, params: {}, days: null }, disqualified_message: '¡Gracias! Por ahora no podemos agendarte.', heading: null, intro: null, fields: FIELDS, missing: [], ...over,
});
const card = (d: FormDetail): FormCard => ({ id: d.id, name: d.name, description: d.description, status: d.status, field_count: d.fields.length, submissions: d.submissions, last_submission_at: d.last_submission_at, public_token: d.public_token, created_at: d.created_at });

interface World { form: FormDetail | null; calls: Record<string, Call[]>; submissions: FormSubmission[]; fail?: Record<string, () => ReturnType<Handler>> }
const world = (over: Partial<World> = {}): World => ({ form: detail(), calls: {}, submissions: [], ...over });
const rec = (w: World, k: string, c: Call): void => { (w.calls[k] ??= []).push(c); };

function server(w: World, me = ME_ADMIN): Record<string, Handler> {
  const guard = (k: string, h: Handler): Handler => (c) => { rec(w, k, c); return w.fail?.[k]?.() ?? h(c); };
  return {
    ...authed(me),
    'GET /custom-fields': () => ({ body: { items: [{ id: 'cf1', entity: 'contact', name: 'Ciudad', key: 'ciudad', type: 'text', options: null, required: false, show_in_form: true, position: 0, archived_at: null, created_at: AT }], access: { manage: me.role === 'client_admin' } } }),
    'GET /queues': () => ({ body: { items: [{ id: 'q1', name: 'Captación' }, { id: 'q2', name: 'Soporte' }], access: { manage: true } } as never }),
    'GET /pipelines': () => ({ body: { items: [{ id: 'p1', name: 'Ventas', position: 0, appointment_stage_id: null, opportunity_count: 0, stages: [{ id: 's1', name: 'Nuevo lead', position: 0, kind: 'open', is_hidden: false, color: 'violet', opportunity_count: 0 }, { id: 's2', name: 'Ganada', position: 1, kind: 'won', is_hidden: false, color: 'green', opportunity_count: 0 }] }], access: { manage: true, write: true, view_all: true } } as never }),
    'GET /channels': () => ({ body: { items: [{ id: 'c1', provider: 'meta_cloud', is_official: true, name: 'WhatsApp Norte', status: 'active' }, { id: 'c2', provider: 'meta_cloud', is_official: true, name: 'Apagada', status: 'disabled' }], access: { manage: true } } as never }),
    'GET /channels/c1/templates': () => ({
      body: {
        items: [
          { id: 'tp1', channel_id: 'c1', name: 'seguimiento_nombrado', language: 'es', category: 'utility', status: 'approved', parameter_format: 'named', header: null, body: 'Hola {{nombre}}, ¿pudiste revisar la propuesta de {{servicio}}?', footer: null, buttons: [], variables: [{ id: 'body:nombre', part: 'body', key: 'nombre', buttonIndex: null, example: 'Ana' }, { id: 'body:servicio', part: 'body', key: 'servicio', buttonIndex: null, example: null }], sendable: true, unsupported_reason: null, rejected_reason: null, synced_at: AT },
          { id: 'tp2', channel_id: 'c1', name: 'bienvenida', language: 'es', category: 'utility', status: 'approved', parameter_format: 'positional', header: null, body: 'Hola, gracias por escribirnos.', footer: null, buttons: [], variables: [], sendable: true, unsupported_reason: null, rejected_reason: null, synced_at: AT },
          { id: 'tp3', channel_id: 'c1', name: 'en_revision', language: 'es', category: 'utility', status: 'pending', parameter_format: 'positional', header: null, body: 'Tu pedido {{1}}', footer: null, buttons: [], variables: [{ id: 'body:1', part: 'body', key: '1', buttonIndex: null, example: null }], sendable: false, unsupported_reason: 'Meta todavía la está revisando', rejected_reason: null, synced_at: AT },
        ],
        synced_at: AT,
        sync_error: null,
      },
    }),
    'GET /forms/options': guard('options', () => ({ body: {
      google_connected: false,
      timezone: 'America/Guayaquil',
      advisors: [{ id: 'u1', name: 'Ana Pérez' }, { id: 'u2', name: 'Luis Navas' }],
      channels: [
        { id: 'c1', name: 'WhatsApp Norte', kind: 'official', agent: { id: 'a1', name: 'Sofía', sequence: 'needs_template' } },
        { id: 'c3', name: 'Ventas QR', kind: 'qr', agent: { id: 'a2', name: 'Mateo', sequence: 'ready' } },
        { id: 'c4', name: 'Sin agente', kind: 'qr', agent: null },
      ],
    } })),
    'GET /tags': () => ({ body: { items: [{ id: 't0', name: 'Lead', color: '#6a44f2', system_key: 'lead', is_system: true }, { id: 't1', name: 'Curso de uñas', color: '#aa3366', system_key: null, is_system: false }], access: { manage: true } } }),
    'GET /forms': guard('list', () => ({ body: { items: w.form ? [card(w.form)] : [], limits: { max_forms: 50 } } })),
    'POST /forms': guard('create', (c) => {
      w.form = detail({ name: (c.body as { name: string }).name });
      return { status: 201, body: w.form };
    }),
    'GET /forms/f1': guard('get', () => (w.form ? { body: w.form } : err(404, 'NOT_FOUND', 'x'))),
    'PATCH /forms/f1': guard('patch', (c) => {
      const p = c.body as Record<string, unknown>;
      w.form = { ...w.form!, ...(p as Partial<FormDetail>) };
      return { body: w.form };
    }),
    'PUT /forms/f1/fields': guard('fields', (c) => {
      const f = (c.body as { fields: FormField[] }).fields;
      w.form = { ...w.form!, field_count: f.length, fields: f.map((x, i) => ({ ...x, id: `n${i}`, key: x.key ?? `k${i}` })) };
      return { body: w.form };
    }),
    'POST /forms/f1/publish': guard('publish', () => {
      w.form = { ...w.form!, status: 'published', missing: [] };
      return { body: w.form };
    }),
    'POST /forms/f1/pause': guard('pause', () => {
      w.form = { ...w.form!, status: 'paused' };
      return { body: w.form };
    }),
    'DELETE /forms/f1': guard('remove', () => {
      w.form = null;
      return { body: { id: 'f1', deleted: true } };
    }),
    'GET /forms/f1/submissions': guard('subs', () => ({ body: { items: w.submissions, next_cursor: null } })),
  };
}
const open = async (step?: string) => {
  renderApp('/forms/f1');
  await screen.findByRole('heading', { level: 1, name: 'Landing de cursos' });
  if (step) await goStep(step);
  return screen;
};
const goStep = (name: string) => userEvent.click(screen.getByRole('tab', { name }));
const saveAll = () => userEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
const fieldRows = () => within(screen.getByRole('list', { name: 'Campos del formulario' })).getAllByRole('listitem');
const labels = () => fieldRows().map((r) => within(r).getByRole('button', { name: /^Editar / }).getAttribute('aria-label'));

describe('Formularios · menú y lista', () => {
  it('el administrador ve «Formularios» en «Captación» y lleva a /forms; el asesor no lo ve', async () => {
    mockApi(server(world()));
    renderApp('/forms');
    const nav = await screen.findByRole('navigation', { name: 'Secciones' });
    expect(await within(nav).findByRole('link', { name: 'Formularios' })).toHaveAttribute('href', '/forms');
    expect(within(nav).getByText('Captación')).toBeInTheDocument();
  });

  it('un asesor no tiene el enlace en el menú', async () => {
    mockApi(server(world(), ME_ADVISOR));
    renderApp('/');
    await screen.findByRole('navigation', { name: 'Secciones' });
    expect(screen.queryByRole('link', { name: 'Formularios' })).not.toBeInTheDocument();
  });

  it('lista los formularios con su estado y cifras; sin formularios invita a crear el primero', async () => {
    const w = world({ form: detail({ status: 'published', submissions: 3, last_submission_at: AT }) });
    mockApi(server(w));
    renderApp('/forms');
    const row = within(await screen.findByRole('link', { name: 'Abrir el formulario Landing de cursos' }));
    expect(row.getByText('Publicado')).toBeInTheDocument();
    expect(row.getByText(/3 campos · 3 envíos/)).toBeInTheDocument();
  });

  it('sin formularios dice cómo empezar y «Nuevo formulario» crea y abre el formulario', async () => {
    const w = world({ form: null });
    mockApi(server(w));
    renderApp('/forms');
    expect(await screen.findByText(/Aún no tienes formularios/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Nuevo formulario' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Nuevo formulario' }));
    await userEvent.click(dlg.getByRole('button', { name: 'Crear formulario' }));
    expect(await dlg.findByText('Escribe el nombre del formulario.')).toBeInTheDocument();
    await userEvent.type(dlg.getByLabelText(/Nombre/), 'Landing de cursos');
    await userEvent.click(dlg.getByRole('button', { name: 'Crear formulario' }));
    await waitFor(() => expect(w.calls['create']![0]!.body).toEqual({ name: 'Landing de cursos' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Landing de cursos' })).toBeInTheDocument(); // abre el editor
  });

  it('un nombre repetido muestra el motivo del servidor', async () => {
    const w = world({ form: null, fail: { create: () => err(409, 'FORM_EXISTS', 'Ya tienes un formulario con ese nombre') } });
    mockApi(server(w));
    renderApp('/forms');
    await userEvent.click(await screen.findByRole('button', { name: 'Nuevo formulario' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Nuevo formulario' }));
    await userEvent.type(dlg.getByLabelText(/Nombre/), 'Repetido');
    await userEvent.click(dlg.getByRole('button', { name: 'Crear formulario' }));
    expect(await dlg.findByText(/Ya tienes un formulario con ese nombre/)).toBeInTheDocument();
  });
});

describe('Formularios · campos', () => {
  it('el nombre y el WhatsApp son fijos: no se quitan ni se cambia su tipo o su destino', async () => {
    mockApi(server(world()));
    const d = await open();
    expect(d.queryByRole('button', { name: 'Quitar «Nombre»' })).not.toBeInTheDocument();
    expect(d.queryByRole('button', { name: 'Quitar «WhatsApp»' })).not.toBeInTheDocument();
    expect(d.getByRole('button', { name: 'Quitar «Correo»' })).toBeEnabled();
    await userEvent.click(d.getByRole('button', { name: 'Editar «Nombre»' }));
    expect(d.getByLabelText('Tipo')).toBeDisabled();
    expect(d.getByLabelText('Se guarda en')).toBeDisabled();
    expect(d.getByLabelText('Obligatorio')).toBeDisabled();
  });

  it('los botones rápidos agregan cada tipo de campo; el segundo correo y el teléfono extra quedan solo en el envío', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open();
    const add = within(d.getByRole('region', { name: 'Agregar un campo' }));
    for (const b of ['Texto corto', 'Texto largo', 'Correo', 'Teléfono', 'Selección', 'Casilla', 'Fecha']) await userEvent.click(add.getByRole('button', { name: b }));
    expect(fieldRows()).toHaveLength(10);
    await saveAll();
    await waitFor(() => expect(w.calls['fields']).toHaveLength(1));
    const sent = (w.calls['fields']![0]!.body as { fields: Array<Record<string, unknown>> }).fields.slice(3);
    expect(sent.map((f) => [f['kind'], f['maps_to'], f['options']])).toEqual([
      ['text', 'note', null], ['long_text', 'note', null], ['email', 'note', null], ['phone', 'note', null], ['select', 'note', ['Opción 1', 'Opción 2']], ['checkbox', 'note', null], ['date', 'note', null],
    ]);
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    expect(d.getByText('Todo guardado')).toBeInTheDocument();
    // Un segundo guardado de lo ya guardado no manda nada: los campos nuevos adoptaron la clave del servidor
    expect(d.getByRole('button', { name: 'Guardar cambios' })).toBeDisabled();
  });

  it('editar, ordenar con las flechas del asa y quitar; guardar manda todos con sus claves (los nuevos sin clave) y el campo personalizado elegido', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open();
    await userEvent.click(within(d.getByRole('region', { name: 'Agregar un campo' })).getByRole('button', { name: 'Texto corto' }));
    const label = d.getByLabelText('Etiqueta'); // el recién agregado se abre solo
    await userEvent.clear(label);
    await userEvent.type(label, 'Tu ciudad');
    await userEvent.selectOptions(d.getByLabelText('Se guarda en'), 'custom:ciudad');
    await userEvent.click(d.getByLabelText('Obligatorio'));
    d.getByRole('button', { name: /^Mover «Tu ciudad»/ }).focus();
    await userEvent.keyboard('{ArrowUp}');
    await waitFor(() => expect(d.getByRole('button', { name: /^Mover «Tu ciudad»/ })).toHaveFocus());
    await userEvent.keyboard('{ArrowUp}');
    expect(d.getByText('«Tu ciudad» quedó en la posición 2 de 4.')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Quitar «Correo»' }));
    expect(labels()).toEqual(['Editar «Nombre»', 'Editar «Tu ciudad»', 'Editar «WhatsApp»']);
    await saveAll();
    await waitFor(() => expect(w.calls['fields']).toHaveLength(1));
    const sent = (w.calls['fields']![0]!.body as { fields: Array<Record<string, unknown>> }).fields;
    expect(sent[0]).toMatchObject({ key: 'nombre', kind: 'text', maps_to: 'name', required: true });
    expect(sent[1]).toMatchObject({ label: 'Tu ciudad', kind: 'text', maps_to: 'custom:ciudad', required: true, options: null, placeholder: null });
    expect(sent[1]).not.toHaveProperty('key');
    expect(w.calls['patch']).toBeUndefined(); // solo cambiaron los campos
  });

  it('arrastrar por el asa cambia el orden al cruzar la mitad del vecino', async () => {
    mockApi(server(world()));
    const d = await open();
    // jsdom no calcula posiciones: cada fila mide 50 px en el orden en que está
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const i = [...(this.parentElement?.children ?? [])].indexOf(this);
      return { top: i * 50, height: 50, bottom: i * 50 + 50, left: 0, right: 100, width: 100, x: 0, y: i * 50, toJSON: () => ({}) } as DOMRect;
    });
    const pointer = (type: string, y: number): Event => Object.assign(new MouseEvent(type, { bubbles: true, clientY: y, button: 0 }), { pointerId: 1 });
    act(() => { d.getByRole('button', { name: /^Mover «Nombre»/ }).dispatchEvent(pointer('pointerdown', 25)); });
    act(() => { window.dispatchEvent(pointer('pointermove', 60)); });
    expect(labels()[0]).toBe('Editar «Nombre»'); // todavía no cruza la mitad
    act(() => { window.dispatchEvent(pointer('pointermove', 80)); });
    expect(labels()).toEqual(['Editar «WhatsApp»', 'Editar «Nombre»', 'Editar «Correo»']);
    act(() => { window.dispatchEvent(pointer('pointerup', 80)); });
    act(() => { window.dispatchEvent(pointer('pointermove', 140)); });
    expect(labels()[1]).toBe('Editar «Nombre»'); // al soltar ya no se mueve
    vi.restoreAllMocks();
  });

  it('una selección pide sus opciones (una por línea), las manda limpias y puede mostrarse como opciones a la vista', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open();
    await userEvent.click(within(d.getByRole('region', { name: 'Agregar un campo' })).getByRole('button', { name: 'Selección' }));
    await userEvent.clear(d.getByLabelText('Opciones'));
    await saveAll();
    expect(await d.findByText('«Elige una opción» necesita al menos una opción.')).toBeInTheDocument();
    expect(w.calls['fields']).toBeUndefined();
    await userEvent.type(d.getByLabelText('Opciones'), 'Uñas{enter}{enter}Pestañas');
    await userEvent.selectOptions(d.getByLabelText('Tipo'), 'radio');
    await saveAll();
    await waitFor(() => expect(w.calls['fields']).toHaveLength(1));
    expect((w.calls['fields']![0]!.body as { fields: Array<{ kind: string; options: string[] | null }> }).fields[3]).toMatchObject({ kind: 'radio', options: ['Uñas', 'Pestañas'] });
  });

  it('solo ofrece los datos del contacto que encajan con el tipo; cambiar el tipo suelta el que ya no encaja', async () => {
    mockApi(server(world()));
    const d = await open();
    const add = within(d.getByRole('region', { name: 'Agregar un campo' }));
    await userEvent.click(add.getByRole('button', { name: 'Casilla' }));
    expect(within(d.getByLabelText('Se guarda en')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Solo guardar en el envío']); // «Ciudad» es de texto
    await userEvent.click(add.getByRole('button', { name: 'Texto corto' }));
    await userEvent.selectOptions(d.getByLabelText('Se guarda en'), 'custom:ciudad');
    await userEvent.selectOptions(d.getByLabelText('Tipo'), 'date');
    expect(d.getByLabelText('Se guarda en')).toHaveValue('note');
  });

  it('un error del servidor al guardar se muestra y lo escrito no se pierde', async () => {
    const w = world({ fail: { fields: () => err(400, 'VALIDATION_ERROR', 'Los datos enviados no son válidos', { body: { error: { code: 'VALIDATION_ERROR', message: 'x', request_id: 'r1', details: [{ path: 'fields', code: 'needs_phone', message: 'Falta el campo del teléfono (o hay más de uno)' }] } } }) } });
    mockApi(server(w));
    const d = await open();
    await userEvent.click(d.getByRole('button', { name: 'Quitar «Correo»' }));
    await saveAll();
    expect(await d.findByText('Falta el campo del teléfono (o hay más de uno)')).toBeInTheDocument();
    expect(d.getByText('Cambios sin guardar')).toBeInTheDocument();
    expect(fieldRows()).toHaveLength(2);
  });

  it('salir con cambios sin guardar pregunta; sin cambios sale directo', async () => {
    mockApi(server(world()));
    const d = await open();
    await userEvent.type(d.getByLabelText(/Nombre del formulario/), ' 2');
    await userEvent.click(d.getByRole('button', { name: 'Volver a Formularios' }));
    const ask = within(d.getByRole('alertdialog', { name: 'Cambios sin guardar' }));
    await userEvent.click(ask.getByRole('button', { name: 'Seguir editando' }));
    expect(d.getByLabelText(/Nombre del formulario/)).toHaveValue('Landing de cursos 2');
    await userEvent.click(d.getByRole('button', { name: 'Volver a Formularios' }));
    await userEvent.click(d.getByRole('button', { name: 'Salir sin guardar' }));
    expect(await d.findByRole('heading', { level: 1, name: 'Formularios' })).toBeInTheDocument();
  });

  it('un consentimiento corto no se guarda', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open();
    await userEvent.clear(d.getByLabelText(/Texto del consentimiento/));
    await userEvent.type(d.getByLabelText(/Texto del consentimiento/), 'corto');
    await saveAll();
    expect(await d.findByText(/al menos 10 caracteres/)).toBeInTheDocument();
    expect(w.calls['patch']).toBeUndefined();
  });
});

describe('Formularios · pasos', () => {
  it('son seis pasos; las flechas y «Siguiente» los recorren', async () => {
    mockApi(server(world()));
    const d = await open();
    expect(d.getAllByRole('tab').map((t) => t.textContent)).toEqual(['1Campos', '2Destino', '3Agenda', '4Seguimiento', '5Diseño', '6Publicación']);
    d.getByRole('tab', { name: 'Campos' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(d.getByRole('tab', { name: 'Destino' })).toHaveFocus();
    expect(d.getByRole('tab', { name: 'Destino' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(d.getByRole('button', { name: 'Siguiente: Agenda' }));
    expect(d.getByRole('tab', { name: 'Agenda' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('Formularios · destino', () => {
  it('guarda asesor, departamento, pipeline, etapa abierta y etiqueta en una sola petición', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Destino');
    await userEvent.selectOptions(await d.findByLabelText('Asesor'), 'u2');
    await userEvent.selectOptions(d.getByLabelText('Departamento'), 'q1');
    expect(d.getByLabelText('Etapa')).toBeDisabled();
    await userEvent.selectOptions(d.getByLabelText('Pipeline'), 'p1');
    expect(within(d.getByLabelText('Etapa')).queryByRole('option', { name: 'Ganada' })).not.toBeInTheDocument();
    await userEvent.selectOptions(d.getByLabelText('Etapa'), 's1');
    await userEvent.selectOptions(d.getByLabelText('Etiqueta adicional'), 't1');
    expect(within(d.getByLabelText('Etiqueta adicional')).queryByRole('option', { name: 'Lead' })).not.toBeInTheDocument();
    await saveAll();
    await waitFor(() => expect(w.calls['patch']).toHaveLength(1));
    expect(w.calls['patch']![0]!.body).toEqual({ owner_id: 'u2', queue_id: 'q1', pipeline_id: 'p1', stage_id: 's1', extra_tag_id: 't1' });
    expect(w.calls['fields']).toBeUndefined();
  });

  it('«Marcar como Lead al enviar» nace apagado, explica qué pasa y se guarda solo', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Destino');
    const box = d.getByLabelText('Marcar como Lead al enviar');
    expect(box).not.toBeChecked();
    expect(d.getByText(/Nadie queda como Lead solo por enviar/)).toBeInTheDocument();
    await userEvent.click(box);
    expect(d.getByText(/Todos los que envían reciben la etiqueta/)).toBeInTheDocument();
    await saveAll();
    await waitFor(() => expect(w.calls['patch']).toHaveLength(1));
    expect(w.calls['patch']![0]!.body).toEqual({ mark_lead: true });
  });

  it('avisa si el asesor elegido ya no puede recibir leads', async () => {
    mockApi(server(world({ form: detail({ owner_id: 'u9' }) })));
    const d = await open('Destino');
    expect(await d.findByText(/Esa persona ya no puede recibir leads/)).toBeInTheDocument();
    expect(d.getByLabelText('Asesor')).toHaveValue('u9');
  });

  it('el motivo del servidor se muestra', async () => {
    const w = world({ fail: { patch: () => err(400, 'VALIDATION_ERROR', 'El departamento no existe') } });
    mockApi(server(w));
    const d = await open('Destino');
    await d.findByRole('option', { name: 'Captación' });
    await userEvent.selectOptions(d.getByLabelText('Departamento'), 'q1');
    await saveAll();
    expect(await d.findByRole('alert')).toBeInTheDocument();
  });
});

describe('Formularios · seguimiento', () => {
  it('la tarea para el responsable se activa o apaga y se guarda sola', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Seguimiento');
    const task = d.getByLabelText(/Crear una tarea para el responsable del lead/);
    expect(task).toBeChecked();
    await userEvent.click(task);
    await saveAll();
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ follow_up_task: false }));
  });

  it('por la conexión oficial elige plantilla (solo enviables) y pide el valor de cada variable; el agente avisa si no podrá insistir', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Seguimiento');
    await d.findByRole('option', { name: 'WhatsApp Norte' });
    await userEvent.selectOptions(d.getByLabelText('Conexión'), 'c1');
    await saveAll();
    expect(await d.findByText(/Elige una plantilla o escribe el primer mensaje/)).toBeInTheDocument();
    const tpl = await d.findByLabelText('Plantilla');
    await waitFor(() => expect(within(tpl).getByRole('option', { name: 'seguimiento_nombrado (es)' })).toBeInTheDocument());
    expect(within(tpl).queryByRole('option', { name: /en_revision/ })).not.toBeInTheDocument(); // pendiente de aprobación
    await userEvent.selectOptions(tpl, 'tp1');
    expect(d.getByLabelText('Variable «nombre»')).toHaveValue('{{primer_nombre}}'); // sugerencia para la primera
    await saveAll();
    expect(await d.findByText('Escribe un valor para cada variable de la plantilla.')).toBeInTheDocument();
    expect(w.calls['patch']).toBeUndefined();
    await userEvent.click(d.getByLabelText('Variable «servicio»'));
    await userEvent.paste('cursos de {{formulario}}'); // pegar: «{» tecleado sería una tecla especial
    await userEvent.click(d.getByLabelText(/Que el agente de IA le insista/));
    expect(d.getByText(/no tiene ninguna plantilla en sus pasos/)).toBeInTheDocument();
    await saveAll();
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ follow_up_channel_id: 'c1', follow_up_template_id: 'tp1', follow_up_params: { 'body:nombre': '{{primer_nombre}}', 'body:servicio': 'cursos de {{formulario}}' }, follow_up_text: null, follow_up_ai: true }));
  });

  it('por QR el primer mensaje es texto libre y el agente queda listo; sin agente no se puede activar', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Seguimiento');
    await d.findByRole('option', { name: 'Ventas QR (QR)' });
    await userEvent.selectOptions(d.getByLabelText('Conexión'), 'c4');
    expect(d.getByLabelText(/Que el agente de IA le insista/)).toBeDisabled();
    await userEvent.selectOptions(d.getByLabelText('Conexión'), 'c3');
    expect(d.queryByLabelText('Plantilla')).not.toBeInTheDocument();
    await userEvent.clear(d.getByLabelText('Mensaje'));
    await userEvent.type(d.getByLabelText('Mensaje'), 'Hola, ya te escribimos');
    await userEvent.click(d.getByLabelText(/Que el agente de IA le insista/));
    expect(d.getByText(/«Mateo» sigue los pasos/)).toBeInTheDocument();
    await saveAll();
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ follow_up_channel_id: 'c3', follow_up_template_id: null, follow_up_params: {}, follow_up_text: 'Hola, ya te escribimos', follow_up_ai: true }));
  });

  it('volver a «Sin mensaje» manda todo el primer mensaje en nulo', async () => {
    const w = world({ form: detail({ follow_up: { task: true, channel_id: 'c1', template_id: 'tp2', params: {}, text: null, ai: true } }) });
    mockApi(server(w));
    const d = await open('Seguimiento');
    expect(await d.findByText('Esta plantilla no lleva variables.')).toBeInTheDocument();
    await userEvent.selectOptions(d.getByLabelText('Conexión'), '');
    await saveAll();
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ follow_up_channel_id: null, follow_up_template_id: null, follow_up_params: {}, follow_up_text: null, follow_up_ai: false }));
  });
});

describe('Formularios · diseño y vista previa', () => {
  it('color de la paleta o por código, forma y texto del botón; un código inválido no se guarda', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Diseño');
    await userEvent.click(d.getByRole('radio', { name: 'Color #1f9d55' }));
    expect(d.getByLabelText('Código del color')).toHaveValue('#1f9d55');
    await userEvent.click(d.getByRole('radio', { name: 'Píldora' }));
    await userEvent.clear(d.getByLabelText(/Texto del botón/));
    await userEvent.type(d.getByLabelText(/Texto del botón/), 'Quiero mi cupo');
    await userEvent.clear(d.getByLabelText('Código del color'));
    await userEvent.type(d.getByLabelText('Código del color'), '#12');
    await saveAll();
    expect(await d.findByText('El color del botón debe tener la forma #6a44f2.')).toBeInTheDocument();
    expect(w.calls['patch']).toBeUndefined();
    await userEvent.type(d.getByLabelText('Código del color'), 'ABcd');
    await saveAll();
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ button_color: '#12abcd', button_shape: 'pill', button_text: 'Quiero mi cupo' }));
  });

  it('la vista previa recibe el borrador apenas está lista y otra vez con cada cambio, sin guardar nada', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Diseño');
    const frame = d.getByTitle<HTMLIFrameElement>('Vista previa del formulario');
    expect(frame).toHaveAttribute('src', '/v1/embed/preview');
    const post = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => undefined);
    const ready = (origin: string, source: Window | null) => act(() => { window.dispatchEvent(new MessageEvent('message', { data: { type: 'salesmart:preview-ready' }, origin, source })); });
    ready('https://otro.test', frame.contentWindow);
    ready(window.location.origin, window);
    expect(post).not.toHaveBeenCalled(); // solo se le habla a nuestro propio marco
    ready(window.location.origin, frame.contentWindow);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'salesmart:preview', form: expect.objectContaining({ design: { button_color: '#6a44f2', button_shape: 'rounded', button_text: 'Enviar' } }) as unknown }), window.location.origin);
    await userEvent.click(d.getByRole('radio', { name: 'Cuadrado' }));
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ form: expect.objectContaining({ design: { button_color: '#6a44f2', button_shape: 'square', button_text: 'Enviar' } }) as unknown }), window.location.origin);
    await goStep('Campos');
    await userEvent.click(d.getByRole('button', { name: 'Quitar «Correo»' }));
    const last = post.mock.lastCall![0] as { form: { fields: Array<{ label: string }> } };
    expect(last.form.fields.map((f) => f.label)).toEqual(['Nombre', 'WhatsApp']);
    expect(w.calls['patch']).toBeUndefined();
  });

  it('guarda el agradecimiento y la redirección', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Diseño');
    await userEvent.type(d.getByLabelText(/Redirigir/), 'https://landing.test/gracias');
    await userEvent.clear(d.getByLabelText(/Mensaje de agradecimiento/));
    await saveAll();
    expect(await d.findByText('Escribe el mensaje de agradecimiento.')).toBeInTheDocument();
    await userEvent.type(d.getByLabelText(/Mensaje de agradecimiento/), '¡Listo!');
    await saveAll();
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ redirect_url: 'https://landing.test/gracias', thanks_message: '¡Listo!' }));
  });
});

describe('Formularios · publicación', () => {
  it('publicar guarda primero lo pendiente y luego publica; se puede pausar', async () => {
    const w = world();
    const api = mockApi(server(w));
    const d = await open('Publicación');
    expect(d.getByText('No recibe envíos.')).toBeInTheDocument();
    await userEvent.type(d.getByLabelText(/Dominios de tu página/), 'landing.test{enter}*.promo.test{enter}');
    await userEvent.click(d.getByRole('button', { name: 'Publicar' }));
    await waitFor(() => expect(w.calls['publish']).toHaveLength(1));
    expect(w.calls['patch']![0]!.body).toEqual({ allowed_domains: ['landing.test', '*.promo.test'] });
    const order = api.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`).filter((x) => x.includes('/forms'));
    expect(order).toEqual(['PATCH /forms/f1', 'POST /forms/f1/publish']);
    expect(await d.findByText('Recibe envíos.')).toBeInTheDocument();
    expect(d.queryByRole('button', { name: 'Publicar' })).not.toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Pausar' }));
    await waitFor(() => expect(w.calls['pause']).toHaveLength(1));
    expect(await d.findByText('No recibe envíos.')).toBeInTheDocument();
  });

  it('si algo no se puede guardar, no publica', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Diseño');
    await userEvent.clear(d.getByLabelText(/Texto del botón/));
    await userEvent.click(d.getByRole('button', { name: 'Publicar' }));
    expect(await d.findByText('Escribe el texto del botón.')).toBeInTheDocument();
    expect(w.calls['publish']).toBeUndefined();
  });

  it('si el servidor no deja publicar (formulario incompleto) muestra el motivo', async () => {
    const w = world({ form: detail({ missing: ['agrega al menos un campo'] }), fail: { publish: () => err(409, 'FORM_INCOMPLETE', 'Antes de publicar: agrega al menos un campo') } });
    mockApi(server(w));
    const d = await open('Publicación');
    expect(d.getByText('Para publicarlo: agrega al menos un campo.')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Publicar formulario' }));
    expect(await d.findByText(/Antes de publicar: agrega al menos un campo/)).toBeInTheDocument();
  });

  it('muestra el enlace público, el código para incrustar, el iframe y el del Pixel, con el token del formulario; sin dominios avisa que el código no funcionará', async () => {
    mockApi(server(world({ form: detail({ status: 'published', mark_lead: true }) })));
    const d = await open('Publicación');
    const token = '8a1d2e3f-0000-4000-8000-000000000001';
    const page = `${window.location.origin}/v1/public/forms/${token}/page`;
    expect(d.getByLabelText('Enlace público del formulario')).toHaveValue(page);
    expect(d.getByRole('link', { name: 'Abrir el formulario' })).toHaveAttribute('href', page);
    const code = within(d.getByRole('region', { name: 'Código para tu página' }));
    expect(code.getByText(/escribe antes su dominio/)).toBeInTheDocument();
    expect(code.getByLabelText('Código para incrustar (recomendado)')).toHaveTextContent(`<script src="${window.location.origin}/v1/embed/v1.js" data-form="${token}" async></script>`);
    expect(code.getByLabelText('Código de iframe')).toHaveTextContent(`<iframe src="${page}"`);
    expect(code.getByLabelText('Para medir con el Pixel de Meta (opcional)')).toHaveTextContent("fbq('track', 'Lead', {}, { eventID: e.detail.event_id })");
    expect(code.getByRole('button', { name: 'Copiar Código para incrustar (recomendado)' })).toBeInTheDocument();
  });

  it('si el formulario no marca «Lead», no ofrece el código del Pixel y explica cuándo sale el Lead', async () => {
    mockApi(server(world({ form: detail({ status: 'published' }) })));
    const d = await open('Publicación');
    expect(d.queryByLabelText('Para medir con el Pixel de Meta (opcional)')).toBeNull();
    expect(d.getByText(/no marca «Lead» al enviar/)).toBeInTheDocument();
  });

  it('borrar pide confirmación; «No» la cancela y «Sí, borrar» lo borra y vuelve a la lista', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Publicación');
    await userEvent.click(d.getByRole('button', { name: 'Borrar formulario' }));
    await userEvent.click(d.getByRole('button', { name: 'No' }));
    expect(w.calls['remove']).toBeUndefined();
    await userEvent.click(d.getByRole('button', { name: 'Borrar formulario' }));
    await userEvent.click(d.getByRole('button', { name: 'Sí, borrar' }));
    await waitFor(() => expect(w.calls['remove']).toHaveLength(1));
    expect(await d.findByRole('heading', { level: 1, name: 'Formularios' })).toBeInTheDocument();
  });
});

describe('Formularios · envíos', () => {
  it('lista lo recibido con su contacto, lo que contestó, la página y la campaña', async () => {
    const w = world({ submissions: [
      { id: 'e1', at: AT, contact: { id: 'k1', name: 'Lucía Paredes' }, contact_created: true, source_url: 'https://landing.test/oferta', utm: { utm_source: 'facebook', utm_campaign: 'octubre' }, values: { correo: 'lucia@x.test', novedades: true, nacimiento: '1990-05-31' } },
      { id: 'e2', at: AT, contact: { id: 'k2', name: 'Ana Díaz' }, contact_created: false, source_url: null, utm: {}, values: {} },
    ] });
    mockApi(server(w));
    const d = await open();
    await userEvent.click(d.getByRole('button', { name: /^Envíos/ }));
    const list = within(await d.findByRole('list', { name: 'Envíos recibidos' }));
    const first = within(list.getAllByRole('listitem')[0]!);
    expect(first.getByText('Contacto nuevo')).toBeInTheDocument();
    expect(first.getByText('Correo')).toBeInTheDocument(); // la etiqueta del campo, no su clave
    expect(first.getByText('lucia@x.test')).toBeInTheDocument();
    expect(first.getByText('Sí')).toBeInTheDocument();
    expect(first.getByText('31/05/1990')).toBeInTheDocument();
    expect(first.getByText(/Desde https:\/\/landing.test\/oferta/)).toBeInTheDocument();
    expect(first.getByText(/utm_source: facebook · utm_campaign: octubre/)).toBeInTheDocument();
    expect(within(list.getAllByRole('listitem')[1]!).getByText('Ya existía')).toBeInTheDocument();
  });

  it('sin envíos muestra «Todavía no hay envíos» y volver al editor conserva el borrador', async () => {
    mockApi(server(world()));
    const d = await open();
    await userEvent.click(d.getByRole('button', { name: 'Quitar «Correo»' }));
    await userEvent.click(d.getByRole('button', { name: 'Envíos (0)' }));
    expect(await d.findByText('Todavía no hay envíos.')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Volver al editor' }));
    expect(fieldRows()).toHaveLength(2);
  });
});

describe('Formularios · agenda (ADR-104)', () => {
  const TYPE = { id: 'ty1', name: 'Diagnóstico', fact_name: null, modality: 'video', location: null, default_agenda_id: null, duration_minutes: 30, duration_min_minutes: 15, duration_max_minutes: 60, min_notice_minutes: 120, horizon_days: 30, max_active_per_contact: 1, confirmation_enabled: true, confirmation_text: null, reminder_text: null, reminder_offsets: [], ai_can_book: false, ai_can_reschedule: false, ai_can_cancel: false, ai_min_notice_minutes: 0, ai_max_reschedules: 0, ai_cancel_requires_reason: false, archived: false };
  const withAgenda = (w: World, types: unknown[] = [TYPE]): Record<string, Handler> => ({
    ...server(w),
    'PATCH /forms/f1': (c) => {
      rec(w, 'patch', c);
      const p = c.body as Record<string, never>;
      const b = w.form!.booking;
      w.form = { ...w.form!, booking: { type_id: p['booking_type_id'] ?? null, agenda_id: p['booking_agenda_id'] ?? null, order: p['booking_order'] ?? b.order, channel_id: p['booking_channel_id'] ?? null, template_id: p['booking_template_id'] ?? null, params: p['booking_params'] ?? {}, days: p['booking_days'] ?? null } };
      return { body: w.form };
    },
    'GET /appointment-types': () => ({ body: { items: types, limits: { max_types: 50 }, variables: [] } as never }),
    'GET /agendas': () => ({ body: { items: [{ id: 'ag1', name: 'Asesoría', capacity: 1, buffer_minutes: 0, days: null, inherit_queue_id: null, archived: false }], limits: { max_agendas: 50 } } as never }),
  });
  const QUESTION: FormField = { id: 'x4', key: 'inversion', kind: 'radio', label: '¿Cuánto inviertes?', maps_to: 'note', required: false, options: ['Nada', 'Más de $500'], placeholder: null, disqualify: null };
  const patches = (w: World) => (w.calls['patch'] ?? []).map((c) => c.body);

  it('se activa, se elige el tipo, la agenda y qué va primero; al guardar viaja todo junto', async () => {
    const w = world();
    mockApi(withAgenda(w));
    const d = await open('Agenda');
    await userEvent.click(d.getByLabelText('Que la persona agende su cita aquí mismo'));
    await userEvent.click(await d.findByRole('radio', { name: /Primero el calendario/ }));
    await saveAll();
    expect(await d.findByRole('alert')).toHaveTextContent('Elige el tipo de cita');
    expect(patches(w)).toEqual([]);
    await userEvent.selectOptions(d.getByLabelText('Tipo de cita'), 'Diagnóstico');
    expect(d.getByText(/Videollamada de 30 minutos/)).toBeInTheDocument();
    expect(d.getByText(/Falta decir de quién son los horarios/)).toBeInTheDocument();
    expect(d.getByText(/Google Calendar no está conectado/)).toBeInTheDocument();
    await userEvent.selectOptions(d.getByLabelText('Horarios de'), 'Asesoría');
    expect(d.queryByText(/Falta decir de quién/)).not.toBeInTheDocument();
    await saveAll();
    await waitFor(() => expect(patches(w)).toEqual([{ booking_type_id: 'ty1', booking_agenda_id: 'ag1', booking_order: 'calendar_first', booking_channel_id: null, booking_template_id: null, booking_params: {}, booking_days: null }]));
  });

  it('horarios propios: parten de lunes a viernes, se cambian por día y un horario imposible no se guarda; volver a la agenda los quita', async () => {
    const w = world({ form: detail({ booking: { type_id: 'ty1', agenda_id: 'ag1', order: 'form_first', channel_id: null, template_id: null, params: {}, days: null } }) });
    mockApi(withAgenda(w));
    const d = await open('Agenda');
    expect(d.getByRole('radio', { name: /Las horas de atención/ })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(d.getByRole('radio', { name: /Solo los horarios que yo elija/ }));
    expect(d.getByText(/Se agenda: Lun a Vie 08:30–18:00/)).toBeInTheDocument();
    for (const day of ['Martes', 'Miércoles', 'Jueves', 'Viernes']) await userEvent.click(d.getByLabelText(`${day} abierto`));
    const to = d.getByLabelText('Lunes tramo 1 hasta');
    await userEvent.clear(to);
    await userEvent.type(to, '08:00');
    await saveAll();
    expect(await d.findByRole('alert')).toHaveTextContent('el fin debe ser después del inicio');
    await userEvent.clear(to);
    await userEvent.type(to, '11:00');
    await saveAll();
    const empty = { tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };
    await waitFor(() => expect(patches(w)[0]).toMatchObject({ booking_type_id: 'ty1', booking_days: { mon: [['08:30', '11:00']], ...empty } }));
    await userEvent.click(d.getByLabelText('Lunes abierto'));
    await saveAll();
    expect(await d.findByRole('alert')).toHaveTextContent('Abre al menos un día');
    await userEvent.click(d.getByRole('radio', { name: /Las horas de atención/ }));
    await saveAll();
    await waitFor(() => expect(patches(w)[1]).toMatchObject({ booking_days: null }));
  });

  it('encabezado: título y texto con sus botones de formato; se guarda solo lo que cambió', async () => {
    const w = world();
    mockApi(server(w));
    const d = await open('Campos');
    await userEvent.type(d.getByLabelText('Título'), 'Agenda tu auditoría');
    const area = d.getByLabelText<HTMLTextAreaElement>('Texto');
    await userEvent.type(area, 'Revisamos tus anuncios');
    area.setSelectionRange(14, 22);
    await userEvent.click(d.getByRole('button', { name: 'Negrita' }));
    expect(area.value).toBe('Revisamos tus **anuncios**');
    await userEvent.click(d.getByRole('button', { name: 'Lista' }));
    expect(area.value).toBe('- Revisamos tus **anuncios**');
    await saveAll();
    await waitFor(() => expect(patches(w)).toEqual([{ heading: 'Agenda tu auditoría', intro: '- Revisamos tus **anuncios**' }]));
  });

  it('las marcas de formato: envolver lo elegido, quitar la lista y dejar lista la dirección del enlace', () => {
    expect(applyMark('a uno b', 1, 6, 'bold').text).toBe('a **uno** b');
    expect(applyMark('', 0, 0, 'bold')).toEqual({ text: '**texto**', from: 2, to: 7 });
    expect(applyMark('uno\ndos', 0, 7, 'list').text).toBe('- uno\n- dos');
    expect(applyMark('- uno\n- dos', 0, 11, 'list').text).toBe('uno\ndos');
    const link = applyMark('mira la guía', 8, 12, 'link');
    expect(link.text).toBe('mira la [guía](https://)');
    expect(link.text.slice(link.from, link.to)).toBe('https://');
  });

  it('por WhatsApp oficial pide plantilla con sus variables y avisa si ninguna lleva el enlace; por QR usa el texto del tipo', async () => {
    const w = world({ form: detail({ booking: { type_id: 'ty1', agenda_id: 'ag1', order: 'form_first', channel_id: null, template_id: null, params: {}, days: null } }) });
    mockApi(withAgenda(w));
    const d = await open('Agenda');
    await userEvent.selectOptions(await d.findByLabelText('Enviar la confirmación por WhatsApp'), 'WhatsApp Norte');
    await saveAll();
    expect(await d.findByRole('alert')).toHaveTextContent('Elige la plantilla');
    await userEvent.selectOptions(d.getByLabelText('Plantilla de confirmación'), 'seguimiento_nombrado (es)');
    expect(d.getByText(/Ninguna variable lleva el enlace/)).toBeInTheDocument();
    const second = d.getByLabelText('Variable «servicio»');
    await userEvent.clear(second);
    await userEvent.type(second, '{{{{enlace_videollamada}}');
    expect(d.queryByText(/Ninguna variable lleva el enlace/)).not.toBeInTheDocument();
    await saveAll();
    await waitFor(() => expect(patches(w)[0]).toMatchObject({ booking_type_id: 'ty1', booking_channel_id: 'c1', booking_template_id: 'tp1', booking_params: { 'body:nombre': '{{primer_nombre}}', 'body:servicio': '{{enlace_videollamada}}' } }));
    await userEvent.selectOptions(d.getByLabelText('Enviar la confirmación por WhatsApp'), 'Ventas QR (QR)');
    expect(d.getByText(/Sale el mensaje de confirmación del tipo de cita, con el enlace/)).toBeInTheDocument();
    expect(d.queryByLabelText('Plantilla de confirmación')).not.toBeInTheDocument();
  });

  it('marca las respuestas que no califican: la pregunta pasa a obligatoria y renombrar la opción conserva la marca', async () => {
    const w = world({ form: detail({ fields: [...FIELDS, QUESTION], booking: { type_id: 'ty1', agenda_id: 'ag1', order: 'form_first', channel_id: null, template_id: null, params: {}, days: null } }) });
    mockApi(withAgenda(w));
    const d = await open();
    await userEvent.click(d.getByRole('button', { name: 'Editar «¿Cuánto inviertes?»' }));
    await userEvent.click(within(d.getByRole('group', { name: 'Respuestas que no califican' })).getByLabelText('Nada'));
    expect(d.getByLabelText('Obligatorio')).toBeChecked();
    expect(d.getByLabelText('Obligatorio')).toBeDisabled();
    const options = d.getByLabelText('Opciones');
    await userEvent.click(options);
    await userEvent.type(options, ' todavía', { initialSelectionStart: 4, initialSelectionEnd: 4 });
    expect(within(d.getByRole('group', { name: 'Respuestas que no califican' })).getByLabelText('Nada todavía')).toBeChecked();
    await goStep('Agenda');
    expect(await d.findByRole('list', { name: 'Respuestas que no califican' })).toHaveTextContent('¿Cuánto inviertes?: no agenda quien responde «Nada todavía».');
    await saveAll();
    await waitFor(() => expect(w.calls['fields']).toHaveLength(1));
    expect((w.calls['fields']![0]!.body as { fields: FormField[] }).fields[3]).toMatchObject({ required: true, options: ['Nada todavía', 'Más de $500'], disqualify: ['Nada todavía'] });
  });

  it('sin agenda no se ofrecen filtros; sin tipos de cita dice dónde crear uno', async () => {
    const w = world({ form: detail({ fields: [...FIELDS, QUESTION] }) });
    mockApi(withAgenda(w, []));
    const d = await open();
    await userEvent.click(d.getByRole('button', { name: 'Editar «¿Cuánto inviertes?»' }));
    expect(d.queryByRole('group', { name: 'Respuestas que no califican' })).not.toBeInTheDocument();
    await goStep('Agenda');
    await userEvent.click(d.getByLabelText('Que la persona agende su cita aquí mismo'));
    expect(d.getByText(/Primero crea un tipo de cita/)).toBeInTheDocument();
    expect(d.getByRole('link', { name: 'Configuración › Citas' })).toHaveAttribute('href', '/settings/appointments');
  });

  it('apagar la agenda la quita del formulario', async () => {
    const w = world({ form: detail({ booking: { type_id: 'ty1', agenda_id: 'ag1', order: 'form_first', channel_id: 'c3', template_id: null, params: {}, days: null } }) });
    mockApi(withAgenda(w));
    const d = await open('Agenda');
    await userEvent.click(d.getByLabelText('Que la persona agende su cita aquí mismo'));
    await saveAll();
    await waitFor(() => expect(patches(w)).toEqual([{ booking_type_id: null, booking_agenda_id: null, booking_channel_id: null, booking_template_id: null, booking_params: {}, booking_days: null }]));
  });

  it('los envíos dicen quién agendó y quién no calificó', async () => {
    const sub = (id: string, over: Partial<FormSubmission>): FormSubmission => ({ id, at: AT, contact: { id: `c${id}`, name: `Persona ${id}` }, contact_created: true, source_url: null, utm: {}, values: {}, ...over });
    const w = world({ submissions: [sub('1', { disqualified: false, appointment: { id: 'ap1', starts_at: '2027-01-05T20:00:00.000Z', status: 'scheduled' } }), sub('2', { disqualified: true, appointment: null })] });
    mockApi(withAgenda(w));
    const d = await open();
    await userEvent.click(d.getByRole('button', { name: /^Envíos/ }));
    const [one, two] = within(await d.findByRole('list', { name: 'Envíos recibidos' })).getAllByRole('listitem');
    expect(one).toHaveTextContent(/Agendó · 5 ene/);
    expect(one).not.toHaveTextContent('No calificó');
    expect(two).toHaveTextContent('No calificó');
  });
});
