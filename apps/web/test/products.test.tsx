import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibraryAsset } from '../src/features/library/useLibrary';
import type { ProductPhoto, Queue, QueueProduct } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const queue: Queue = {
  id: 'q1', name: 'Ventas', color: '#7c5cfa', distribution_on: false, mode: 'equal', batch: 1, daily_cap: 0, only_unassigned: true, respect_hours: false, reassign_minutes: 0, max_rotations: 3,
  greeting: null, out_of_hours_message: null, auto_close_hours: 0, hours: null, open_now: true, members: [], channels: [], unassigned_count: 0,
  created_at: '2026-10-18T15:00:00.000Z', updated_at: '2026-10-18T15:00:00.000Z',
};
const product = (over: Partial<QueueProduct> = {}): QueueProduct => ({ id: 'p1', queue_id: 'q1', name: 'Corte de cabello', kind: 'service', price: '12.50', active: true, negotiable: false, description: null, photos: [], created_at: '2026-10-23T10:00:00.000Z', updated_at: '2026-10-23T10:00:00.000Z', ...over });

interface World { items: QueueProduct[]; currency: string; posts: unknown[]; patches: Array<{ id: string; body: unknown }>; failCreate?: () => ReturnType<Handler> }
function server(w: World): Record<string, Handler> {
  const routes: Record<string, Handler> = {
    ...authed(ME_ADMIN),
    'GET /queues': () => ({ body: { items: [queue], limits: { max_queues: 20 } } }),
    'GET /queues/q1/products': () => ({ body: { items: structuredClone(w.items), currency: w.currency, limits: { max_products: 200, max_photos: 5 } } }),
    'POST /queues/q1/products': ({ body }) => {
      w.posts.push(body);
      if (w.failCreate) return w.failCreate();
      const b = body as { name: string; kind: QueueProduct['kind']; price: string };
      const created = product({ id: `p${w.items.length + 1}`, name: b.name, kind: b.kind, price: Number(b.price).toFixed(2) });
      w.items = [...w.items, created];
      return { status: 201, body: created };
    },
  };
  for (const id of ['p1', 'p2']) {
    routes[`PATCH /queues/q1/products/${id}`] = ({ body }) => {
      w.patches.push({ id, body });
      w.items = w.items.map((p) => (p.id === id ? { ...p, ...(body as Partial<QueueProduct>) } : p));
      return { body: w.items.find((p) => p.id === id) };
    };
  }
  return routes;
}
const world = (over: Partial<World> = {}): World => ({ items: [], currency: 'USD', posts: [], patches: [], ...over });

const open = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Configurar Ventas' }));
  const dialog = await screen.findByRole('dialog', { name: 'Configurar Ventas' });
  return within(await within(dialog).findByRole('region', { name: 'Catálogo de productos y servicios' }));
};

