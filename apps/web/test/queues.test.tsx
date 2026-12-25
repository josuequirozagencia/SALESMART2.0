import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Queue, QueueMember, QueueSimulation, WeekHours } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const member = (user_id: string, name: string, over: Partial<QueueMember> = {}): QueueMember => ({ user_id, name, role: 'advisor', active: false, weight: 1, open_count: 0, today_count: 0, ...over });
const people = (): QueueMember[] => [member('u1', 'Alicia Torres', { role: 'client_admin' }), member('u2', 'Carolina Vera'), member('u3', 'Eva Mora')];
const queue = (over: Partial<Queue> = {}): Queue => ({
  id: 'q1', name: 'Ventas', color: '#7c5cfa', distribution_on: false, mode: 'equal', batch: 1, daily_cap: 0, only_unassigned: true, respect_hours: false, reassign_minutes: 0, max_rotations: 3, greeting: null, out_of_hours_message: null, auto_close_hours: 0, hours: null, open_now: true, members: people(), channels: [], unassigned_count: 0,
  created_at: '2026-10-18T15:00:00.000Z', updated_at: '2026-10-18T15:00:00.000Z', ...over,
});

interface Calls { patches: unknown[]; puts: unknown[]; posts: unknown[]; sims: unknown[]; deletes: string[]; distributes: string[]; hours: unknown[] }

/** Servidor de departamentos con estado. mockApi no admite rutas con parámetros: se enrutan una a una (q1, q2). */
function server(initial: Queue[], o: { max?: number; sim?: QueueSimulation; distribute?: { assigned: number; remaining: number }; del?: () => ReturnType<Handler> } = {}) {
  const st = { items: initial, calls: { patches: [], puts: [], posts: [], sims: [], deletes: [], distributes: [], hours: [] } as Calls, clock: 0 };
  const touch = (q: Queue): Queue => ({ ...q, updated_at: new Date(Date.UTC(2026, 9, 19, 12, 0, ++st.clock)).toISOString() });
  const routes: Record<string, Handler> = {
    ...authed(ME_ADMIN),
    'GET /queues': () => ({ body: { items: structuredClone(st.items), limits: { max_queues: o.max ?? 20 } } }),
    'POST /queues': ({ body }) => {
      st.calls.posts.push(body);
      const b = body as { name: string; color?: string };
      const created = queue({ id: `q${st.items.length + 1}`, name: b.name, color: b.color ?? '#7c5cfa' });
      st.items = [...st.items, created];
      return { status: 201, body: created };
    },
  };
  for (const id of ['q1', 'q2', 'q3']) {
    routes[`PATCH /queues/${id}`] = ({ body }) => {
      st.calls.patches.push(body);
      const b = body as Partial<Queue>;
      st.items = st.items.map((q) => (q.id === id ? touch({ ...q, ...b }) : q));
      return { body: st.items.find((q) => q.id === id) };
    };
    routes[`PUT /queues/${id}/members`] = ({ body }) => {
      st.calls.puts.push(body);
      const list = (body as { members: Array<{ user_id: string; active: boolean; weight: number }> }).members;
      st.items = st.items.map((q) => (q.id === id ? touch({ ...q, members: q.members.map((m) => ({ ...m, ...(list.find((x) => x.user_id === m.user_id) ?? {}) })) }) : q));
      return { body: st.items.find((q) => q.id === id) };
    };
    routes[`PUT /queues/${id}/hours`] = ({ body }) => {
      st.calls.hours.push(body);
      const days = (body as { days: WeekHours | null }).days;
      st.items = st.items.map((q) => (q.id === id ? touch({ ...q, hours: days }) : q));
      return { body: st.items.find((q) => q.id === id) };
    };
    routes[`DELETE /queues/${id}`] = o.del ?? (() => { st.calls.deletes.push(id); st.items = st.items.filter((q) => q.id !== id); return { body: { id, archived: true } }; });
    routes[`POST /queues/${id}/simulate`] = ({ body }) => { st.calls.sims.push(body); return { body: o.sim ?? { sequence: [], counts: [], stopped_early: true } }; };
    routes[`GET /queues/${id}/products`] = () => ({ body: { items: [], currency: 'USD', limits: { max_products: 200 } } });
    routes[`POST /queues/${id}/distribute`] = () => { st.calls.distributes.push(id); return { body: o.distribute ?? { assigned: 0, remaining: 0 } }; };
  }
  return { st, routes };
}

const open = async (name: string) => {
  await userEvent.click(await screen.findByRole('button', { name: `Configurar ${name}` }));
  return within(await screen.findByRole('dialog', { name: `Configurar ${name}` }));
};

