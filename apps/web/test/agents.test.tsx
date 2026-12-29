import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, AgentCard, AgentOptions, AgentPreview, TestTurn } from '../src/features/agents/useAgents';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, type Call, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const AT = '2026-10-26T15:00:00.000Z';
const card = (over: Partial<AgentCard> = {}): AgentCard => ({ id: 'a1', name: 'Sofía', role: 'Asesora de ventas', photo_url: null, cover: 'violet', active: false, model: 'gpt-4o-mini', channels: [], documents: 0, chunks: 0, created_at: AT, ...over });
const agent = (over: Partial<Agent> = {}): Agent => ({
  ...card(),
  temperature: 0.3,
  max_tokens: 500,
  max_chars: 800,
  personality: 'Cálida y cercana',
  objective: '',
  extra_info: '',
  show_source: false,
  split_enabled: false,
  split_blocks: 2,
  transfer_enabled: true,
  transfer_queue_id: null,
  always_on: true,
  capture_fields: [],
  tasks_enabled: false,
  handoff_summary_enabled: false,
  suggestions_enabled: false,
  read_images: false,
  transcribe_audio: false,
  document_ids: [],
  channel_ids: [],
  readiness: { instructions: true, documents: false, channel: false },
  updated_at: AT,
  ...over,
});
const OPTIONS: AgentOptions = {
  models: ['gpt-4o-mini', 'gpt-4.1-mini'],
  vision_models: ['gpt-4o-mini'],
  transcription_available: true,
  covers: ['violet', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'slate'],
  limits: { max_agents: 20, max_photo_bytes: 2 * 1024 * 1024, max_chunks: 5000, max_capture_fields: 10 },
  variables: [{ key: 'primer_nombre', label: 'Primer nombre del contacto', example: 'Ana', kind: 'builtin' }, { key: 'contact.ciudad', label: 'Ciudad', example: '', kind: 'custom' }],
  channels: [{ id: 'c1', name: 'WhatsApp Norte', provider: 'meta_cloud', status: 'active', agent: null }, { id: 'c2', name: 'GoHighLevel', provider: 'ghl', status: 'active', agent: { id: 'a9', name: 'Marcos' } }],
  queues: [{ id: 'q1', name: 'Ventas' }],
  capture_options: [{ key: 'ciudad', name: 'Ciudad', type: 'text' }, { key: 'interes', name: 'Interés', type: 'select' }],
  documents: [{ id: 'd1', name: 'horarios.txt', status: 'ready', chunk_count: 3000, active: true }, { id: 'd2', name: 'precios.csv', status: 'ready', chunk_count: 2500, active: true }, { id: 'd3', name: 'nuevo.pdf', status: 'processing', chunk_count: 0, active: true }],
};

interface World { agents: Agent[]; calls: Record<string, Call[]>; options: AgentOptions; preview?: AgentPreview; patchFails?: () => ReturnType<Handler>; turn?: (c: Call) => ReturnType<Handler> }
const world = (over: Partial<World> = {}): World => ({ agents: [agent()], calls: {}, options: OPTIONS, ...over });
const rec = (w: World, k: string, c: Call): void => { (w.calls[k] ??= []).push(c); };
const cards = (w: World): AgentCard[] => w.agents.map((a) => ({ id: a.id, name: a.name, role: a.role, photo_url: a.photo_url, cover: a.cover, active: a.active, model: a.model, channels: a.channels, documents: a.document_ids.length, chunks: a.chunks, created_at: a.created_at }));

function server(w: World): Record<string, Handler> {
  const cur = (): Agent => w.agents[0]!;
  const set = (next: Agent): Agent => { w.agents = [next, ...w.agents.slice(1)]; return next; };
  return {
    ...authed(ME_ADMIN),
    'GET /custom-fields': () => ({ body: { items: [], access: { manage: true } } }), // el menú muestra «Agentes IA» a quien administra
    'GET /agents': () => ({ body: { items: cards(w), limits: { max_agents: 20 } } }),
    'GET /agents/options': () => ({ body: w.options }),
    'POST /agents': (c) => {
      rec(w, 'create', c);
      const b = c.body as { name: string; role?: string | null };
      const a = agent({ id: 'a2', name: b.name, role: b.role ?? null, personality: '', readiness: { instructions: false, documents: false, channel: false } });
      w.agents = [...w.agents, a];
      return { status: 201, body: a };
    },
    'GET /agents/a1': () => ({ body: cur() }),
    'GET /agents/a2': () => ({ body: w.agents.find((x) => x.id === 'a2') }),
    'PATCH /agents/a1': (c) => {
      rec(w, 'patch', c);
      if (w.patchFails) return w.patchFails();
      return { body: set({ ...cur(), ...(c.body as object), updated_at: new Date().toISOString() }) };
    },
    'PUT /agents/a1/documents': (c) => { rec(w, 'documents', c); const ids = (c.body as { document_ids: string[] }).document_ids; return { body: set({ ...cur(), document_ids: ids }) }; },
    'PUT /agents/a1/channels': (c) => { rec(w, 'channels', c); const ids = (c.body as { channel_ids: string[] }).channel_ids; return { body: set({ ...cur(), channel_ids: ids, channels: w.options.channels.filter((x) => ids.includes(x.id)).map((x) => ({ id: x.id, name: x.name })) }) }; },
    'PUT /agents/a1/appointment-types': (c) => { rec(w, 'types', c); const ids = (c.body as { type_ids: string[] }).type_ids; return { body: set({ ...cur(), appointment_type_ids: ids }) }; },
    'PUT /agents/a1/photo': (c) => { rec(w, 'photo', c); return { body: set({ ...cur(), photo_url: 'https://fake-storage.test/foto.png' }) }; },
    'DELETE /agents/a1/photo': (c) => { rec(w, 'photoDelete', c); return { body: set({ ...cur(), photo_url: null }) }; },
    'DELETE /agents/a1': (c) => { rec(w, 'delete', c); w.agents = []; return { body: { id: 'a1', deleted: true } }; },
    'POST /agents/preview': (c) => { rec(w, 'preview', c); return { body: w.preview ?? { system: 'Eres Sofía.\n\nREGLAS\n- No inventes', missing: [], unknown: [], contact: null } }; },
    'POST /agents/a1/test': (c) => { rec(w, 'test', c); return w.turn ? w.turn(c) : { body: turn() }; },
    'GET /contacts': (c) => { rec(w, 'contacts', c); return { body: { items: [{ id: 'k1', name: 'Lucía Paredes' }] } }; },
  };
}
const turn = (over: Partial<TestTurn> = {}): TestTurn => ({
  replies: ['Atendemos de lunes a viernes de 9 a 18 horas.'],
  trace: { search: { query: 'horario', grounded: true, results: [{ document: 'horarios.txt', score: 0.62 }] }, missing_variables: [], model: { name: 'gpt-4o-mini', tokens_in: 300, tokens_out: 20 }, split: false, trimmed: false },
  credits_used: 2,
  remaining_today: 99,
  contact: null,
  ...over,
});
const open = async (name = 'Sofía') => {
  await userEvent.click(await screen.findByRole('button', { name: `Abrir el agente ${name}` }));
  return within(await screen.findByRole('dialog', { name: `Agente ${name}` }));
};
const goTab = async (d: ReturnType<typeof within>, name: string) => userEvent.click(d.getByRole('tab', { name }));