describe('Departamentos › Catálogo', () => {
  it('un departamento sin productos lo explica y deja agregar el primero: tipo, precio con hasta 2 decimales y la moneda de la empresa', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/departments');
    const c = await open();
    expect(await c.findByText(/Todavía no hay productos/)).toBeInTheDocument();
    expect(c.getByText('Precio (USD)')).toBeInTheDocument();
    await userEvent.type(c.getByLabelText('Nombre'), 'Corte de cabello');
    await userEvent.selectOptions(c.getByLabelText('Tipo'), 'service');
    await userEvent.type(c.getByLabelText('Precio (USD)'), '12,5'); // coma decimal
    await userEvent.click(c.getByRole('button', { name: 'Agregar' }));
    await waitFor(() => expect(w.posts).toEqual([{ name: 'Corte de cabello', kind: 'service', price: '12.5', negotiable: false }]));
    const list = await c.findByRole('list', { name: 'Productos del departamento' });
    expect(within(list).getByText('Corte de cabello')).toBeInTheDocument();
    expect(within(list).getByText('Servicio')).toBeInTheDocument();
    expect(within(list).getByText(/12,50/)).toBeInTheDocument();
    expect(c.getByLabelText('Nombre')).toHaveValue(''); // el formulario queda listo para el siguiente
  });

  it('no se envía un nombre vacío ni un precio inválido; el servidor lo vuelve a exigir', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/departments');
    const c = await open();
    await userEvent.click(await c.findByRole('button', { name: 'Agregar' }));
    expect(await c.findByText('Escribe el nombre')).toBeInTheDocument();
    expect(c.getByText(/hasta 2 decimales/)).toBeInTheDocument();
    await userEvent.type(c.getByLabelText('Nombre'), 'Gel');
    await userEvent.type(c.getByLabelText('Precio (USD)'), '3.456');
    await userEvent.click(c.getByRole('button', { name: 'Agregar' }));
    expect(await c.findByText(/hasta 2 decimales/)).toBeInTheDocument();
    expect(w.posts).toEqual([]);
  });

  it('un nombre repetido muestra el aviso del servidor', async () => {
    const w = world({ items: [product()], failCreate: () => err(409, 'PRODUCT_EXISTS', 'Ya hay un producto con ese nombre en este departamento') });
    mockApi(server(w));
    renderApp('/departments');
    const c = await open();
    await userEvent.type(await c.findByLabelText('Nombre'), 'corte de cabello');
    await userEvent.type(c.getByLabelText('Precio (USD)'), '10');
    await userEvent.click(c.getByRole('button', { name: 'Agregar' }));
    expect(await c.findByText('Ya hay un producto con ese nombre en este departamento')).toBeInTheDocument();
  });

  it('editar cambia nombre, tipo y precio; desactivar y activar se guardan al instante y lo desactivado se marca', async () => {
    const w = world({ items: [product(), product({ id: 'p2', name: 'Gel fijador', kind: 'product', price: '8.00' })] });
    mockApi(server(w));
    renderApp('/departments');
    const c = await open();
    await userEvent.click(await c.findByRole('button', { name: 'Editar Corte de cabello' }));
    const name = c.getAllByLabelText('Nombre')[0]!;
    await userEvent.clear(name);
    await userEvent.type(name, 'Corte y barba');
    const price = c.getByLabelText('Precio');
    await userEvent.clear(price);
    await userEvent.type(price, '15');
    await userEvent.click(c.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(w.patches).toEqual([{ id: 'p1', body: { name: 'Corte y barba', kind: 'service', price: '15' } }]));
    expect(await c.findByText('Corte y barba')).toBeInTheDocument();
    await userEvent.click(c.getByRole('button', { name: 'Desactivar Gel fijador' }));
    await waitFor(() => expect(w.patches.at(-1)).toEqual({ id: 'p2', body: { active: false } }));
    expect(await c.findByText('Desactivado')).toBeInTheDocument();
    expect(await c.findByRole('button', { name: 'Activar Gel fijador' })).toBeInTheDocument();
  });

  it('un producto se puede crear como negociable y cambiar entre negociable y precio fijo', async () => {
    const w = world({ items: [product()] });
    mockApi(server(w));
    renderApp('/departments');
    const c = await open();
    await userEvent.type(await c.findByLabelText('Nombre'), 'Tinte');
    await userEvent.type(c.getByLabelText('Precio (USD)'), '30');
    await userEvent.click(c.getByLabelText(/Precio negociable/));
    await userEvent.click(c.getByRole('button', { name: 'Agregar' }));
    await waitFor(() => expect(w.posts).toEqual([{ name: 'Tinte', kind: 'product', price: '30', negotiable: true }]));
    expect(c.getByLabelText(/Precio negociable/)).not.toBeChecked(); // el siguiente empieza sin marcar
    await userEvent.click(c.getByRole('button', { name: 'Marcar Corte de cabello como negociable' }));
    await waitFor(() => expect(w.patches.at(-1)).toEqual({ id: 'p1', body: { negotiable: true } }));
    expect(await c.findByRole('button', { name: 'Fijar el precio de Corte de cabello' })).toBeInTheDocument();
    await userEvent.click(c.getByRole('button', { name: 'Fijar el precio de Corte de cabello' }));
    await waitFor(() => expect(w.patches.at(-1)).toEqual({ id: 'p1', body: { negotiable: false } }));
  });

  it('con otra moneda de la empresa los precios se muestran en ella', async () => {
    mockApi(server(world({ items: [product({ price: '1500.00' })], currency: 'EUR' })));
    renderApp('/departments');
    const c = await open();
    expect((await c.findByText(/1\D?500\D00/)).textContent).toMatch(/€|EUR/);
    expect(c.getByText('Precio (EUR)')).toBeInTheDocument();
  });
});