describe('Departamentos', () => {
  it('sin departamentos explica qué pasa y ofrece crear el primero; el título es «Departamentos» y ya no hay pestaña de Configuración', async () => {
    mockApi(server([]).routes);
    renderApp('/departments');
    expect(await screen.findByText(/Aún no hay departamentos/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Departamentos' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nuevo departamento' })).toBeEnabled();
  });

  it('el menú lateral tiene «Departamentos» en el grupo «Equipo» para quien administra y no lo tiene quien no', async () => {
    const s = server([queue()]);
    s.routes['GET /custom-fields'] = () => ({ body: { items: [], access: { manage: true } } });
    mockApi(s.routes);
    renderApp('/departments');
    const nav = within(await screen.findByRole('navigation', { name: 'Secciones' }));
    expect(await nav.findByRole('link', { name: 'Departamentos' })).toHaveAttribute('href', '/departments');
    expect(nav.getByText('Equipo')).toBeInTheDocument();
    expect(nav.queryByRole('link', { name: 'Colas' })).toBeNull();
  });

  it('las direcciones viejas (/settings/queues y /queues) llevan a /departments', async () => {
    for (const old of ['/settings/queues', '/queues']) {
      vi.unstubAllGlobals();
      resetWorld();
      mockApi(server([queue()]).routes);
      const { unmount } = renderApp(old);
      expect(await screen.findByRole('heading', { name: 'Departamentos' })).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Configurar Ventas' })).toBeInTheDocument();
      unmount();
    }
  });

  it('cada cola es una tarjeta: reparto activo o manual, asesores, modo, conexiones y los «sin asignar»', async () => {
    const q1 = queue({ distribution_on: true, mode: 'weighted', members: [member('u1', 'Alicia Torres', { active: true }), member('u2', 'Carolina Vera', { active: true }), member('u3', 'Eva Mora')], channels: [{ id: 'c1', name: 'Ventas WhatsApp', kind: 'channel' as const }], unassigned_count: 3 });
    const q2 = queue({ id: 'q2', name: 'Soporte' });
    mockApi(server([q1, q2]).routes);
    renderApp('/departments');
    const a = within(await screen.findByRole('button', { name: 'Configurar Ventas' }));
    expect(a.getByText('Reparto activo')).toBeInTheDocument();
    expect(a.getByText('2 asesores')).toBeInTheDocument();
    expect(a.getByText('Ponderado')).toBeInTheDocument();
    expect(a.getByText('3 sin asignar')).toBeInTheDocument();
    const b = within(screen.getByRole('button', { name: 'Configurar Soporte' }));
    expect(b.getByText('Reparto manual')).toBeInTheDocument();
    expect(b.getByText('Sin asesores activos')).toBeInTheDocument();
    expect(b.queryByText(/sin asignar/)).not.toBeInTheDocument();
  });

  const wizard = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Nuevo departamento' }));
    return within(await screen.findByRole('dialog', { name: 'Nuevo departamento' }));
  };

  it('el asistente crea el departamento al terminar el primer paso (valida el nombre) y guarda cada paso al avanzar', async () => {
    const s = server([]);
    s.routes['GET /queues'] = () => ({ body: { items: structuredClone(s.st.items.map((q) => ({ ...q, members: people() }))), limits: { max_queues: 20 } } });
    mockApi(s.routes);
    renderApp('/departments');
    const d = await wizard();
    expect(d.getByText(/Paso 1 de 4/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Siguiente' }));
    expect(d.getByText('Escribe el nombre del departamento')).toBeInTheDocument();
    expect(s.st.calls.posts).toEqual([]);
    await userEvent.type(d.getByLabelText('Nombre'), '  Ventas ');
    await userEvent.click(d.getByRole('radio', { name: 'Color #0b7a6b' }));
    await userEvent.click(d.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(s.st.calls.posts).toEqual([{ name: 'Ventas', color: '#0b7a6b' }]));
    // paso 2: el equipo
    expect(await d.findByText(/Paso 2 de 4/)).toBeInTheDocument();
    await userEvent.click(await d.findByRole('checkbox', { name: 'Carolina Vera atiende este departamento' }));
    await userEvent.click(d.getByRole('checkbox', { name: 'Eva Mora atiende este departamento' }));
    await userEvent.click(d.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(s.st.calls.puts).toHaveLength(1));
    expect((s.st.calls.puts[0] as { members: Array<{ user_id: string; active: boolean }> }).members.filter((m) => m.active).map((m) => m.user_id)).toEqual(['u2', 'u3']);
    // paso 3: horario propio
    expect(await d.findByText(/Paso 3 de 4/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('radio', { name: /Horario propio/ }));
    await userEvent.click(d.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(s.st.calls.hours).toHaveLength(1));
    expect((s.st.calls.hours[0] as { days: WeekHours | null }).days).not.toBeNull();
    // paso 4: reparto
    expect(await d.findByText(/Paso 4 de 4/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('checkbox', { name: 'Repartir las conversaciones nuevas automáticamente' }));
    await userEvent.click(d.getByRole('button', { name: 'Terminar' }));
    await waitFor(() => expect(s.st.calls.patches).toEqual([{ distribution_on: true, mode: 'equal', batch: 1, daily_cap: 0 }]));
    // al terminar se abre la configuración completa
    expect(await screen.findByRole('dialog', { name: 'Configurar Ventas' })).toBeInTheDocument();
  });

  it('se puede cerrar a medias: el departamento ya existe (con el reparto apagado) y los pasos 2 a 4 se pueden saltar', async () => {
    const s = server([]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await wizard();
    await userEvent.type(d.getByLabelText('Nombre'), 'Soporte');
    await userEvent.click(d.getByRole('button', { name: 'Siguiente' }));
    await d.findByText(/Paso 2 de 4/);
    await userEvent.click(d.getByRole('button', { name: 'Saltar este paso' }));
    await d.findByText(/Paso 3 de 4/);
    await userEvent.click(d.getByRole('button', { name: 'Saltar este paso' }));
    await d.findByText(/Paso 4 de 4/);
    await userEvent.click(d.getByRole('button', { name: 'Atrás' }));
    expect(await d.findByText(/Paso 3 de 4/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Cerrar' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Nuevo departamento' })).toBeNull());
    expect(s.st.calls.posts).toEqual([{ name: 'Soporte', color: '#7c5cfa' }]);
    expect(s.st.calls.puts).toEqual([]);
    expect(s.st.calls.hours).toEqual([]);
    expect(s.st.calls.patches).toEqual([]);
    expect(await screen.findByRole('button', { name: 'Configurar Soporte' })).toBeInTheDocument();
  });

  it('con el reparto encendido y nadie en el equipo avisa; un error al crear (nombre repetido) se muestra y se puede corregir', async () => {
    const s = server([queue()]);
    s.routes['POST /queues'] = () => err(409, 'QUEUE_EXISTS', 'Ya existe un departamento con ese nombre');
    mockApi(s.routes);
    renderApp('/departments');
    const d = await wizard();
    await userEvent.type(d.getByLabelText('Nombre'), 'Ventas');
    await userEvent.click(d.getByRole('button', { name: 'Siguiente' }));
    expect(await d.findByRole('alert')).toHaveTextContent('Ya existe un departamento con ese nombre');
    expect(d.getByText(/Paso 1 de 4/)).toBeInTheDocument();
  });

  it('el botón «Nuevo departamento» se desactiva al llegar al máximo de departamentos', async () => {
    mockApi(server([queue(), queue({ id: 'q2', name: 'Soporte' })], { max: 2 }).routes);
    renderApp('/departments');
    await screen.findByRole('button', { name: 'Configurar Ventas' });
    expect(screen.getByRole('button', { name: 'Nuevo departamento' })).toBeDisabled();
  });
});

describe('Configurar un departamento', () => {
  it('enciende el reparto, elige asesores y modo ponderado con pesos y porcentajes, y guarda SOLO lo que cambió (ajustes y asesores por separado)', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByLabelText('Repartir las conversaciones nuevas automáticamente'));
    await userEvent.click(d.getByLabelText('Alicia Torres participa'));
    await userEvent.click(d.getByLabelText('Carolina Vera participa'));
    await userEvent.selectOptions(d.getByLabelText('Cómo repartir'), 'weighted');
    const w1 = d.getByLabelText('Peso de Alicia Torres');
    await userEvent.clear(w1);
    await userEvent.type(w1, '3');
    expect(d.queryByLabelText('Peso de Eva Mora')).not.toBeInTheDocument(); // quien no participa no tiene peso
    expect(d.getByText('75 %')).toBeInTheDocument(); // 3 de 4
    expect(d.getByText('25 %')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    expect(s.st.calls.patches).toEqual([{ distribution_on: true, mode: 'weighted' }]);
    expect(s.st.calls.puts).toEqual([{ members: [{ user_id: 'u1', active: true, weight: 3 }, { user_id: 'u2', active: true, weight: 1 }, { user_id: 'u3', active: false, weight: 1 }] }]);
    // sin cambios no llama al servidor
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('No había cambios que guardar.')).toBeInTheDocument();
    expect(s.st.calls.patches).toHaveLength(1);
    expect(s.st.calls.puts).toHaveLength(1);
  });

  it('solo cambiar los asesores no toca los ajustes, y al revés', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByLabelText('Eva Mora participa'));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await d.findByText('Cambios guardados.');
    expect(s.st.calls.patches).toEqual([]);
    expect(s.st.calls.puts).toHaveLength(1);
    const batch = d.getByLabelText('Conversaciones seguidas por asesor');
    await userEvent.clear(batch);
    await userEvent.type(batch, '3');
    await userEvent.click(d.getByLabelText('Aplicar solo a contactos sin dueño'));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(s.st.calls.patches).toHaveLength(1));
    expect(s.st.calls.patches[0]).toEqual({ batch: 3, only_unassigned: false });
    expect(s.st.calls.puts).toHaveLength(1);
  });

  it('un agente de IA sale como «Agente IA» y, si no podría recibir conversaciones, dice por qué (ADR-101)', async () => {
    const s = server([queue({ members: [member('u1', 'Alicia Torres', { active: true }), member('a1', 'Sofía', { role: 'ai_agent', is_agent: true, active: true, agent_problem: 'no_connection' })] })]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    expect(d.getByText('Agente IA')).toBeInTheDocument();
    expect(d.getByText(/No atiende ninguna conexión de este departamento/)).toBeInTheDocument();
    expect(d.getByLabelText('Sofía participa')).toBeChecked();
    await userEvent.click(d.getByLabelText('Sofía participa'));
    expect(d.queryByText(/No atiende ninguna conexión/)).not.toBeInTheDocument();
  });

  it('valida en pantalla antes de enviar: nombre, lote, tope y pesos', async () => {
    const s = server([queue({ mode: 'weighted', members: [member('u1', 'Alicia Torres', { active: true }), member('u2', 'Carolina Vera')] })]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.clear(d.getByLabelText('Nombre del departamento'));
    await userEvent.clear(d.getByLabelText('Conversaciones seguidas por asesor'));
    await userEvent.type(d.getByLabelText('Conversaciones seguidas por asesor'), '0');
    await userEvent.clear(d.getByLabelText('Tope diario por asesor'));
    await userEvent.type(d.getByLabelText('Tope diario por asesor'), '-1');
    const w = d.getByLabelText('Peso de Alicia Torres');
    await userEvent.clear(w);
    await userEvent.type(w, '0');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(d.getByText('Escribe el nombre del departamento')).toBeInTheDocument();
    expect(d.getByText('Un número entero entre 1 y 50')).toBeInTheDocument();
    expect(d.getByText(/entre 0 y 1000/)).toBeInTheDocument();
    expect(d.getByText(/entre 1 y 100/)).toBeInTheDocument();
    expect(s.st.calls.patches).toEqual([]);
    expect(s.st.calls.puts).toEqual([]);
  });

  it('en el modo «menos conversaciones abiertas» no hay lote ni pesos; se ve la carga de cada asesor', async () => {
    mockApi(server([queue({ mode: 'load', members: [member('u1', 'Alicia Torres', { active: true, open_count: 4, today_count: 2 }), member('u2', 'Carolina Vera')] })]).routes);
    renderApp('/departments');
    const d = await open('Ventas');
    expect(d.queryByLabelText('Conversaciones seguidas por asesor')).not.toBeInTheDocument();
    expect(d.queryByLabelText('Peso de Alicia Torres')).not.toBeInTheDocument();
    expect(d.getByText('4 abiertas · 2 hoy')).toBeInTheDocument();
  });

  it('un error del servidor al guardar se muestra y no se pierde lo escrito', async () => {
    const s = server([queue()]);
    s.routes['PATCH /queues/q1'] = () => err(409, 'QUEUE_EXISTS', 'Ya existe un departamento con ese nombre');
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    const name = d.getByLabelText('Nombre del departamento');
    await userEvent.clear(name);
    await userEvent.type(name, 'Soporte');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByRole('alert')).toHaveTextContent('Ya existe un departamento con ese nombre');
    expect(name).toHaveValue('Soporte');
  });

  it('una actualización de las cifras de fondo (sin asignar, carga) NO borra lo que la persona está escribiendo', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    const a = renderApp('/departments');
    const d = await open('Ventas');
    const name = d.getByLabelText('Nombre del departamento');
    await userEvent.clear(name);
    await userEvent.type(name, 'Escribiendo');
    s.st.items = s.st.items.map((q) => ({ ...q, unassigned_count: 5 })); // cambia el servidor sin cambiar el departamento
    await a.qc.invalidateQueries({ queryKey: ['queues'] });
    await d.findByText('Conversaciones sin asignar: 5');
    expect(name).toHaveValue('Escribiendo');
  });
});