describe('Agentes IA · galería', () => {
  it('muestra las tarjetas con estado, conexiones, documentos y modelo; el menú tiene «Agentes IA»', async () => {
    const w = world({ agents: [agent({ active: true, channels: [{ id: 'c1', name: 'WhatsApp Norte' }], document_ids: ['d1', 'd2'] }), agent({ id: 'a3', name: 'Marcos', role: null, channels: [] })] });
    mockApi(server(w));
    renderApp('/agents');
    const list = within(await screen.findByRole('list', { name: 'Agentes' }));
    expect(list.getAllByRole('listitem')).toHaveLength(2);
    const sofia = within(list.getByRole('button', { name: 'Abrir el agente Sofía' }));
    expect(sofia.getByText('Activo')).toBeInTheDocument();
    expect(sofia.getByText('WhatsApp Norte')).toBeInTheDocument();
    expect(sofia.getByText(/2 documentos · gpt-4o-mini/)).toBeInTheDocument();
    const marcos = within(list.getByRole('button', { name: 'Abrir el agente Marcos' }));
    expect(marcos.getByText('Apagado')).toBeInTheDocument();
    expect(marcos.getByText('Sin conexión')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Agentes IA' })).toHaveAttribute('href', '/agents');
  });

  it('sin agentes invita a crear el primero; «Nuevo agente» pide nombre, crea y abre sus instrucciones', async () => {
    const w = world({ agents: [] });
    mockApi(server(w));
    renderApp('/agents');
    expect(await screen.findByText(/Aún no tienes agentes/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Nuevo agente' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Nuevo agente' }));
    await userEvent.click(dlg.getByRole('button', { name: 'Crear agente' }));
    expect(await dlg.findByRole('alert')).toHaveTextContent('Escribe el nombre del agente.');
    expect(w.calls['create']).toBeUndefined();
    await userEvent.type(dlg.getByLabelText(/Nombre/), 'Lucía');
    await userEvent.type(dlg.getByLabelText('¿Qué hace?'), 'Soporte');
    await userEvent.click(dlg.getByRole('button', { name: 'Crear agente' }));
    await waitFor(() => expect(w.calls['create']![0]!.body).toEqual({ name: 'Lucía', role: 'Soporte' }));
    const agentDlg = within(await screen.findByRole('dialog', { name: 'Agente Lucía' }));
    expect(await agentDlg.findByLabelText('Personalidad')).toBeInTheDocument(); // un agente recién creado abre en «Instrucciones»
  });

  it('un nombre repetido muestra el motivo del servidor', async () => {
    const w = world({ agents: [] });
    const routes = server(w);
    routes['POST /agents'] = () => err(409, 'AGENT_EXISTS', 'Ya tienes un agente con ese nombre');
    mockApi(routes);
    renderApp('/agents');
    await userEvent.click(await screen.findByRole('button', { name: 'Nuevo agente' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Nuevo agente' }));
    await userEvent.type(dlg.getByLabelText(/Nombre/), 'Sofía');
    await userEvent.click(dlg.getByRole('button', { name: 'Crear agente' }));
    expect(await dlg.findByText('Ya tienes un agente con ese nombre')).toBeInTheDocument();
  });
});

describe('Agentes IA · General', () => {
  it('muestra los ajustes y los pendientes; guardar manda todos los campos; un error del servidor se ve (activar sin instrucciones)', async () => {
    const w = world({ agents: [agent({ personality: '', readiness: { instructions: false, documents: false, channel: false } })] });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    expect(await d.findByLabelText(/Nombre/)).toHaveValue('Sofía');
    expect(d.getByLabelText('Modelo de IA')).toHaveValue('gpt-4o-mini');
    const status = within(d.getByRole('region', { name: 'Estado del agente' }));
    expect(status.getAllByText('Falta')).toHaveLength(3);
    await userEvent.type(d.getByLabelText(/Nombre/), ' V');
    await userEvent.selectOptions(d.getByLabelText('Modelo de IA'), 'gpt-4.1-mini');
    await userEvent.click(d.getByRole('radio', { name: 'Rosa' }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ name: 'Sofía V', role: 'Asesora de ventas', cover: 'rose', model: 'gpt-4.1-mini', temperature: 0.3, max_tokens: 500, max_chars: 800, active: false }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
    w.patchFails = () => err(409, 'AGENT_INCOMPLETE', 'Escribe la personalidad o el objetivo del agente antes de activarlo');
    await userEvent.click(d.getByLabelText('Agente activo'));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByRole('alert')).toHaveTextContent('antes de activarlo');
  });

  it('valida antes de enviar: nombre vacío y rangos', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await userEvent.clear(await d.findByLabelText(/Nombre/));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByRole('alert')).toHaveTextContent('Escribe el nombre del agente.');
    await userEvent.type(d.getByLabelText(/Nombre/), 'Sofía');
    await userEvent.clear(d.getByLabelText('Creatividad (0 a 1,5)'));
    await userEvent.type(d.getByLabelText('Creatividad (0 a 1,5)'), '3');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByRole('alert')).toHaveTextContent('entre 0 y 1,5');
    expect(w.calls['patch']).toBeUndefined();
  });

  it('subir la foto manda el archivo tal cual y la tarjeta muestra la imagen; quitarla vuelve a las iniciales', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await userEvent.upload(await d.findByLabelText('Elegir foto'), new File([new Uint8Array(1500)], 'foto.png', { type: 'image/png' }));
    await waitFor(() => expect(w.calls['photo']).toHaveLength(1));
    expect(w.calls['photo']![0]!.body).toEqual({ raw_bytes: 1500 });
    expect(w.calls['photo']![0]!.headers['content-type']).toBe('application/octet-stream');
    expect(await d.findByRole('button', { name: 'Cambiar foto' })).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Quitar foto' }));
    await waitFor(() => expect(w.calls['photoDelete']).toHaveLength(1));
    expect(await d.findByRole('button', { name: 'Subir foto' })).toBeInTheDocument();
  });

  it('una foto rechazada muestra el motivo', async () => {
    const w = world();
    const routes = server(w);
    routes['PUT /agents/a1/photo'] = () => err(415, 'AGENT_PHOTO_UNSUPPORTED', 'La foto debe ser una imagen JPEG, PNG o WebP');
    mockApi(routes);
    renderApp('/agents');
    const d = await open();
    await userEvent.setup({ applyAccept: false }).upload(await d.findByLabelText('Elegir foto'), new File(['x'], 'raro.gif', { type: 'image/gif' }));
    expect(await d.findByText('La foto debe ser una imagen JPEG, PNG o WebP')).toBeInTheDocument();
  });
});