const photo = (id: string, over: Partial<ProductPhoto> = {}): ProductPhoto => ({ asset_id: id, position: 1, name: `${id}.jpg`, available: true, problem: null, usable_by_ai: false, ...over });
const asset = (id: string): LibraryAsset => ({ id, name: `${id}.jpg`, description: null, kind: 'image', mime_type: 'image/jpeg', size_bytes: 1000, folder_id: null, usable_by_advisors: true, usable_by_ai: false, state: 'ready', scan_status: 'skipped', created_at: '2026-11-30T10:00:00.000Z', archived_at: null });

/** El servidor del catálogo con fotos: guarda el conjunto que llega y deja ver la biblioteca. */
function photoServer(w: World & { puts: string[][]; allowed: string[]; queries: string[] }): Record<string, Handler> {
  const urls = Object.fromEntries(['foto-a', 'foto-b', 'foto-c'].map((id) => [`GET /library/assets/${id}/url`, () => ({ body: { url: `https://files.test/${id}`, expires_at: '2026-11-30T10:05:00.000Z', kind: 'image', mime_type: 'image/jpeg', name: `${id}.jpg` } })]));
  return {
    ...server(w),
    ...urls,
    'GET /library': (c) => {
      w.queries.push(c.query.get('kind') ?? '');
      return { body: { folders: [], items: [asset('foto-a'), asset('foto-b'), asset('foto-c')], next_cursor: null, usage: null, access: { manage: true }, storage_available: true } };
    },
    'PUT /queues/q1/products/p1/photos': ({ body }) => {
      const ids = (body as { asset_ids: string[] }).asset_ids;
      w.puts.push(ids);
      w.items = w.items.map((p) => (p.id === 'p1' ? { ...p, photos: ids.map((id, i) => photo(id, { position: i + 1, usable_by_ai: w.allowed.includes(id) })) } : p));
      return { body: w.items[0] };
    },
    'PATCH /library/assets/foto-a': ({ body }) => {
      expect(body).toEqual({ usable_by_ai: true });
      w.allowed.push('foto-a');
      w.items = w.items.map((p) => ({ ...p, photos: p.photos.map((x) => (x.asset_id === 'foto-a' ? { ...x, usable_by_ai: true } : x)) }));
      return { body: asset('foto-a') };
    },
  };
}
const photoWorld = (over: Partial<QueueProduct> = {}) => ({ ...world({ items: [product(over)] }), puts: [] as string[][], allowed: [] as string[], queries: [] as string[] });
const openDetail = async () => {
  const c = await open();
  await userEvent.click(await c.findByRole('button', { name: 'Descripción y fotos de Corte de cabello' }));
  return within(c.getByRole('group', { name: 'Detalle de Corte de cabello' }));
};