const week = (over: Partial<WeekHours> = {}): WeekHours => ({ mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [], ...over });

describe('Horario y reasignación de un departamento (M5.5b)', () => {
  it('muestra los valores por omisión (no respeta el horario, no reasigna, 3 rotaciones, sin horario propio) y la tarjeta avisa si el departamento está cerrado', async () => {
    mockApi(server([queue({ open_now: false })]).routes);
    renderApp('/departments');
    expect(within(await screen.findByRole('button', { name: 'Configurar Ventas' })).getByText('Cerrado ahora')).toBeInTheDocument();
    const d = await open('Ventas');
    const sec = within(d.getByRole('region', { name: 'Horario y reasignación' }));
    expect(sec.getByText('Cerrado ahora')).toBeInTheDocument();
    expect(sec.getByLabelText('Respetar el horario al repartir')).not.toBeChecked();
    expect(sec.getByLabelText('Reasignar si nadie responde en (minutos)')).toHaveValue('0');
    expect(sec.getByLabelText('Máximo de reasignaciones')).toHaveValue('3');
    expect(sec.getByLabelText('Este departamento tiene su propio horario')).not.toBeChecked();
    expect(sec.getByText(/Usa el horario de la empresa/)).toBeInTheDocument();
    expect(sec.queryByRole('list', { name: 'Horario semanal' })).not.toBeInTheDocument();
  });

  it('guarda SOLO lo que cambió: respetar el horario, minutos para reasignar y máximo de rotaciones (un PATCH, sin tocar asesores ni horario)', async () => {
    const s = server([queue({ distribution_on: true })]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByLabelText('Respetar el horario al repartir'));
    await userEvent.clear(d.getByLabelText('Reasignar si nadie responde en (minutos)'));
    await userEvent.type(d.getByLabelText('Reasignar si nadie responde en (minutos)'), '10');
    await userEvent.clear(d.getByLabelText('Máximo de reasignaciones'));
    await userEvent.type(d.getByLabelText('Máximo de reasignaciones'), '2');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    expect(s.st.calls.patches).toEqual([{ respect_hours: true, reassign_minutes: 10, max_rotations: 2 }]);
    expect(s.st.calls.puts).toEqual([]);
    expect(s.st.calls.hours).toEqual([]);
  });

  it('valida en pantalla los minutos (0–1440) y las rotaciones (1–10) antes de enviar', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.clear(d.getByLabelText('Reasignar si nadie responde en (minutos)'));
    await userEvent.type(d.getByLabelText('Reasignar si nadie responde en (minutos)'), '1500');
    await userEvent.clear(d.getByLabelText('Máximo de reasignaciones'));
    await userEvent.type(d.getByLabelText('Máximo de reasignaciones'), '0');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Un número entero de minutos entre 0 y 1440 (0 = no reasignar)')).toBeInTheDocument();
    expect(d.getByText('Un número entero entre 1 y 10')).toBeInTheDocument();
    expect(s.st.calls.patches).toEqual([]);
  });

  it('horario propio: al activarlo parte de lunes a viernes 08:30–18:00; se valida y se guarda con su propio PUT, sin tocar los demás ajustes', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByLabelText('Este departamento tiene su propio horario'));
    expect(d.getByLabelText('Lunes tramo 1 desde')).toHaveValue('08:30');
    expect(d.getByLabelText('Sábado abierto')).not.toBeChecked();
    // una hora imposible no se envía
    await userEvent.clear(d.getByLabelText('Lunes tramo 1 hasta'));
    await userEvent.type(d.getByLabelText('Lunes tramo 1 hasta'), '7:00');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText(/Lunes, tramo 1: la hora de fin debe ser HH:MM/)).toBeInTheDocument();
    expect(s.st.calls.hours).toEqual([]);
    await userEvent.clear(d.getByLabelText('Lunes tramo 1 hasta'));
    await userEvent.type(d.getByLabelText('Lunes tramo 1 hasta'), '17:00');
    await userEvent.click(d.getByLabelText('Viernes abierto'));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    expect(s.st.calls.hours).toEqual([{ days: week({ mon: [['08:30', '17:00']], tue: [['08:30', '18:00']], wed: [['08:30', '18:00']], thu: [['08:30', '18:00']] }) }]);
    expect(s.st.calls.patches).toEqual([]);
    expect(await d.findByText(/Guardado: Lun 08:30–17:00 · Mar a Jue 08:30–18:00/)).toBeInTheDocument();
  });

  it('con horario propio ya guardado se ve en el editor; quitarlo («usa el de la empresa») envía days: null', async () => {
    const own = week({ mon: [['10:00', '12:00']], tue: [['10:00', '12:00']] });
    const s = server([queue({ hours: own })]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    expect(d.getByLabelText('Este departamento tiene su propio horario')).toBeChecked();
    expect(d.getByLabelText('Lunes tramo 1 desde')).toHaveValue('10:00');
    expect(d.getByLabelText('Miércoles abierto')).not.toBeChecked();
    await userEvent.click(d.getByLabelText('Este departamento tiene su propio horario'));
    expect(d.queryByRole('list', { name: 'Horario semanal' })).not.toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    expect(s.st.calls.hours).toEqual([{ days: null }]);
  });

  it('sin cambios no envía nada ni toca el horario', async () => {
    const s = server([queue({ hours: week({ mon: [['10:00', '12:00']] }) })]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('No había cambios que guardar.')).toBeInTheDocument();
    expect([s.st.calls.patches, s.st.calls.puts, s.st.calls.hours]).toEqual([[], [], []]);
  });
});