describe('Agentes IA · Instrucciones', () => {
  it('guarda los tres bloques; una variable de la lista se inserta en el bloque donde se estaba escribiendo', async () => {
    const w = world({ agents: [agent({ personality: '', objective: 'Agendar' })] });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Instrucciones');
    const pers = await d.findByLabelText('Personalidad');
    await userEvent.type(pers, 'Hola ');
    await userEvent.click(d.getByRole('button', { name: '{{primer_nombre}}' }));
    expect(pers).toHaveValue('Hola {{primer_nombre}}');
    await userEvent.click(d.getByLabelText('Información adicional'));
    await userEvent.click(d.getByRole('button', { name: '{{contact.ciudad}}' }));
    expect(d.getByLabelText('Información adicional')).toHaveValue('{{contact.ciudad}}');
    await userEvent.click(d.getByRole('button', { name: 'Guardar instrucciones' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ personality: 'Hola {{primer_nombre}}', objective: 'Agendar', extra_info: '{{contact.ciudad}}' }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('una variable inexistente se rechaza con el motivo del servidor', async () => {
    const w = world();
    w.patchFails = () => ({ status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'x', request_id: 'r', details: [{ path: 'personality', code: 'unknown_variable', message: 'La variable «{{apodo}}» no existe.' }] } } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Instrucciones');
    await userEvent.click(await d.findByRole('button', { name: 'Guardar instrucciones' }));
    expect(await d.findByRole('alert')).toBeInTheDocument();
  });

  it('la vista previa muestra lo que recibiría el agente con las variables llenas y avisa lo que falta o no existe; se puede probar con un contacto real', async () => {
    const w = world({ preview: { system: 'Eres Sofía.\n\nPERSONALIDAD\nTrata de tú a Lucía.\n\nREGLAS\n- No inventes', missing: ['contact.ciudad'], unknown: ['apodo'], contact: { id: 'k1', name: 'Lucía Paredes' } } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Instrucciones');
    const box = within(await d.findByRole('region', { name: 'Vista previa' }));
    await userEvent.type(box.getByLabelText('Buscar un contacto'), 'luc');
    await userEvent.click(await box.findByRole('button', { name: 'Lucía Paredes' }));
    expect(box.getByText('Lucía Paredes')).toBeInTheDocument();
    await userEvent.click(box.getByRole('button', { name: 'Ver vista previa' }));
    await waitFor(() => expect(w.calls['preview']![0]!.body).toEqual({ agent_id: 'a1', personality: 'Cálida y cercana', objective: '', extra_info: '', contact_id: 'k1' }));
    expect(await box.findByLabelText('Mensaje de sistema')).toHaveTextContent('Trata de tú a Lucía.');
    expect(box.getByText(/no existen o no se permiten: \{\{apodo\}\}/)).toBeInTheDocument();
    expect(box.getByText(/no tiene datos para: \{\{contact.ciudad\}\}/)).toBeInTheDocument();
    expect(w.calls['contacts']!.some((c) => c.query.get('q') === 'luc')).toBe(true);
  });
});

describe('Agentes IA · Conocimiento', () => {
  it('elegir documentos suma fragmentos contra el tope; guardar manda la lista y, si cambió, «mostrar fuente»', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Conocimiento');
    const list = within(await d.findByRole('list', { name: 'Documentos de la biblioteca' }));
    expect(list.getByText('Procesando')).toBeInTheDocument();
    expect(d.getByText('0 de 5.000 fragmentos usados')).toBeInTheDocument();
    await userEvent.click(list.getByRole('checkbox', { name: 'Usar «horarios.txt»' }));
    await userEvent.click(list.getByRole('checkbox', { name: 'Usar «precios.csv»' }));
    expect(d.getByText('5.500 de 5.000 fragmentos usados')).toHaveClass('text-crit'); // pasa del tope: se avisa en rojo
    await userEvent.click(list.getByRole('checkbox', { name: 'Usar «precios.csv»' }));
    await userEvent.click(d.getByLabelText('Mostrar de qué documento sale cada dato'));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['documents']![0]!.body).toEqual({ document_ids: ['d1'] }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ show_source: true }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('el servidor puede rechazar por el tope y se muestra el motivo; con la biblioteca vacía lo explica', async () => {
    const w = world();
    const routes = server(w);
    routes['PUT /agents/a1/documents'] = () => err(409, 'AGENT_CHUNK_LIMIT', 'Los documentos elegidos suman 5.500 fragmentos y un agente puede usar hasta 5.000: quita alguno');
    mockApi(routes);
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Conocimiento');
    await userEvent.click(await d.findByRole('checkbox', { name: 'Usar «horarios.txt»' }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText(/un agente puede usar hasta 5.000/)).toBeInTheDocument();
  });

  it('sin documentos en la biblioteca lo dice', async () => {
    mockApi(server(world({ options: { ...OPTIONS, documents: [] } })));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Conocimiento');
    expect(await d.findByText(/Tu biblioteca está vacía/)).toBeInTheDocument();
  });
});

describe('Agentes IA · Comportamiento', () => {
  it('guarda los ajustes y las conexiones; la conexión de otro agente aparece bloqueada con su nombre', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const conns = within(await d.findByRole('region', { name: 'Conexiones' }));
    expect(conns.getByRole('checkbox', { name: 'Atender «GoHighLevel»' })).toBeDisabled();
    expect(conns.getByText('Lo atiende Marcos')).toBeInTheDocument();
    await userEvent.click(d.getByLabelText('Dividir las respuestas largas en varios mensajes'));
    await userEvent.selectOptions(d.getByLabelText('Máximo de mensajes por respuesta'), '4');
    await userEvent.selectOptions(d.getByLabelText('Departamento al que pasa'), 'q1');
    await userEvent.click(d.getByLabelText(/Responder a toda hora/));
    await userEvent.click(conns.getByRole('checkbox', { name: 'Atender «WhatsApp Norte»' }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toEqual({ reply_delay_seconds: 0, split_enabled: true, split_blocks: 4, transfer_enabled: true, transfer_queue_id: 'q1', always_on: false, capture_fields: [], tasks_enabled: false, update_name_enabled: false, qualify_enabled: false, qualify_notes: '', pipeline_enabled: false, pipeline_create: false, pipeline_stages: [], handoff_summary_enabled: false, suggestions_enabled: false, read_images: false, transcribe_audio: false, audio_fallback_text: null, share_products_enabled: false, share_prices: false, agenda_enabled: false, agenda_mode: 'owner', agenda_id: null }));
    await waitFor(() => expect(w.calls['channels']![0]!.body).toEqual({ channel_ids: ['c1'] }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('«Leer imágenes» (v13 S5): trae el aviso de privacidad, está apagado por omisión, se guarda y solo se ofrece con un modelo con visión', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const sec = within(await d.findByRole('region', { name: 'Qué puede entender el cliente' }));
    const sw = sec.getByRole('switch', { name: 'Leer imágenes' });
    expect(sw).not.toBeChecked();
    expect(sw).toBeEnabled();
    expect(sec.getByText(/se enviarán al proveedor de IA \(OpenAI\) para procesarse/)).toBeInTheDocument();
    expect(sec.getByText(/hasta 3 imágenes por mensaje/)).toBeInTheDocument();
    await userEvent.click(sw);
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ read_images: true }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('«Escuchar audios» (v13 S5b): se activa y se guarda; sin modelo de transcripción en la plataforma queda desactivado y lo explica; el aviso de privacidad cubre imágenes y audios', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const sec = within(await d.findByRole('region', { name: 'Qué puede entender el cliente' }));
    const sw = sec.getByRole('switch', { name: 'Escuchar audios' });
    expect(sw).not.toBeChecked();
    expect(sw).toBeEnabled();
    expect(sec.getByText(/Las imágenes y los audios que el cliente envíe se enviarán al proveedor de IA \(OpenAI\)/)).toBeInTheDocument();
    await userEvent.click(sw);
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ transcribe_audio: true }));
  });

  it('«Avisar al cliente cuando no pueda escuchar» viene apagado; al activarlo propone un texto y lo guarda', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const box = await d.findByRole('checkbox', { name: 'Avisar al cliente cuando no pueda escuchar un audio' });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    expect(d.getByRole('textbox', { name: 'Texto para el cliente' })).toHaveValue('Por ahora no puedo escuchar audios, ¿me lo escribes?');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ audio_fallback_text: 'Por ahora no puedo escuchar audios, ¿me lo escribes?' }));
  });

  it('sin modelo de transcripción cargado «Escuchar audios» queda desactivado y dice qué falta', async () => {
    const w = world({ options: { ...OPTIONS, transcription_available: false } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const sec = within(await d.findByRole('region', { name: 'Qué puede entender el cliente' }));
    expect(sec.getByRole('switch', { name: 'Escuchar audios' })).toBeDisabled();
    expect(sec.getByText(/Todavía no hay un modelo de transcripción cargado/)).toBeInTheDocument();
  });

  it('con un modelo sin visión «Leer imágenes» queda desactivado y explica qué hacer', async () => {
    const w = world({ agents: [agent({ model: 'gpt-4.1-mini' })] });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const sec = within(await d.findByRole('region', { name: 'Qué puede entender el cliente' }));
    expect(sec.getByRole('switch', { name: 'Leer imágenes' })).toBeDisabled();
    expect(sec.getByText(/El modelo de este agente \(gpt-4\.1-mini\) no entiende imágenes/)).toBeInTheDocument();
  });

  it('un error del servidor al guardar «Leer imágenes» se muestra', async () => {
    const w = world();
    const routes = server(w);
    routes['PATCH /agents/a1'] = () => err(409, 'MODEL_NO_VISION', 'El modelo de este agente no entiende imágenes');
    mockApi(routes);
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    await userEvent.click(await d.findByRole('switch', { name: 'Leer imágenes' }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText(/no entiende imágenes/)).toBeInTheDocument();
  });

  it('elegir qué campos puede llenar el agente y si crea tareas se guarda; sin campos personalizados lo explica', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const data = within(await d.findByRole('region', { name: 'Datos y tareas' }));
    expect(data.getByText(/nunca pisa lo que escribió una persona/)).toBeInTheDocument();
    await userEvent.click(data.getByRole('checkbox', { name: 'Puede llenar «Ciudad»' }));
    await userEvent.click(data.getByRole('checkbox', { name: 'Puede llenar «Interés»' }));
    await userEvent.click(data.getByRole('checkbox', { name: 'Puede llenar «Interés»' })); // lo quita otra vez
    await userEvent.click(data.getByLabelText(/Puede crear tareas de seguimiento/));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ capture_fields: ['ciudad'], tasks_enabled: true }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('un campo archivado que el agente aún tenía guardado no se vuelve a mandar al guardar', async () => {
    const w = world({ agents: [agent({ capture_fields: ['ciudad', 'area_de_interes'] })] });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    await userEvent.click(await d.findByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ capture_fields: ['ciudad'] }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('«Etapas de venta» viene apagada; al encenderla se marcan etapas con su «cuándo» y se guarda sin las que ya no existen', async () => {
    const w = world({ options: { ...OPTIONS, pipelines: [{ id: 'p1', name: 'Ventas', stages: [{ id: 's1', name: 'Contactado' }, { id: 's2', name: 'Calificado' }] }] }, agents: [agent({ pipeline_stages: [{ stage_id: 'borrada', when: 'antes' }] })] });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const zone = within(d.getByRole('region', { name: 'Etapas de venta' }));
    const on = zone.getByRole('switch', { name: 'Conoce la etapa del cliente y puede avanzarlo' });
    expect(on).not.toBeChecked();
    expect(zone.queryByRole('checkbox', { name: 'Puede avanzar a «Calificado»' })).toBeNull();
    await userEvent.click(on);
    await userEvent.click(zone.getByRole('checkbox', { name: 'Puede avanzar a «Calificado»' }));
    await userEvent.type(zone.getByRole('textbox', { name: 'Cuándo avanzar a «Calificado»' }), 'dice su presupuesto');
    await userEvent.click(zone.getByRole('checkbox', { name: /Crear la oportunidad/ }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ pipeline_enabled: true, pipeline_create: true, pipeline_stages: [{ stage_id: 's2', when: 'dice su presupuesto' }] }));
  });

  it('«Actualizar el nombre del contacto» viene apagada, explica su límite y se guarda al encenderla', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const data = within(await d.findByRole('region', { name: 'Datos y tareas' }));
    const box = data.getByRole('checkbox', { name: /Actualizar el nombre del contacto/ });
    expect(box).not.toBeChecked();
    expect(data.getByText(/no lo escribió una persona/)).toBeInTheDocument();
    await userEvent.click(box);
    expect(box).toBeChecked();
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ update_name_enabled: true }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('«Calificar prospectos» (ADR-102) está apagado por omisión y se guarda con la aclaración del negocio', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await userEvent.click(d.getByRole('tab', { name: 'Comportamiento' }));
    const box = d.getByRole('switch', { name: 'Calificar prospectos' });
    expect(box).not.toBeChecked();
    expect(d.queryByLabelText(/Qué cuenta en este negocio/)).toBeNull();
    await userEvent.click(box);
    await userEvent.type(d.getByLabelText(/Qué cuenta en este negocio/), 'Cuentan los cursos');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ qualify_enabled: true, qualify_notes: 'Cuentan los cursos' }));
  });

  it('sin campos personalizados en la empresa explica dónde crearlos', async () => {
    const w = world({ options: { ...OPTIONS, capture_options: [] } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    expect(await d.findByText(/Crea campos personalizados en Configuración › Campos personalizados/)).toBeInTheDocument();
  });

  it('un agente con límite de campos alcanzado bloquea los demás', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ key: `c${i}`, name: `Campo ${i}`, type: 'text' }));
    const w = world({ agents: [agent({ capture_fields: many.slice(0, 10).map((m) => m.key) })], options: { ...OPTIONS, capture_options: [...many, { key: 'extra', name: 'Extra', type: 'text' }] } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    expect(await d.findByRole('checkbox', { name: 'Puede llenar «Extra»' })).toBeDisabled();
    expect(d.getByRole('checkbox', { name: 'Puede llenar «Campo 0»' })).toBeEnabled();
  });

  it('apagar «pasar con una persona» quital departamento; un conflicto de conexión se muestra', async () => {
    const w = world({ agents: [agent({ transfer_queue_id: 'q1' })] });
    const routes = server(w);
    routes['PUT /agents/a1/channels'] = () => err(409, 'CHANNEL_HAS_AGENT', 'Una de esas conexiones ya la atiende el agente «Marcos»: quítasela primero');
    mockApi(routes);
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    await userEvent.click(await d.findByLabelText('Puede pasar la conversación a una persona del equipo'));
    expect(d.queryByLabelText('Departamento al que pasa')).toBeNull();
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ transfer_enabled: false, transfer_queue_id: null }));
    expect(await d.findByText(/ya la atiende el agente «Marcos»/)).toBeInTheDocument();
  });

  it('V29: un agente con una conexión eliminada en channel_ids guarda sin mandarla (solo viajan las vivas)', async () => {
    const w = world({ agents: [agent({ channel_ids: ['c1', 'fantasma'], channels: [{ id: 'c1', name: 'WhatsApp Norte' }] })] });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['channels']![0]!.body).toEqual({ channel_ids: ['c1'] }));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });

  it('V29: un VALIDATION_ERROR con un motivo redactado por el servidor lo muestra; el genérico automático sigue siendo «Revisa los datos ingresados»', async () => {
    const w = world({ agents: [agent()] });
    const routes = server(w);
    routes['PUT /agents/a1/channels'] = () => ({ status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'x', request_id: 'req_1', details: [{ path: 'channel_ids', code: 'not_found', message: 'Alguna de las conexiones ya no existe' }] } } });
    mockApi(routes);
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Alguna de las conexiones ya no existe')).toBeInTheDocument();
    routes['PUT /agents/a1/channels'] = () => ({ status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'x', request_id: 'req_1', details: [{ path: 'channel_ids', code: 'invalid_type', message: 'Invalid input: expected array' }] } } });
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText('Revisa los datos ingresados.')).toBeInTheDocument();
  });
});

