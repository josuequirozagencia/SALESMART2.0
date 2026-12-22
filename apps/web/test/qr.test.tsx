import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QrChannel, QrState } from '../src/features/channels/useQrChannels';
import { authed, ME_ADMIN, mockApi, noSocial, renderApp, resetWorld, type Call, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const AT = '2026-10-27T15:00:00.000Z';
const chan = (over: Partial<QrChannel> = {}): QrChannel => ({
  id: 'qc1', provider: 'evolution', is_official: false, name: 'Chip de ventas', state: 'open', phone: '+593990000001', profile_name: 'Negocio', queue_id: null, connected_at: AT, last_event_at: AT,
  down_since: null, last_error: null, volume: { sent_24h: 0 }, catch_up: null, created_at: AT, ...over,
});

interface World { removeReply?: unknown; items: QrChannel[]; available: boolean; providers?: Array<'evolution' | 'waha'>; calls: Record<string, Call[]>; qr: string | null; stateAfterQr: QrState | null }
const world = (over: Partial<World> = {}): World => ({ items: [], available: true, calls: {}, qr: 'data:image/png;base64,QRQR', stateAfterQr: null, ...over });
const rec = (w: World, k: string, c: Call): void => { (w.calls[k] ??= []).push(c); };

function server(w: World): Record<string, Handler> {
  const guard = (k: string, h: Handler): Handler => (c) => { rec(w, k, c); return h(c); };
  return {
    ...authed(ME_ADMIN),
    ...noSocial(),
    'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
    'GET /queues': () => ({ body: { items: [{ id: 'q1', name: 'Captación' }, { id: 'q2', name: 'Soporte' }], limits: { max_queues: 20 } } as never }),
    'GET /qr-channels': () => ({ body: { items: w.items, available: w.available, ...(w.providers ? { available_providers: w.providers } : {}), limits: { max_channels: 5 } } }),
    'POST /qr-channels': guard('create', (c) => {
      const b = c.body as { name: string; queue_id: string | null };
      const ch = chan({ id: 'qc1', name: b.name, state: 'connecting', phone: null, profile_name: null, queue_id: b.queue_id, connected_at: null });
      w.items = [...w.items, ch];
      return { status: 201, body: ch };
    }),
    'GET /qr-channels/qc1': () => ({ body: w.items[0] }),
    'POST /qr-channels/qc1/qr': guard('qr', () => {
      if (w.stateAfterQr) w.items = w.items.map((i) => ({ ...i, state: w.stateAfterQr!, phone: '+593990000001', profile_name: 'Negocio' }));
      return { body: { qr: w.qr, state: w.stateAfterQr ?? 'connecting', expires_in: 30 } };
    }),
    'POST /qr-channels/qc1/disconnect': guard('disconnect', () => {
      w.items = w.items.map((i) => ({ ...i, state: 'logged_out' as const }));
      return { body: w.items[0] };
    }),
    'PATCH /qr-channels/qc1': guard('patch', (c) => {
      const b = c.body as { queue_id?: string | null };
      w.items = w.items.map((i) => ({ ...i, queue_id: b.queue_id === undefined ? i.queue_id : b.queue_id }));
      return { body: w.items[0] };
    }),
    'POST /qr-channels/qc1/catch-up': guard('catchup', () => ({ body: { found: 12, recovered: 5, existing: 7, truncated: false, hours: 168 } })),
    'DELETE /qr-channels/qc1': guard('remove', () => {
      w.items = w.items.filter((i) => i.id !== 'qc1');
      return { body: w.removeReply ?? { id: 'qc1', deleted: true } };
    }),
  };
}
const section = async () => within(await screen.findByRole('region', { name: 'WhatsApp por QR' }));

describe('Configuración › Conexiones › WhatsApp por QR', () => {
  it('la sección se anuncia como NO oficial y, sin conexiones, invita a conectar la primera', async () => {
    mockApi(server(world()));
    renderApp('/settings/connections');
    const s = await section();
    expect(s.getByRole('heading', { name: /WhatsApp por QR/ })).toBeInTheDocument();
    expect(s.getAllByText('No oficial').length).toBeGreaterThan(0);
    expect(await s.findByText('Aún no hay conexiones por QR.')).toBeInTheDocument();
    expect(s.getByRole('button', { name: 'Conectar por QR' })).toBeEnabled();
  });

  it('si la plataforma no tiene Evolution configurado lo dice y no deja crear', async () => {
    mockApi(server(world({ available: false })));
    renderApp('/settings/connections');
    const s = await section();
    expect(await s.findByText(/no está disponible: el administrador de la plataforma debe configurar Evolution/)).toBeInTheDocument();
    expect(s.getByRole('button', { name: 'Conectar por QR' })).toBeDisabled();
  });

  it('crear exige aceptar el riesgo, manda el cuerpo esperado y pasa a vincular con el QR y su cuenta regresiva; al conectarse avisa con el teléfono', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/settings/connections');
    await userEvent.click(await (await section()).findByRole('button', { name: 'Conectar por QR' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Conectar WhatsApp por QR' }));
    expect(dlg.getByText(/WhatsApp puede/)).toBeInTheDocument();
    await userEvent.type(dlg.getByLabelText(/^Nombre/), 'Chip de ventas');
    await userEvent.click(dlg.getByRole('button', { name: 'Crear y mostrar el QR' }));
    expect(await dlg.findByText('Confirma que entiendes el riesgo de un canal no oficial.')).toBeInTheDocument();
    expect(w.calls['create']).toBeUndefined();
    await userEvent.click(dlg.getByRole('checkbox', { name: /canal no oficial/ }));
    await userEvent.click(dlg.getByRole('button', { name: 'Crear y mostrar el QR' }));
    await waitFor(() => expect(w.calls['create']).toHaveLength(1));
    expect(w.calls['create']![0]!.body).toEqual({ name: 'Chip de ventas', queue_id: null });
    const pair = within(await screen.findByRole('dialog', { name: 'Vincular «Chip de ventas»' }));
    const img = await pair.findByAltText('Código QR para vincular WhatsApp');
    expect(img).toHaveAttribute('src', 'data:image/png;base64,QRQR');
    expect(pair.getByRole('timer')).toHaveTextContent('Caduca en');
    // el teléfono se vincula: el siguiente estado que consulta la pantalla es «open»
    w.items = w.items.map((i) => ({ ...i, state: 'open' as const, phone: '+593990000001', profile_name: 'Negocio' }));
    expect(await pair.findByText(/¡Conectado! \+593990000001/, {}, { timeout: 6000 })).toBeInTheDocument();
  }, 15000);

  it('con WAHA configurado se elige el proveedor (WAHA por defecto) y va en el cuerpo', async () => {
    const w = world({ providers: ['evolution', 'waha'] });
    mockApi(server(w));
    renderApp('/settings/connections');
    await userEvent.click(await (await section()).findByRole('button', { name: 'Conectar por QR' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Conectar WhatsApp por QR' }));
    expect(dlg.getByLabelText(/^Proveedor QR/)).toHaveValue('waha');
    await userEvent.type(dlg.getByLabelText(/^Nombre/), 'Chip WAHA');
    await userEvent.click(dlg.getByRole('checkbox', { name: /canal no oficial/ }));
    await userEvent.click(dlg.getByRole('button', { name: 'Crear y mostrar el QR' }));
    await waitFor(() => expect(w.calls['create']).toHaveLength(1));
    expect(w.calls['create']![0]!.body).toEqual({ name: 'Chip WAHA', provider: 'waha', queue_id: null });
  }, 15000);

  it('con solo Evolution no aparece el selector de proveedor', async () => {
    mockApi(server(world({ providers: ['evolution'] })));
    renderApp('/settings/connections');
    await userEvent.click(await (await section()).findByRole('button', { name: 'Conectar por QR' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Conectar WhatsApp por QR' }));
    expect(dlg.queryByLabelText(/^Proveedor QR/)).toBeNull();
  });

  it('una conexión abierta muestra su estado, teléfono, perfil y lo enviado en 24 h; una caída lo explica y ofrece volver a vincular', async () => {
    mockApi(server(world({ items: [chan(), chan({ id: 'qc2', name: 'Chip caído', state: 'logged_out', phone: null, profile_name: null, down_since: AT, last_error: 'El teléfono cerró la sesión: escanea un QR nuevo para volver a conectar' })] })));
    renderApp('/settings/connections');
    const s = await section();
    const ok = within(await s.findByRole('listitem', { name: 'Chip de ventas' }));
    expect(ok.getByText('Conectado')).toBeInTheDocument();
    expect(ok.getByText(/\+593990000001 · Negocio/)).toBeInTheDocument();
    expect(ok.getByText('Enviados en 24 h')).toBeInTheDocument();
    expect(ok.getByText('No oficial')).toBeInTheDocument();
    const down = within(s.getByRole('listitem', { name: 'Chip caído' }));
    expect(down.getByText('Desconectado')).toBeInTheDocument();
    expect(down.getByText(/escanea un QR nuevo para volver a conectar/)).toBeInTheDocument();
    expect(down.getByText(/Los mensajes que escribas esperan y salen cuando vuelvas a escanear el QR/)).toBeInTheDocument();
    expect(down.getByRole('button', { name: 'Vincular Chip caído' })).toBeInTheDocument();
  });

  it('cerrar la sesión y borrar piden confirmación y llaman a la API', async () => {
    const w = world({ items: [chan()] });
    mockApi(server(w));
    renderApp('/settings/connections');
    const s = await section();
    await userEvent.click(await s.findByRole('button', { name: 'Cerrar sesión de Chip de ventas' }));
    expect(w.calls['disconnect']).toBeUndefined();
    await userEvent.click(s.getByRole('button', { name: 'Sí' }));
    await waitFor(() => expect(w.calls['disconnect']).toHaveLength(1));
    expect(await s.findByText('Desconectado')).toBeInTheDocument();
    await userEvent.click(s.getByRole('button', { name: 'Borrar Chip de ventas' }));
    expect(w.calls['remove']).toBeUndefined();
    await userEvent.click(s.getByRole('button', { name: 'Sí' }));
    await waitFor(() => expect(w.calls['remove']).toHaveLength(1));
    expect(await s.findByText('Aún no hay conexiones por QR.')).toBeInTheDocument();
  });

  it('borrar una conexión con chats abiertos obliga a elegir: pasarlos a otra conexión (y dice cuántos pasaron) o borrar sin pasarlos', async () => {
    const w = world({ items: [chan({ chats: { open: 3, total: 5 } }), chan({ id: 'qc2', name: 'Chip nuevo', phone: '+593990000009' })], removeReply: { id: 'qc1', deleted: true, moved: { conversations: 2, messages: 14, left_behind: 1 } } });
    mockApi(server(w));
    renderApp('/settings/connections');
    const s = await section();
    await userEvent.click(await s.findByRole('button', { name: 'Borrar Chip de ventas' }));
    const g = within(s.getByRole('group', { name: 'Borrar Chip de ventas' }));
    expect(g.getByText(/tiene 3 chats abiertos/)).toBeInTheDocument();
    expect(g.getByText(/ya no se podrán responder/)).toBeInTheDocument();
    expect(g.getByRole('button', { name: 'Pasar los chats y borrar' })).toBeDisabled();
    await userEvent.selectOptions(g.getByLabelText('Pasar los chats a'), 'qc2');
    await userEvent.click(g.getByRole('button', { name: 'Pasar los chats y borrar' }));
    await waitFor(() => expect(w.calls['remove']).toHaveLength(1));
    expect(w.calls['remove']![0]!.query.get('move_to')).toBe('qc2');
    expect(await s.findByText(/Pasamos 2 chats a «Chip nuevo»\. 1 se quedaron en «Chip de ventas»/)).toBeInTheDocument();
    expect(s.queryByRole('group', { name: 'Borrar Chip de ventas' })).toBeNull();
  });

  it('borrar sin pasar los chats lo manda como decisión explícita; sin otra conexión solo ofrece eso y explica cómo conservarlos', async () => {
    const w = world({ items: [chan({ chats: { open: 1, total: 1 } })] });
    mockApi(server(w));
    renderApp('/settings/connections');
    const s = await section();
    await userEvent.click(await s.findByRole('button', { name: 'Borrar Chip de ventas' }));
    const g = within(s.getByRole('group', { name: 'Borrar Chip de ventas' }));
    expect(g.getByText(/tiene 1 chat abierto\./)).toBeInTheDocument();
    expect(g.queryByRole('button', { name: 'Pasar los chats y borrar' })).toBeNull();
    expect(g.getByText(/No tienes otra conexión por QR/)).toBeInTheDocument();
    await userEvent.click(g.getByRole('button', { name: 'Borrar sin pasar los chats' }));
    await waitFor(() => expect(w.calls['remove']).toHaveLength(1));
    expect(w.calls['remove']![0]!.query.get('abandon_chats')).toBe('true');
    expect(w.calls['remove']![0]!.query.get('move_to')).toBeNull();
  });

  it('una conexión sin chats abiertos se borra con la confirmación sencilla de siempre', async () => {
    const w = world({ items: [chan({ chats: { open: 0, total: 4 } })] });
    mockApi(server(w));
    renderApp('/settings/connections');
    const s = await section();
    await userEvent.click(await s.findByRole('button', { name: 'Borrar Chip de ventas' }));
    expect(s.queryByRole('group', { name: 'Borrar Chip de ventas' })).toBeNull();
    await userEvent.click(s.getByRole('button', { name: 'Sí' }));
    await waitFor(() => expect(w.calls['remove']).toHaveLength(1));
    expect(w.calls['remove']![0]!.query.toString()).toBe('');
  });

  it('«Cambiar departamento»: elegir uno, ver el aviso de lo que de verdad pasa y guardar; también con la sesión caída', async () => {
    const w = world({ items: [chan({ queue_id: 'q1' })] });
    mockApi(server(w));
    renderApp('/settings/connections');
    const s = await section();
    await userEvent.click(await s.findByRole('button', { name: 'Cambiar departamento de Chip de ventas' }));
    const guardar = s.getByRole('button', { name: 'Guardar' });
    expect(guardar).toBeDisabled(); // sin cambios
    await userEvent.selectOptions(s.getByRole('combobox', { name: /Departamento de/ }), 'q2');
    expect(s.getByText(/Las conversaciones nuevas de este número irán al departamento elegido\. Las conversaciones que ya existen siguen en el departamento que tenían\./)).toBeInTheDocument();
    await userEvent.click(guardar);
    await waitFor(() => expect(w.calls['patch']).toHaveLength(1));
    expect((w.calls['patch']![0] as Call).body).toEqual({ queue_id: 'q2' });
    expect(await s.findByText('Soporte')).toBeInTheDocument();

    // con la sesión caída también se puede (la API no lo impide) y «Sin departamento» manda null
    w.items = w.items.map((i) => ({ ...i, state: 'logged_out' as const, phone: null }));
    await userEvent.click(await s.findByRole('button', { name: 'Cambiar departamento de Chip de ventas' }));
    await userEvent.selectOptions(s.getByRole('combobox', { name: /Departamento de/ }), '');
    expect(s.getByText(/quedarán sin asignar y no se repartirán solas/)).toBeInTheDocument();
    await userEvent.click(s.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(w.calls['patch']).toHaveLength(2));
    expect((w.calls['patch']![1] as Call).body).toEqual({ queue_id: null });
  });

  it('«Recuperar mensajes» (v19 B3): elegir el periodo, pedirlo a la API y decir cuántos se recuperaron y cuántos ya estaban; la última revisión se ve en la tarjeta', async () => {
    const w = world({ items: [chan({ catch_up: { at: AT, found: 3, recovered: 0, truncated: false, error: null } })] });
    mockApi(server(w));
    renderApp('/settings/connections');
    const s = await section();
    expect(await s.findByText(/Última revisión de mensajes/)).toBeInTheDocument();
    expect(s.getByText(/· al día/)).toBeInTheDocument();
    await userEvent.click(s.getByRole('button', { name: 'Recuperar mensajes de Chip de ventas' }));
    const panel = within(s.getByRole('group', { name: 'Recuperar mensajes de Chip de ventas' }));
    await userEvent.selectOptions(panel.getByRole('combobox', { name: 'Periodo a revisar' }), '168');
    await userEvent.click(panel.getByRole('button', { name: 'Recuperar mensajes' }));
    await waitFor(() => expect(w.calls['catchup']).toHaveLength(1));
    expect((w.calls['catchup']![0] as Call).body).toEqual({ hours: 168 });
    expect(await panel.findByText(/Se recuperaron 5 mensajes \(7 ya estaban\)/)).toBeInTheDocument();
    expect(panel.getByText(/Los archivos y notas de voz de esos mensajes no se recuperan/)).toBeInTheDocument();
  });
});

describe('«Recuperar mensajes» con WAHA', () => {
  it('también se ofrece, muestra la última revisión y dice desde cuándo mira', async () => {
    mockApi(server(world({ items: [chan({ provider: 'waha', catch_up: { at: AT, found: 2, recovered: 1, truncated: false, error: null } })] })));
    renderApp('/settings/connections');
    const s = await section();
    expect(await s.findByText(/· recuperó 1/)).toBeInTheDocument();
    await userEvent.click(s.getByRole('button', { name: 'Recuperar mensajes de Chip de ventas' }));
    expect(within(s.getByRole('group', { name: 'Recuperar mensajes de Chip de ventas' })).getByText(/desde la primera vez que se conectó este número/)).toBeInTheDocument();
  });
});

describe('«Cambiar a WAHA» sin crear otra conexión', () => {
  it('confirma que los chats se conservan, llama a la API y abre el QR para escanear', async () => {
    const w = world({ items: [chan()], providers: ['evolution', 'waha'] });
    mockApi({
      ...server(w),
      'POST /qr-channels/qc1/switch-provider': (c) => {
        (w.calls['switch'] ??= []).push(c);
        w.items = [chan({ provider: 'waha', state: 'connecting' })];
        return { body: { ...w.items[0]!, old_session_removed: true } };
      },
    });
    renderApp('/settings/connections');
    const s = await section();
    await userEvent.click(await s.findByRole('button', { name: 'Cambiar Chip de ventas a WAHA' }));
    const panel = within(s.getByRole('group', { name: 'Cambiar Chip de ventas a WAHA' }));
    expect(panel.getByText(/Los chats, el historial y los responsables se conservan/)).toBeInTheDocument();
    await userEvent.click(panel.getByRole('button', { name: 'Sí, cambiar a WAHA' }));
    await waitFor(() => expect(w.calls['switch']).toHaveLength(1));
    expect((w.calls['switch']![0] as Call).body).toEqual({ provider: 'waha' });
    expect(await screen.findByRole('dialog', { name: 'Vincular «Chip de ventas»' })).toBeInTheDocument();
  });

  it('sin WAHA configurado no se ofrece', async () => {
    mockApi(server(world({ items: [chan()], providers: ['evolution'] })));
    renderApp('/settings/connections');
    const s = await section();
    await s.findByRole('button', { name: 'Cambiar departamento de Chip de ventas' });
    expect(s.queryByRole('button', { name: 'Cambiar Chip de ventas a WAHA' })).not.toBeInTheDocument();
  });
});

describe('volumen en la conexión QR (sin tope)', () => {
  it('muestra cuántos envió en 24 h, sin límite, sin advertencias y sin casilla de «uso previo» al crear', async () => {
    mockApi(server(world({ items: [chan({ volume: { sent_24h: 1250 } })] })));
    renderApp('/settings/connections');
    const s = await section();
    expect(await s.findByText('1250')).toBeInTheDocument();
    expect(s.queryByText(/Advertencia: este número|Atención: este número|Calentamiento|uso previo/)).toBeNull();
  });
});