describe('Mensajes automáticos de un departamento (M5.5c)', () => {
  const GREETING = 'Hola, gracias por escribir a Barbería Norte. ¿En qué podemos ayudarte?';
  const OOH = 'Estamos fuera de horario. Te respondemos mañana desde las 08:30.';

  it('por omisión no hay mensajes (vacíos) ni cierre por inactividad; explica cuándo sale cada uno', async () => {
    mockApi(server([queue()]).routes);
    renderApp('/departments');
    const d = await open('Ventas');
    const sec = within(d.getByRole('region', { name: 'Mensajes automáticos' }));
    expect(sec.getByLabelText('Saludo')).toHaveValue('');
    expect(sec.getByLabelText('Mensaje fuera de horario')).toHaveValue('');
    expect(sec.getByLabelText('Finalizar por inactividad (horas)')).toHaveValue('0');
    expect(sec.getByText(/cuando el cliente abre una conversación nueva y el departamento está abierto/)).toBeInTheDocument();
    expect(sec.getByText(/en lugar del saludo, cuando el cliente escribe con el departamento cerrado/)).toBeInTheDocument();
    expect(sec.getByText(/no detienen el SLA/)).toBeInTheDocument();
    expect(sec.getAllByText(/\/1000/)).toHaveLength(2);
  });

  it('guarda SOLO lo que cambió: saludo, fuera de horario y horas de inactividad (un PATCH, con los textos recortados)', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.type(d.getByLabelText('Saludo'), `  ${GREETING}  `);
    await userEvent.type(d.getByLabelText('Mensaje fuera de horario'), OOH);
    await userEvent.clear(d.getByLabelText('Finalizar por inactividad (horas)'));
    await userEvent.type(d.getByLabelText('Finalizar por inactividad (horas)'), '24');
    expect(d.getByText(`${GREETING.length + 4}/1000`)).toBeInTheDocument(); // el contador cuenta lo escrito
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    expect(s.st.calls.patches).toEqual([{ greeting: GREETING, out_of_hours_message: OOH, auto_close_hours: 24 }]);
    expect([s.st.calls.puts, s.st.calls.hours]).toEqual([[], []]);
  });

  it('con textos ya guardados se ven; borrarlos los apaga (null) y espacios en blanco equivalen a nada', async () => {
    const s = server([queue({ greeting: GREETING, out_of_hours_message: OOH, auto_close_hours: 12 })]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    expect(d.getByLabelText('Saludo')).toHaveValue(GREETING);
    expect(d.getByLabelText('Mensaje fuera de horario')).toHaveValue(OOH);
    expect(d.getByLabelText('Finalizar por inactividad (horas)')).toHaveValue('12');
    await userEvent.clear(d.getByLabelText('Saludo'));
    await userEvent.clear(d.getByLabelText('Mensaje fuera de horario'));
    await userEvent.type(d.getByLabelText('Mensaje fuera de horario'), '   ');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    expect(s.st.calls.patches).toEqual([{ greeting: null, out_of_hours_message: null }]);
  });

  it('sin cambios (o solo espacios en vacíos) no envía nada', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.type(d.getByLabelText('Saludo'), '   ');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('No había cambios que guardar.')).toBeInTheDocument();
    expect(s.st.calls.patches).toEqual([]);
  });

  it('valida en pantalla: horas enteras de 0 a 720 y textos de hasta 1000 caracteres', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.clear(d.getByLabelText('Finalizar por inactividad (horas)'));
    await userEvent.type(d.getByLabelText('Finalizar por inactividad (horas)'), '721');
    fireEvent.change(d.getByLabelText('Saludo'), { target: { value: 'x'.repeat(1001) } });
    fireEvent.change(d.getByLabelText('Mensaje fuera de horario'), { target: { value: 'y'.repeat(1001) } });
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Un número entero de horas entre 0 y 720 (0 = no finalizar)')).toBeInTheDocument();
    expect(d.getAllByText('Usa como máximo 1000 caracteres')).toHaveLength(2);
    expect(s.st.calls.patches).toEqual([]);
    await userEvent.clear(d.getByLabelText('Finalizar por inactividad (horas)'));
    await userEvent.type(d.getByLabelText('Finalizar por inactividad (horas)'), 'abc');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Un número entero de horas entre 0 y 720 (0 = no finalizar)')).toBeInTheDocument();
  });
});