describe('Agentes IA · fotos de productos (V26)', () => {
  it('sin productos con fotos la opción está desactivada y se explica dónde prepararlas; el precio depende de la primera', async () => {
    const w = world({ options: { ...OPTIONS, shareable_products: 0 } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const s = within(await d.findByRole('region', { name: 'Fotos de productos' }));
    expect(s.getByRole('switch', { name: 'Puede enviar fotos de los productos del departamento' })).toBeDisabled();
    expect(s.getByRole('switch', { name: 'Incluir el precio en el pie de la foto' })).toBeDisabled();
    expect(s.getByText(/Todavía ningún producto activo tiene fotos disponibles para la IA/)).toBeInTheDocument();
  });

  it('con productos se activa, con o sin precio, y se guarda', async () => {
    const w = world({ options: { ...OPTIONS, shareable_products: 2 } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const s = within(await d.findByRole('region', { name: 'Fotos de productos' }));
    expect(s.getByText('2 productos tienen fotos disponibles para la IA.')).toBeInTheDocument();
    await userEvent.click(s.getByRole('switch', { name: 'Puede enviar fotos de los productos del departamento' }));
    await userEvent.click(s.getByRole('switch', { name: 'Incluir el precio en el pie de la foto' }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ share_products_enabled: true, share_prices: true }));
  });

  it('si ya estaba activada se puede apagar aunque no quede ningún producto con fotos', async () => {
    const w = world({ agents: [agent({ share_products_enabled: true })], options: { ...OPTIONS, shareable_products: 0 } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const toggle = await d.findByRole('switch', { name: 'Puede enviar fotos de los productos del departamento' });
    expect(toggle).toBeEnabled();
    await userEvent.click(toggle);
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ share_products_enabled: false }));
  });
});

describe('Agentes IA · simulador con fotos (V26)', () => {
  const options = { ...OPTIONS, queues: [{ id: 'q1', name: 'Ventas' }, { id: 'q2', name: 'Soporte' }], channels: [{ id: 'c1', name: 'WhatsApp Norte', provider: 'meta_cloud', status: 'active', queue_id: 'q2', agent: { id: 'a1', name: 'Sofía' } }] };
  const turn = (over: Partial<TestTurn> = {}): TestTurn => ({ replies: ['Claro, te envío las fotos.'], trace: { search: { query: 'x', grounded: false, results: [] }, missing_variables: [], model: { name: 'gpt-4o-mini', tokens_in: 10, tokens_out: 5 }, split: false, trimmed: false, tool_calls: [{ tool: 'share_product_photos', outcome: 'simulated', detail: 'se enviarán 1 foto de «Corte» después de tu respuesta' }], catalog_products: 1 }, credits_used: 1, remaining_today: 9, contact: null, photos: [{ asset_id: 'f1', product: 'Corte', caption: 'Corte' }], photos_blocked: null, ...over });
  const send = async (d: Awaited<ReturnType<typeof open>>) => {
    await userEvent.type(d.getByLabelText('Mensaje de prueba'), '¿Tienen foto?');
    await userEvent.click(d.getByRole('button', { name: 'Enviar' }));
  };

  it('elige por omisión el departamento de la conexión del agente, lo manda y muestra las fotos que enviaría sin enviarlas', async () => {
    const w = world({ agents: [agent({ share_products_enabled: true })], options, turn: () => ({ body: turn() }) });
    mockApi({ ...server(w), 'GET /library/assets/f1/url': () => ({ body: { url: 'https://files.test/f1', expires_at: AT, kind: 'image', mime_type: 'image/jpeg', name: 'f1.jpg' } }) });
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Probar');
    const select = await d.findByLabelText('Probar como cliente del departamento');
    expect(select).toHaveValue('q2');
    await send(d);
    const list = within(await d.findByRole('list', { name: 'Fotos que enviaría' }));
    await waitFor(() => expect(list.getByRole('img', { name: 'Foto de «Corte»' })).toHaveAttribute('src', 'https://files.test/f1'));
    expect(d.getByText('Fotos que enviaría (no se envía nada)')).toBeInTheDocument();
    expect(w.calls['test']![0]!.body).toMatchObject({ queue_id: 'q2' });
    await userEvent.click(d.getByRole('button', { name: 'Ver qué hizo el agente' }));
    expect(d.getByText('Catálogo ofrecido: 1 producto con fotos.')).toBeInTheDocument();
    expect(d.getByText(/solo podía usar los datos del catálogo/)).toBeInTheDocument();
    expect(d.getByText('Enviar fotos de productos')).toBeInTheDocument();
  });

  it('sin departamento no manda nada de eso; si las fotos no saldrían, dice por qué', async () => {
    const w = world({ agents: [agent({ share_products_enabled: true })], options, turn: () => ({ body: turn({ photos: [], photos_blocked: 'la conversación pasaría a una persona' }) }) });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Probar');
    await userEvent.selectOptions(await d.findByLabelText('Probar como cliente del departamento'), '');
    await send(d);
    expect(await d.findByText('No enviaría las fotos: la conversación pasaría a una persona.')).toBeInTheDocument();
    expect(d.queryByRole('list', { name: 'Fotos que enviaría' })).toBeNull();
    expect(w.calls['test']![0]!.body).not.toHaveProperty('queue_id');
  });

  it('un agente que no envía fotos no ve el selector', async () => {
    const w = world({ options, turn: () => ({ body: turn({ photos: [] }) }) });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Probar');
    expect(await d.findByLabelText('Mensaje de prueba')).toBeInTheDocument();
    expect(d.queryByLabelText('Probar como cliente del departamento')).toBeNull();
  });
});

describe('Agentes IA · borrar', () => {
  it('pide confirmación; «No» la cancela y «Sí, borrar» lo borra y cierra', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await userEvent.click(await d.findByRole('button', { name: 'Borrar agente' }));
    await userEvent.click(d.getByRole('button', { name: 'No' }));
    expect(w.calls['delete']).toBeUndefined();
    await userEvent.click(d.getByRole('button', { name: 'Borrar agente' }));
    await userEvent.click(d.getByRole('button', { name: 'Sí, borrar' }));
    await waitFor(() => expect(w.calls['delete']).toHaveLength(1));
    expect(await screen.findByText(/Aún no tienes agentes/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Agentes IA · Probar (simulador)', () => {
  const chat = async () => {
    mockApiFor.current();
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Probar');
    return { d, log: within(await d.findByRole('log', { name: 'Conversación de prueba' })) };
  };
  const mockApiFor = { current: () => undefined as unknown };

  it('un atajo envía el mensaje; muestra la respuesta del agente y «qué hizo» con los documentos consultados y el consumo', async () => {
    const w = world();
    mockApiFor.current = () => mockApi(server(w));
    const { d, log } = await chat();
    expect(d.getByText(/no envía mensajes a nadie ni crea contactos/)).toBeInTheDocument();
    expect(d.getByText(/no tiene documentos asignados/)).toBeInTheDocument(); // el agente de la prueba no tiene
    await userEvent.click(d.getByRole('button', { name: '¿Cuál es el horario de atención?' }));
    await waitFor(() => expect(w.calls['test']).toHaveLength(1));
    expect(w.calls['test']![0]!.body).toEqual({ message: '¿Cuál es el horario de atención?', history: [], contact_id: null });
    expect(await log.findByText('Atendemos de lunes a viernes de 9 a 18 horas.')).toBeInTheDocument();
    expect(log.getByText('¿Cuál es el horario de atención?')).toBeInTheDocument();
    await userEvent.click(log.getByRole('button', { name: 'Ver qué hizo el agente' }));
    const trace = within(log.getByRole('list', { name: 'Qué hizo el agente' }));
    expect(trace.getByText('Consultó: horarios.txt (62 %)')).toBeInTheDocument();
    expect(trace.getByText(/gpt-4o-mini · 320 tokens · 2 créditos/)).toBeInTheDocument();
    expect(d.getByText(/2 créditos usados en esta prueba · te quedan 99 mensajes de prueba hoy/)).toBeInTheDocument();
  });

  it('«qué hizo» lista lo que el agente habría hecho con sus herramientas, avisando que solo se simula', async () => {
    const w = world();
    w.turn = () => ({ body: turn({ trace: { ...turn().trace, tool_calls: [{ tool: 'update_contact_fields', outcome: 'simulated', detail: 'guardaría ciudad = Guayaquil' }, { tool: 'create_task', outcome: 'simulated', detail: 'crearía la tarea «Llamar»' }] } }) });
    mockApiFor.current = () => mockApi(server(w));
    const { d, log } = await chat();
    await userEvent.type(d.getByLabelText('Mensaje de prueba'), 'Estoy en Guayaquil, llámenme');
    await userEvent.click(d.getByRole('button', { name: 'Enviar' }));
    await log.findByRole('button', { name: 'Ver qué hizo el agente' });
    await userEvent.click(log.getByRole('button', { name: 'Ver qué hizo el agente' }));
    const trace = within(log.getByRole('list', { name: 'Qué hizo el agente' }));
    expect(trace.getByText(/Guardar datos en la ficha/)).toBeInTheDocument();
    expect(trace.getByText(/guardaría ciudad = Guayaquil/)).toBeInTheDocument();
    expect(trace.getByText(/Crear tarea/)).toBeInTheDocument();
    expect(trace.getAllByText(/solo se simula/)).toHaveLength(2);
  });

  it('sin respaldo lo dice claramente; la conversación se manda como historial en el turno siguiente; las respuestas divididas salen como varios globos', async () => {
    const w = world();
    let n = 0;
    w.turn = () => {
      n += 1;
      return { body: n === 1 ? turn({ replies: ['No tengo ese dato.', 'Te paso con una persona.'], trace: { ...turn().trace, split: true, search: { query: 'x', grounded: false, results: [] } } }) : turn() };
    };
    mockApiFor.current = () => mockApi(server(w));
    const { d, log } = await chat();
    await userEvent.type(d.getByLabelText('Mensaje de prueba'), 'receta de ceviche');
    await userEvent.click(d.getByRole('button', { name: 'Enviar' }));
    expect(await log.findByText('No tengo ese dato.')).toBeInTheDocument();
    expect(log.getByText('Te paso con una persona.')).toBeInTheDocument();
    await userEvent.click(log.getByRole('button', { name: 'Ver qué hizo el agente' }));
    expect(log.getByText(/No encontró respaldo en los documentos/)).toBeInTheDocument();
    expect(log.getByText('Respuesta dividida en 2 mensajes.')).toBeInTheDocument();
    await userEvent.type(d.getByLabelText('Mensaje de prueba'), '¿y el sábado?');
    await userEvent.click(d.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(w.calls['test']).toHaveLength(2));
    expect(w.calls['test']![1]!.body).toEqual({ message: '¿y el sábado?', history: [{ role: 'user', text: 'receta de ceviche' }, { role: 'assistant', text: 'No tengo ese dato.\n\nTe paso con una persona.' }], contact_id: null });
  });

  it('«Probar como» un contacto manda su id; «Nueva conversación» limpia el chat y el consumo', async () => {
    const w = world();
    mockApiFor.current = () => mockApi(server(w));
    const { d, log } = await chat();
    await userEvent.type(d.getByLabelText('Probar como un contacto'), 'luc');
    await userEvent.click(await d.findByRole('button', { name: 'Lucía Paredes' }));
    expect(d.getByText('Lucía Paredes')).toBeInTheDocument();
    await userEvent.type(d.getByLabelText('Mensaje de prueba'), 'Hola');
    await userEvent.click(d.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(w.calls['test']![0]!.body).toEqual({ message: 'Hola', history: [], contact_id: 'k1' }));
    await log.findByText('Atendemos de lunes a viernes de 9 a 18 horas.');
    await userEvent.click(d.getByRole('button', { name: 'Nueva conversación' }));
    expect(log.queryByText('Atendemos de lunes a viernes de 9 a 18 horas.')).toBeNull();
    expect(d.getByText(/0 créditos usados/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Volver al ejemplo' }));
    expect(d.getByLabelText('Probar como un contacto')).toBeInTheDocument();
  });

  it('un error (sin créditos, tope diario, IA no disponible) se muestra y el chat sigue utilizable', async () => {
    const w = world({ agents: [agent({ document_ids: ['d1'], readiness: { instructions: true, documents: true, channel: false } })] });
    w.turn = () => err(409, 'AI_NO_CREDITS', 'No hay créditos suficientes para esta operación');
    mockApiFor.current = () => mockApi(server(w));
    const { d } = await chat();
    expect(d.queryByText(/no tiene documentos asignados/)).toBeNull();
    await userEvent.type(d.getByLabelText('Mensaje de prueba'), 'Hola');
    await userEvent.click(d.getByRole('button', { name: 'Enviar' }));
    expect(await d.findByText('No hay créditos suficientes para esta operación')).toBeInTheDocument();
    w.turn = () => ({ body: turn() });
    await userEvent.type(d.getByLabelText('Mensaje de prueba'), 'Otra vez');
    await userEvent.click(d.getByRole('button', { name: 'Enviar' }));
    expect(await d.findByText('Atendemos de lunes a viernes de 9 a 18 horas.')).toBeInTheDocument();
    expect(d.queryByText('No hay créditos suficientes para esta operación')).toBeNull();
  });
});

describe('Comportamiento · Agenda de citas (V28 PR 6)', () => {
  const agenda = { agendas: [{ id: 'g1', name: 'Sala 1' }], types: [{ id: 't1', name: 'Consulta', modality: 'in_person', ai_can_book: true }, { id: 't2', name: 'Solo personas', modality: 'in_person', ai_can_book: false }] };

  it('se activa, se elige agenda y tipos permitidos y se guarda; un tipo que la IA no puede agendar no se puede marcar', async () => {
    const w = world({ options: { ...OPTIONS, agenda } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const s = within(await d.findByRole('region', { name: 'Agenda' }));
    expect(s.queryByRole('list', { name: 'Tipos de cita' })).not.toBeInTheDocument();
    await userEvent.click(s.getByRole('switch', { name: 'Puede agendar citas' }));
    expect(s.getByRole('checkbox', { name: 'Puede agendar «Solo personas»' })).toBeDisabled();
    expect(s.getByText('La IA no puede agendarlo: actívalo en Configuración › Citas.')).toBeInTheDocument();
    await userEvent.click(s.getByRole('checkbox', { name: 'Puede agendar «Consulta»' }));
    await userEvent.click(s.getByRole('radio', { name: 'Una agenda compartida' }));
    await userEvent.selectOptions(s.getByLabelText('Agenda compartida'), 'g1');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ agenda_enabled: true, agenda_mode: 'shared', agenda_id: 'g1' }));
    await waitFor(() => expect(w.calls['types']![0]!.body).toEqual({ type_ids: ['t1'] }));
  });

  it('con «agenda compartida» sin elegir una, no guarda y lo explica', async () => {
    const w = world({ options: { ...OPTIONS, agenda } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    const s = within(await d.findByRole('region', { name: 'Agenda' }));
    await userEvent.click(s.getByRole('switch', { name: 'Puede agendar citas' }));
    await userEvent.click(s.getByRole('radio', { name: 'Una agenda compartida' }));
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    expect(await d.findByText(/Elige la agenda compartida/)).toBeInTheDocument();
    expect(w.calls['patch']).toBeUndefined();
  });

  it('sin cambiar los tipos no vuelve a mandarlos', async () => {
    const w = world({ agents: [agent({ agenda_enabled: true, appointment_type_ids: ['t1'] })], options: { ...OPTIONS, agenda } });
    mockApi(server(w));
    renderApp('/agents');
    const d = await open();
    await goTab(d, 'Comportamiento');
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']![0]!.body).toMatchObject({ agenda_enabled: true, agenda_mode: 'owner', agenda_id: null }));
    expect(w.calls['types']).toBeUndefined();
  });
});