describe('Departamentos › Catálogo › descripción y fotos (V26)', () => {
  it('la descripción se guarda aparte; vaciarla la borra', async () => {
    const w = photoWorld({ description: 'Incluye lavado' });
    mockApi(photoServer(w));
    renderApp('/departments');
    const d = await openDetail();
    const box = d.getByLabelText('Descripción (opcional)');
    expect(box).toHaveValue('Incluye lavado');
    expect(d.queryByRole('button', { name: 'Guardar descripción' })).toBeNull();
    await userEvent.clear(box);
    await userEvent.type(box, 'Corte con tijera');
    await userEvent.click(d.getByRole('button', { name: 'Guardar descripción' }));
    await waitFor(() => expect(w.patches).toEqual([{ id: 'p1', body: { description: 'Corte con tijera' } }]));
    await userEvent.clear(box);
    await userEvent.click(d.getByRole('button', { name: 'Guardar descripción' }));
    await waitFor(() => expect(w.patches.at(-1)).toEqual({ id: 'p1', body: { description: null } }));
  });

  it('elige imágenes de la biblioteca (sin repetir), las ordena y las quita; cada cambio manda el conjunto completo', async () => {
    const w = photoWorld({ photos: [photo('foto-a')] });
    mockApi(photoServer(w));
    renderApp('/departments');
    const d = await openDetail();
    expect(await d.findByRole('img', { name: 'Vista previa de «foto-a.jpg»' })).toHaveAttribute('src', 'https://files.test/foto-a');
    await userEvent.click(d.getByRole('button', { name: 'Agregar foto' }));
    const picker = within(await screen.findByRole('dialog', { name: 'Elegir una foto para Corte de cabello' }));
    await userEvent.click(await picker.findByRole('button', { name: 'Elegir foto-b.jpg' }));
    expect(picker.queryByRole('button', { name: 'Elegir foto-a.jpg' })).toBeNull();
    expect(w.queries).toContain('image');
    await userEvent.click(picker.getByRole('button', { name: 'Usar este archivo' }));
    await waitFor(() => expect(w.puts).toEqual([['foto-a', 'foto-b']]));
    await userEvent.click(await d.findByRole('button', { name: 'Subir foto-b.jpg' }));
    await waitFor(() => expect(w.puts.at(-1)).toEqual(['foto-b', 'foto-a']));
    await waitFor(() => expect(d.getByRole('button', { name: 'Quitar foto-b.jpg' })).toBeEnabled());
    await userEvent.click(d.getByRole('button', { name: 'Quitar foto-b.jpg' }));
    await waitFor(() => expect(w.puts.at(-1)).toEqual(['foto-a']));
  });

  it('permitir a la IA pide confirmación; vincular nunca lo activa solo. Escape cierra la confirmación sin cerrar el departamento', async () => {
    const w = photoWorld({ photos: [photo('foto-a'), photo('foto-c', { position: 2, available: false, problem: 'archived' })] });
    mockApi(photoServer(w));
    renderApp('/departments');
    const d = await openDetail();
    expect(d.getByText('No disponible: está archivada en la biblioteca.')).toBeInTheDocument();
    expect(d.queryByRole('button', { name: 'Permitir a la IA enviar foto-c.jpg' })).toBeNull();
    await userEvent.click(d.getByRole('button', { name: 'Permitir a la IA enviar foto-a.jpg' }));
    expect(await screen.findByRole('dialog', { name: 'Permitir a la IA' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Permitir a la IA' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Configurar Ventas' })).toBeInTheDocument();
    expect(w.allowed).toEqual([]);
    await userEvent.click(d.getByRole('button', { name: 'Permitir a la IA enviar foto-a.jpg' }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Permitir a la IA' })).getByRole('button', { name: 'Sí, permitir' }));
    expect(await d.findByText('Disponible para la IA')).toBeInTheDocument();
    expect(w.allowed).toEqual(['foto-a']);
    expect(w.puts).toEqual([]);
  });

  it('con el máximo de fotos no deja agregar más y un rechazo del servidor se muestra', async () => {
    const w = photoWorld({ photos: ['foto-a', 'foto-b', 'foto-c', 'foto-d', 'foto-e'].map((id, i) => photo(id, { position: i + 1 })) });
    mockApi({ ...photoServer(w), 'PUT /queues/q1/products/p1/photos': () => err(409, 'PRODUCT_PHOTO_UNAVAILABLE', 'Esa foto no está disponible') });
    renderApp('/departments');
    const d = await openDetail();
    expect(d.getByRole('button', { name: 'Agregar foto' })).toBeDisabled();
    await userEvent.click(d.getByRole('button', { name: 'Quitar foto-e.jpg' }));
    expect(await d.findByText('Esa foto no está disponible')).toBeInTheDocument();
  });
});