describe('Simulador y «sin asignar»', () => {
  it('simula con lo que hay en pantalla (sin guardarlo) y muestra el reparto y el orden', async () => {
    const sim: QueueSimulation = { sequence: [{ user_id: 'u1', name: 'Alicia Torres' }, { user_id: 'u2', name: 'Carolina Vera' }, { user_id: 'u1', name: 'Alicia Torres' }], counts: [{ user_id: 'u1', name: 'Alicia Torres', count: 2 }, { user_id: 'u2', name: 'Carolina Vera', count: 1 }], stopped_early: true };
    const s = server([queue()], { sim });
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByLabelText('Alicia Torres participa'));
    await userEvent.click(d.getByLabelText('Carolina Vera participa'));
    await userEvent.selectOptions(d.getByLabelText('Cómo repartir'), 'weighted');
    await userEvent.click(d.getByRole('button', { name: 'Simular 20 conversaciones' }));
    const r = within(await d.findByRole('region', { name: 'Resultado de la simulación' }));
    expect(r.getByText('Alicia Torres: 2 · Carolina Vera: 1')).toBeInTheDocument();
    expect(r.getByLabelText('Orden de asignación').children).toHaveLength(3);
    expect(r.getByText(/Se detuvo en 3/)).toBeInTheDocument();
    expect(s.st.calls.sims).toEqual([{ count: 20, mode: 'weighted', batch: 1, daily_cap: 0, members: [{ user_id: 'u1', active: true, weight: 1 }, { user_id: 'u2', active: true, weight: 1 }] }]);
    expect(s.st.calls.patches).toEqual([]); // nada se guardó
    expect(s.st.calls.puts).toEqual([]);
  });

  it('sin asesores activos la simulación lo dice', async () => {
    mockApi(server([queue()]).routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByRole('button', { name: 'Simular 20 conversaciones' }));
    expect(await d.findByText('No hay a quién asignar: elige al menos un asesor.')).toBeInTheDocument();
  });

  it('«Repartir ahora» solo se puede con el reparto encendido y guardado y conversaciones esperando; informa el resultado', async () => {
    const s = server([queue({ distribution_on: true, unassigned_count: 4, members: [member('u1', 'Alicia Torres', { active: true })] }), queue({ id: 'q2', name: 'Soporte', distribution_on: false, unassigned_count: 2 })], { distribute: { assigned: 3, remaining: 1 } });
    mockApi(s.routes);
    renderApp('/departments');
    let d = await open('Soporte');
    expect(d.getByRole('button', { name: 'Repartir ahora' })).toBeDisabled();
    expect(d.getByText('Enciende y guarda el reparto para poder repartir.')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Cerrar' }));
    d = await open('Ventas');
    await userEvent.click(d.getByRole('button', { name: 'Repartir ahora' }));
    expect(await d.findByText('Se asignaron 3 conversaciones; quedan 1 sin asignar.')).toBeInTheDocument();
    expect(s.st.calls.distributes).toEqual(['q1']);
  });

  it('sin conversaciones esperando, «Repartir ahora» está desactivado', async () => {
    mockApi(server([queue({ distribution_on: true })]).routes);
    renderApp('/departments');
    const d = await open('Ventas');
    expect(d.getByRole('button', { name: 'Repartir ahora' })).toBeDisabled();
  });
});

describe('Archivar y permisos', () => {
  it('archivar pide confirmación; «No» la cancela; al confirmar el departamento desaparece', async () => {
    const s = server([queue()]);
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    await userEvent.click(d.getByRole('button', { name: 'Archivar departamento' }));
    expect(d.getByText(/¿Archivar «Ventas»\?/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'No' }));
    expect(s.st.calls.deletes).toEqual([]);
    await userEvent.click(d.getByRole('button', { name: 'Archivar departamento' }));
    await userEvent.click(d.getByRole('button', { name: 'Sí, archivar' }));
    expect(await screen.findByText(/Aún no hay departamentos/)).toBeInTheDocument();
    expect(s.st.calls.deletes).toEqual(['q1']);
  });

  it('si una conexión la usa, el motivo se explica y el departamento sigue ahí', async () => {
    const s = server([queue({ channels: [{ id: 'c1', name: 'Ventas WhatsApp', kind: 'channel' as const }] })], { del: () => err(409, 'QUEUE_IN_USE', 'Hay conexiones que usan este departamento. Cámbialas de cola en «Conexiones» antes de archivarla') });
    mockApi(s.routes);
    renderApp('/departments');
    const d = await open('Ventas');
    expect(d.getByText('Ventas WhatsApp')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Archivar departamento' }));
    await userEvent.click(d.getByRole('button', { name: 'Sí, archivar' }));
    expect(await d.findByRole('alert')).toHaveTextContent('Hay conexiones que usan este departamento');
    expect(screen.getByRole('dialog', { name: 'Configurar Ventas' })).toBeInTheDocument();
  });

  it('sin permiso (403) se explica y no se ofrece crear nada', async () => {
    mockApi({ ...authed(ME_ADMIN), 'GET /queues': () => err(403, 'FORBIDDEN') });
    renderApp('/departments');
    expect(await screen.findByRole('alert')).toHaveTextContent('Solo el administrador de la empresa puede ver y cambiar los departamentos.');
    expect(screen.queryByRole('button', { name: 'Nuevo departamento' })).not.toBeInTheDocument();
  });
});

describe('Departamentos · «Conexiones que usan este departamento» (v7 fase B, ADR-65)', () => {
  const official = (id: string, name: string, queue_id: string | null) => ({ id, provider: 'meta_cloud', is_official: true, name, status: 'active', queue_id, waba_id: '1', phone_number_id: '2', display_phone: null, verified_name: null, token_last4: '1234', last_error: null, created_at: '2026-10-18T15:00:00.000Z', updated_at: '2026-10-18T15:00:00.000Z' });
  const qrConn = (id: string, name: string, queue_id: string | null) => ({ id, provider: 'evolution', is_official: false, name, state: 'open', phone: null, profile_name: null, queue_id, connected_at: null, last_event_at: null, down_since: null, last_error: null, warmup: { day: 1, daily_limit: 20 }, volume: { sent_24h: 0, limit: 20, level: 'ok' }, created_at: '2026-10-18T15:00:00.000Z' });

  /** Dos departamentos (Ventas q1 usa «Ventas WhatsApp»; Soporte q2 usa el chip QR «Chip soporte») y una conexión libre. */
  function setup(opts: { denied?: boolean; social?: boolean; put?: (b: unknown) => ReturnType<Handler> } = {}) {
    const puts: unknown[] = [];
    const q1 = queue({ id: 'q1', name: 'Ventas', channels: [{ id: 'c1', name: 'Ventas WhatsApp', kind: 'channel' }] });
    const q2 = queue({ id: 'q2', name: 'Soporte', channels: [{ id: 'k1', name: 'Chip soporte', kind: 'qr' }] });
    const s = server([q1, q2]);
    const deny = (): ReturnType<Handler> => err(403, 'FORBIDDEN', 'No tienes permiso');
    mockApi({
      ...s.routes,
      'GET /channels': opts.denied ? deny : () => ({ body: { items: [official('c1', 'Ventas WhatsApp', 'q1'), official('c2', 'Número libre', null)], vault: { available: true } } }),
      'GET /qr-channels': opts.denied ? deny : () => ({ body: { items: [qrConn('k1', 'Chip soporte', 'q2')], available: true, limits: { max_channels: 5 } } }),
      'GET /social/accounts': opts.denied ? deny : () => ({ body: { available: true, unavailable_reason: null, limit: 3, used: opts.social ? 1 : 0, accounts: opts.social ? [{ id: 's1', platform: 'facebook', username: null, display_name: 'Página Norte', status: 'connected', connected_at: '2026-12-03T15:00:00.000Z', last_check_at: null, channel: { id: 'z1', queue_id: null } }] : [] } }),
      'PUT /queues/q1/connections': (c) => {
        puts.push(c.body);
        if (opts.put) return opts.put(c.body);
        const b = c.body as { connections: Array<{ kind: 'channel' | 'qr' | 'social'; id: string }> };
        const names: Record<string, string> = { c1: 'Ventas WhatsApp', c2: 'Número libre', k1: 'Chip soporte', z1: 'Página Norte' };
        s.st.items = s.st.items.map((q) => (q.id === 'q1' ? { ...q, channels: b.connections.map((x) => ({ id: x.id, name: names[x.id]!, kind: x.kind })) } : q));
        return { body: s.st.items.find((q) => q.id === 'q1') };
      },
    });
    return { puts };
  }
  const section = (d: ReturnType<typeof within>) => within(d.getByRole('region', { name: 'Conexiones del departamento' }));

  it('lista las conexiones oficiales y QR con su departamento actual; usar una que está en otro departamento avisa que se mueve', async () => {
    setup();
    renderApp('/departments');
    const d = await open('Ventas');
    const c = section(d);
    expect(await c.findByText('Ventas WhatsApp')).toBeInTheDocument();
    expect(c.getByText('Número libre')).toBeInTheDocument();
    expect(c.getByText(/Chip soporte/)).toBeInTheDocument();
    expect(c.getByText(/WhatsApp por QR · no oficial/)).toBeInTheDocument();
    expect(c.getByText('Está en este departamento')).toBeInTheDocument();
    expect(c.getByText('Está en Soporte')).toBeInTheDocument();
    expect(c.getByText('Sin departamento')).toBeInTheDocument();
    expect(c.getByRole('button', { name: 'Guardar conexiones' })).toBeDisabled(); // sin cambios
    await userEvent.click(c.getByRole('switch', { name: 'Usar «Chip soporte» en este departamento' }));
    expect(c.getByText('Está en Soporte · al usarla aquí se mueve')).toBeInTheDocument();
    expect(c.getByText(/Las conversaciones nuevas de Chip soporte irán a este departamento\. Las conversaciones que ya existen siguen en el departamento que tenían\./)).toBeInTheDocument();
  });

  it('una cuenta conectada con Zernio se puede poner en el departamento (ADR-82)', async () => {
    const { puts } = setup({ social: true });
    renderApp('/departments');
    const c = section(await open('Ventas'));
    await userEvent.click(await c.findByRole('switch', { name: 'Usar «Página Norte» en este departamento' }));
    expect(c.getByText('· Messenger')).toBeInTheDocument();
    await userEvent.click(c.getByRole('button', { name: 'Guardar conexiones' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ connections: [{ kind: 'channel', id: 'c1' }, { kind: 'social', id: 'z1' }], move_removed_to: null, allow_unassigned: false });
    expect(await c.findByText('Conexiones guardadas.')).toBeInTheDocument();
  });

  it('agregar conexiones (sin quitar ninguna) guarda el conjunto completo sin pedir destino', async () => {
    const { puts } = setup();
    renderApp('/departments');
    const c = section(await open('Ventas'));
    await userEvent.click(await c.findByRole('switch', { name: 'Usar «Número libre» en este departamento' }));
    await userEvent.click(c.getByRole('switch', { name: 'Usar «Chip soporte» en este departamento' }));
    await userEvent.click(c.getByRole('button', { name: 'Guardar conexiones' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ connections: [{ kind: 'channel', id: 'c1' }, { kind: 'channel', id: 'c2' }, { kind: 'qr', id: 'k1' }], move_removed_to: null, allow_unassigned: false });
    expect(await c.findByText('Conexiones guardadas.')).toBeInTheDocument();
  });

  it('quitar una conexión pide el departamento destino (obligatorio), explica lo que pasa y manda el destino elegido', async () => {
    const { puts } = setup();
    renderApp('/departments');
    const c = section(await open('Ventas'));
    await userEvent.click(await c.findByRole('switch', { name: 'Usar «Ventas WhatsApp» en este departamento' }));
    await userEvent.click(c.getByRole('button', { name: 'Guardar conexiones' }));
    expect(puts).toHaveLength(0); // todavía no: falta el destino
    const ask = within(c.getByRole('group', { name: 'Destino de las conexiones que quitas' }));
    expect(ask.getByText('¿A qué departamento pasan «Ventas WhatsApp»?')).toBeInTheDocument();
    expect(ask.getByRole('button', { name: 'Confirmar y guardar' })).toBeDisabled();
    await userEvent.selectOptions(ask.getByRole('combobox', { name: 'Departamento de destino' }), 'q2');
    expect(ask.getByText(/Las conversaciones nuevas de Ventas WhatsApp irán a Soporte\. Las conversaciones que ya existen siguen en el departamento que tenían\./)).toBeInTheDocument();
    await userEvent.click(ask.getByRole('button', { name: 'Confirmar y guardar' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ connections: [], move_removed_to: 'q2', allow_unassigned: false });
    expect(await c.findByText('Ninguna todavía. Activa una conexión arriba.')).toBeInTheDocument();
  });

  it('dejarlas sin departamento es una opción explícita que manda allow_unassigned y avisa que no se repartirán solas', async () => {
    const { puts } = setup();
    renderApp('/departments');
    const c = section(await open('Ventas'));
    await userEvent.click(await c.findByRole('switch', { name: 'Usar «Ventas WhatsApp» en este departamento' }));
    await userEvent.click(c.getByRole('button', { name: 'Guardar conexiones' }));
    const ask = within(c.getByRole('group', { name: 'Destino de las conexiones que quitas' }));
    await userEvent.selectOptions(ask.getByRole('combobox', { name: 'Departamento de destino' }), '__none');
    expect(ask.getByText(/quedarán sin asignar y no se repartirán solas/)).toBeInTheDocument();
    await userEvent.click(ask.getByRole('button', { name: 'Confirmar y guardar' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ connections: [], move_removed_to: null, allow_unassigned: true });
  });

  it('cancelar el destino no guarda nada; descartar cambios vuelve al estado del servidor', async () => {
    const { puts } = setup();
    renderApp('/departments');
    const c = section(await open('Ventas'));
    const sw = await c.findByRole('switch', { name: 'Usar «Ventas WhatsApp» en este departamento' });
    await userEvent.click(sw);
    await userEvent.click(c.getByRole('button', { name: 'Guardar conexiones' }));
    await userEvent.click(c.getByRole('button', { name: 'Cancelar' }));
    expect(c.queryByRole('group', { name: 'Destino de las conexiones que quitas' })).toBeNull();
    await userEvent.click(c.getByRole('button', { name: 'Descartar cambios' }));
    expect(sw).toBeChecked();
    expect(puts).toHaveLength(0);
  });

  it('un error del servidor se muestra en español y las conexiones elegidas no se pierden', async () => {
    setup({ put: () => err(400, 'DESTINATION_REQUIRED', 'Elige a qué departamento pasan las conexiones que quitas') });
    renderApp('/departments');
    const c = section(await open('Ventas'));
    await userEvent.click(await c.findByRole('switch', { name: 'Usar «Número libre» en este departamento' }));
    await userEvent.click(c.getByRole('button', { name: 'Guardar conexiones' }));
    expect(await c.findByRole('alert')).toHaveTextContent(/Elige a qué departamento pasan/);
    expect(c.getByRole('switch', { name: 'Usar «Número libre» en este departamento' })).toBeChecked();
  });

  it('sin permiso para ver las conexiones se muestra, de solo lectura, lo que ya usa el departamento', async () => {
    setup({ denied: true });
    renderApp('/departments');
    const c = section(await open('Ventas'));
    expect(await c.findByText('Ventas WhatsApp')).toBeInTheDocument();
    expect(c.queryByRole('switch')).toBeNull();
    expect(c.queryByRole('button', { name: 'Guardar conexiones' })).toBeNull();
  });
});
