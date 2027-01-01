import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttributionEndpoint, AttributionEndpointIssued, Contact, ContactAttribution } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const none: AttributionEndpoint = { configured: false, id: null, path: null, created_at: null, rotated_at: null, last_used_at: null };
const ID = '5f1d7c0e-1111-4222-8333-444455556666';
const live: AttributionEndpoint = { configured: true, id: ID, path: `/v1/attribution/ctwa/${ID}`, created_at: '2026-10-10T15:00:00.000Z', rotated_at: null, last_used_at: null };
const issued = (rotated: boolean, secret = 'ssw_secreto-de-prueba-1234567890'): AttributionEndpointIssued => ({ id: ID, secret, rotated, path: `/v1/attribution/ctwa/${ID}` });

function server(initial: AttributionEndpoint, over: { post?: Handler } = {}) {
  const s = { state: initial, posts: 0, routes: {} as Record<string, Handler> };
  s.routes = {
    ...authed(ME_ADMIN),
    'GET /attribution/endpoint': () => ({ body: s.state }),
    'POST /attribution/endpoint': over.post ?? (() => {
      s.posts += 1;
      const r = issued(s.state.configured, `ssw_secreto-${s.posts}-de-prueba-1234567890`);
      s.state = { ...live, rotated_at: s.state.configured ? '2026-10-16T12:00:00.000Z' : null };
      return { status: 201, body: r };
    }),
  };
  return s;
}

describe('Configuración › Atribución de Meta', () => {
  it('sin punto de entrada: lo genera y muestra la URL y el secreto UNA sola vez; al cerrarlo el secreto desaparece', async () => {
    const s = server(none);
    mockApi(s.routes);
    renderApp('/settings/attribution');
    expect(await screen.findByText(/Aún no hay un punto de entrada/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Atribución de Meta' })).toHaveAttribute('href', '/settings/attribution');
    expect(screen.getByRole('link', { name: 'Campos personalizados' })).toHaveAttribute('href', '/settings/fields');
    await userEvent.click(screen.getByRole('button', { name: 'Generar punto de entrada' }));
    const card = within(await screen.findByRole('region', { name: 'Datos del punto de entrada' }));
    expect(card.getByLabelText('URL del punto de entrada')).toHaveValue(`${window.location.origin}/v1/attribution/ctwa/${ID}`);
    expect(card.getByLabelText('Secreto')).toHaveValue('ssw_secreto-1-de-prueba-1234567890');
    expect(card.getByText(/no se volverá a mostrar/)).toBeInTheDocument();
    await userEvent.click(card.getByRole('button', { name: 'Ya lo guardé' }));
    expect(screen.queryByRole('region', { name: 'Datos del punto de entrada' })).not.toBeInTheDocument();
    const status = within(await screen.findByRole('region', { name: 'Punto de entrada' }));
    expect(status.getByText('Punto de entrada activo.')).toBeInTheDocument();
    expect(status.getByText(/Aún no ha recibido ningún aviso/)).toBeInTheDocument();
    expect(status.getByLabelText('URL del punto de entrada')).toHaveValue(`${window.location.origin}/v1/attribution/ctwa/${ID}`);
    expect(screen.queryByLabelText('Secreto')).not.toBeInTheDocument(); // el secreto no vuelve
    expect(document.body.textContent).not.toContain('ssw_secreto');
  });

  it('regenerar pide confirmación; «No» la cancela; al confirmar entrega un secreto nuevo', async () => {
    const s = server({ ...live, last_used_at: '2026-10-15T10:00:00.000Z' });
    mockApi(s.routes);
    renderApp('/settings/attribution');
    expect(await screen.findByText(/Último aviso recibido/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Regenerar secreto' }));
    expect(screen.getByText(/El actual dejará de funcionar/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(s.posts).toBe(0);
    await userEvent.click(screen.getByRole('button', { name: 'Regenerar secreto' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sí, regenerar' }));
    const card = within(await screen.findByRole('region', { name: 'Datos del punto de entrada' }));
    expect(card.getByLabelText('Secreto')).toHaveValue('ssw_secreto-1-de-prueba-1234567890');
    expect(s.posts).toBe(1);
  });

  it('sin permiso (403) se explica y no se ofrece generar nada; un error al generar se muestra', async () => {
    mockApi({ ...authed(ME_ADMIN), 'GET /attribution/endpoint': () => err(403, 'FORBIDDEN') });
    const a = renderApp('/settings/attribution');
    expect(await screen.findByRole('alert')).toHaveTextContent('Solo el administrador de la empresa puede ver y cambiar esto.');
    expect(screen.queryByRole('button', { name: /Generar|Regenerar/ })).not.toBeInTheDocument();
    a.unmount();

    vi.unstubAllGlobals();
    resetWorld();
    const s = server(none, { post: () => err(500, 'INTERNAL') });
    mockApi(s.routes);
    renderApp('/settings/attribution');
    await userEvent.click(await screen.findByRole('button', { name: 'Generar punto de entrada' }));
    expect(await screen.findByText('Tuvimos un problema de nuestro lado. Inténtalo en unos minutos.')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Datos del punto de entrada' })).not.toBeInTheDocument();
  });

  it('explica cómo conectarlo en GoHighLevel con la cabecera y el cuerpo esperados', async () => {
    mockApi(server(live).routes);
    renderApp('/settings/attribution');
    const how = within(await screen.findByRole('region', { name: 'Cómo conectarlo' }));
    expect(how.getByText('X-Webhook-Secret')).toBeInTheDocument();
    expect(how.getByText(/"ctwa_cl_id"/)).toBeInTheDocument();
  });
});

// ── Ficha del contacto: etiquetas y origen del lead ──

const attribution = (over: Partial<ContactAttribution> = {}): ContactAttribution => ({
  ctwa_cl_id: 'ARAbC123456789xyzQ',
  first_touch: { at: '2026-10-10T15:00:00.000Z', source: 'meta_ctwa', campaign: 'Cursos octubre', adset: 'Conjunto A', ad: 'Anuncio 1' },
  last_touch: { at: '2026-10-12T09:00:00.000Z', source: 'meta_ctwa', campaign: 'Barbería', adset: 'Conjunto B', ad: 'Anuncio 2' },
  capi: null,
  ...over,
});
const contact = (over: Partial<Contact> = {}): Contact => ({
  id: 'c1', name: 'Ana Torres', email: null, phones: [{ e164: '+593984217730', primary: true }], owner: null, source: 'meta_ctwa', consent: 'unknown', consent_updated_at: null,
  custom_fields: {}, tags: [{ id: 't1', name: 'Lead', color: '#2563eb', system_key: 'lead', is_system: true }], companies: [], attribution: attribution(), created_at: '2026-10-10T15:00:00.000Z', updated_at: '2026-10-10T15:00:00.000Z', ...over,
});
function contactsServer(c: Contact) {
  const calls = { n: 0 };
  const routes: Record<string, Handler> = {
    ...authed(ME_ADMIN),
    'GET /contacts': () => { calls.n += 1; return { body: { items: [c], next_cursor: null, total: 1, access: { view_all: true, write: true, delete: true } } }; },
    'GET /contacts/owners': () => ({ body: { items: [] } }),
    'GET /contacts/c1/journey': () => ({ body: { steps: [] } }),
  };
  return { routes, calls };
}
const openContact = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' }));
  return within(await screen.findByRole('dialog', { name: 'Contacto' }));
};

describe('Ficha del contacto · Origen del lead', () => {
  it('muestra las etiquetas del sistema y el origen del lead (solo lectura) con campaña, conjunto, anuncio, clic, fechas y estado de la compra', async () => {
    const s = contactsServer(contact({ attribution: attribution({ capi: { status: 'sent', sent_at: '2026-10-14T18:30:00.000Z' } }) }));
    mockApi(s.routes);
    renderApp('/contacts');
    const d = await openContact();
    expect(within(d.getByRole('list', { name: 'Etiquetas' })).getByText('Lead')).toBeInTheDocument();
    const o = within(d.getByRole('region', { name: 'Origen del lead' }));
    expect(o.getByText('Click to WhatsApp')).toBeInTheDocument();
    expect(o.getByText('Barbería')).toBeInTheDocument(); // el último clic manda
    expect(o.getByText('Conjunto B')).toBeInTheDocument();
    expect(o.getByText('Anuncio 2')).toBeInTheDocument();
    expect(o.getByText('ARAbC123…xyzQ')).toBeInTheDocument(); // truncado
    expect(o.getByText(/Cursos octubre/)).toBeInTheDocument(); // primer clic
    expect(o.getByText('Enviado a Meta')).toBeInTheDocument();
    expect(o.queryByRole('textbox')).not.toBeInTheDocument(); // nada editable
  });

  it('se puede colapsar sin llamar al servidor; sin atribución no hay sección; una compra sin enviar se explica', async () => {
    const s = contactsServer(contact());
    mockApi(s.routes);
    const a = renderApp('/contacts');
    let d = await openContact();
    const before = s.calls.n;
    const toggle = d.getByRole('button', { name: 'Origen del lead' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(d.getByText('Sin compra registrada')).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(d.queryByText('Anuncio 2')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(d.getByText('Anuncio 2')).toBeInTheDocument();
    expect(s.calls.n).toBe(before);
    a.unmount();

    vi.unstubAllGlobals();
    resetWorld();
    mockApi(contactsServer(contact({ attribution: null, tags: [], source: 'manual' })).routes);
    renderApp('/contacts');
    d = await openContact();
    expect(d.queryByRole('region', { name: 'Origen del lead' })).not.toBeInTheDocument();
    expect(d.queryByRole('list', { name: 'Etiquetas' })).not.toBeInTheDocument();
  });

  it('copia el CTWA Click ID al portapapeles', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mockApi(contactsServer(contact({ attribution: attribution({ capi: { status: 'pending', sent_at: null } }) })).routes);
    renderApp('/contacts');
    const d = await openContact();
    expect(d.getByText('Pendiente de enviar')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Copiar CTWA Click ID' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ARAbC123456789xyzQ'));
    expect(await d.findByText('Copiado')).toBeInTheDocument();
  });
});

describe('Ficha del contacto · Actividad', () => {
  const touch = (over: Record<string, unknown> = {}) => ({ id: 't1', at: '2026-10-12T09:00:00.000Z', kind: 'ad_click', source: 'meta_ctwa', campaign: 'Barbería', adset: 'Conjunto B', ad: 'Anuncio 2', ad_id: '120002', headline: 'Corte 2x1', source_url: 'https://fb.me/abc', utm: {}, ...over });

  it('lista el historial (clic a un anuncio, formulario y primer mensaje) del más reciente al más antiguo, con enlace https que abre en otra pestaña', async () => {
    const s = contactsServer(contact());
    const items = [
      touch(),
      touch({ id: 't2', at: '2026-10-11T09:00:00.000Z', kind: 'form_submit', source: 'form', headline: null, ad: null, adset: null, campaign: 'verano', source_url: 'javascript:alert(1)', utm: { utm_source: 'google' } }),
      touch({ id: 't3', at: '2026-10-10T09:00:00.000Z', kind: 'message_in', source: 'whatsapp', headline: null, campaign: null, adset: null, ad: null, source_url: null }),
    ];
    mockApi({ ...s.routes, 'GET /contacts/c1/touches': () => ({ body: { items } }) });
    renderApp('/contacts');
    const d = await openContact();
    await userEvent.click(d.getByRole('tab', { name: 'Actividad' }));
    const list = within(await d.findByRole('list', { name: 'Actividad de origen' }));
    const rows = list.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByText('Clic a un anuncio')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Corte 2x1')).toBeInTheDocument();
    expect(within(rows[0]!).getByRole('link', { name: 'Ver la publicación' })).toHaveAttribute('href', 'https://fb.me/abc');
    expect(within(rows[0]!).getByRole('link', { name: 'Ver la publicación' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(rows[1]!).getByText('Envió un formulario')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('utm_source=google')).toBeInTheDocument();
    expect(within(rows[1]!).queryByRole('link')).not.toBeInTheDocument(); // una dirección que no es https no se vuelve enlace
    expect(within(rows[2]!).getByText('Primer mensaje')).toBeInTheDocument();
  });

  it('sin actividad lo dice; si el servidor falla muestra el error', async () => {
    const s = contactsServer(contact());
    mockApi({ ...s.routes, 'GET /contacts/c1/touches': () => ({ body: { items: [] } }) });
    renderApp('/contacts');
    const d = await openContact();
    await userEvent.click(d.getByRole('tab', { name: 'Actividad' }));
    expect(await d.findByText(/Todavía no hay actividad de origen/)).toBeInTheDocument();
  });

  it('si el servidor falla, muestra el error y no una lista', async () => {
    const s = contactsServer(contact());
    mockApi({ ...s.routes, 'GET /contacts/c1/touches': () => err(500, 'INTERNAL_ERROR', 'Error interno') });
    renderApp('/contacts');
    const d = await openContact();
    await userEvent.click(d.getByRole('tab', { name: 'Actividad' }));
    expect(await d.findByRole('alert')).toBeInTheDocument();
    expect(d.queryByRole('list', { name: 'Actividad de origen' })).not.toBeInTheDocument();
  });
});

describe('Ficha del contacto · anuncio de origen (v20)', () => {
  const AD = { source_id: '120210000000000011', headline: 'Define Tu Abdomen', body: 'Escríbenos hoy y agenda tu cita', source_url: 'https://fb.me/ejemplo', platform: 'instagram' as const, thumbnail_url: 'https://almacen.test/miniatura.jpg' };
  const withAd = (over: Partial<ContactAttribution> = {}) => attribution({ first_touch: { at: '2026-10-10T15:00:00.000Z', source: 'meta_ctwa', campaign: null, adset: null, ad: null, ad_id: AD.source_id }, last_touch: { at: '2026-10-12T09:00:00.000Z', source: 'meta_ctwa', campaign: null, adset: null, ad: null, ad_id: AD.source_id }, ...over });

  it('muestra la miniatura, el titular, el texto, la red, el id y «Ver anuncio»; pide el anuncio por su id', async () => {
    const calls: string[] = [];
    mockApi({ ...contactsServer(contact({ attribution: withAd() })).routes, 'GET /ads/creatives': (c) => { calls.push(c.query.get('ids') ?? ''); return { body: { items: { [AD.source_id]: AD } } }; } });
    renderApp('/contacts');
    const d = await openContact();
    const card = within(await d.findByLabelText('Anuncio de origen'));
    expect(await card.findByAltText('Miniatura del anuncio «Define Tu Abdomen»')).toHaveAttribute('src', 'https://almacen.test/miniatura.jpg');
    expect(card.getByText('Define Tu Abdomen')).toBeInTheDocument();
    expect(card.getByText('Escríbenos hoy y agenda tu cita')).toBeInTheDocument();
    expect(card.getByText('Instagram')).toBeInTheDocument();
    expect(card.getByText('12021000…0011')).toBeInTheDocument();
    expect(card.getByRole('link', { name: 'Ver anuncio' })).toHaveAttribute('href', 'https://fb.me/ejemplo');
    expect(card.getByRole('link', { name: 'Ver anuncio' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(calls).toEqual([AD.source_id]);
    // el titular no se repite como «nombre del anuncio»
    expect(d.queryByText('Nombre del anuncio')).not.toBeInTheDocument();
  });

  it('un nombre real del anuncio (distinto del titular) se muestra aparte como «Nombre del anuncio»', async () => {
    mockApi({ ...contactsServer(contact({ attribution: withAd({ last_touch: { at: '2026-10-12T09:00:00.000Z', source: 'meta_ctwa', campaign: null, adset: null, ad: 'Promo abdomen 02', ad_id: AD.source_id } }) })).routes, 'GET /ads/creatives': () => ({ body: { items: { [AD.source_id]: AD } } }) });
    renderApp('/contacts');
    const d = await openContact();
    await d.findByLabelText('Anuncio de origen');
    expect(d.getByText('Nombre del anuncio')).toBeInTheDocument();
    expect(d.getByText('Promo abdomen 02')).toBeInTheDocument();
  });

  it('sin miniatura (o sin datos del anuncio) se muestra igual, con el id y sin imagen', async () => {
    mockApi({ ...contactsServer(contact({ attribution: withAd() })).routes, 'GET /ads/creatives': () => ({ body: { items: { [AD.source_id]: { ...AD, thumbnail_url: null } } } }) });
    renderApp('/contacts');
    const d = await openContact();
    const card = within(await d.findByLabelText('Anuncio de origen'));
    expect(await card.findByText('Define Tu Abdomen')).toBeInTheDocument();
    expect(card.getByText('Sin imagen')).toBeInTheDocument();
    expect(card.queryByRole('img')).not.toBeInTheDocument();
  });

  it('si el servidor falla al pedir el anuncio la ficha sigue mostrando el id y no se rompe', async () => {
    mockApi({ ...contactsServer(contact({ attribution: withAd() })).routes, 'GET /ads/creatives': () => ({ status: 503, body: { error: { code: 'X', message: 'caído', request_id: 'r' } } as never }) });
    renderApp('/contacts');
    const d = await openContact();
    const card = within(await d.findByLabelText('Anuncio de origen'));
    expect(card.getByText('Anuncio sin título')).toBeInTheDocument();
    expect(card.getByText('12021000…0011')).toBeInTheDocument();
  });

  it('un contacto sin atribución dice, con el texto exacto, que la atribución del anuncio no está disponible; no inventa nada', async () => {
    mockApi(contactsServer(contact({ attribution: null, tags: [], source: 'manual' })).routes);
    renderApp('/contacts');
    const d = await openContact();
    expect(d.getByText('Atribución del anuncio no disponible')).toBeInTheDocument();
    expect(d.queryByLabelText('Anuncio de origen')).not.toBeInTheDocument();
  });
});

describe('Ficha del contacto · campaña y conjunto del anuncio (v20)', () => {
  const AD = { source_id: '120250251830440318', headline: 'Define Tu Abdomen', body: null, source_url: null, platform: 'facebook' as const, thumbnail_url: null };
  const touch = { at: '2026-10-10T15:00:00.000Z', source: 'meta_ctwa', campaign: null, adset: null, ad: null, ad_id: AD.source_id };
  const open = async (creative: Record<string, unknown>) => {
    mockApi({ ...contactsServer(contact({ attribution: attribution({ first_touch: touch, last_touch: touch }) })).routes, 'GET /ads/creatives': () => ({ body: { items: { [AD.source_id]: { ...AD, ...creative } } } }) });
    renderApp('/contacts');
    return openContact();
  };

  it('muestra el nombre real del anuncio, la campaña y el conjunto; el titular queda aparte', async () => {
    const d = await open({ ad_name: 'Prefiero sufrir así', adset_name: 'SERVICIOS PASIEL RMKT', campaign_name: 'SERVICIOS PASIEL - RMKT NOV 2026', names_status: 'ok' });
    const card = within(await d.findByLabelText('Anuncio de origen'));
    expect(await card.findByText('Prefiero sufrir así')).toBeInTheDocument();
    expect(card.getByText('SERVICIOS PASIEL - RMKT NOV 2026')).toBeInTheDocument();
    expect(card.getByText('SERVICIOS PASIEL RMKT')).toBeInTheDocument();
    expect(card.getByText('Titular: Define Tu Abdomen')).toBeInTheDocument();
  });

  it('sin id del anuncio, con los números cruzados en la dirección: «Origen» muestra el anuncio que Meta confirma', async () => {
    const t = { ...touch, source: 'landing', campaign: '120255212066100782', ad: '120255225487370782', adset: AD.source_id, ad_id: null };
    mockApi({ ...contactsServer(contact({ attribution: attribution({ first_touch: t, last_touch: t }) })).routes, 'GET /ads/creatives': () => ({ body: { items: { [AD.source_id]: { ...AD, headline: null, ad_name: 'OCUPACION#1', adset_name: 'Ocupación', campaign_name: 'Dueños', names_status: 'ok', thumbnail_url: 'https://files.test/o.jpg' } } } }) });
    renderApp('/contacts');
    const d = await openContact();
    expect(await d.findByRole('img', { name: 'Miniatura del anuncio «OCUPACION#1»' })).toBeInTheDocument();
    expect(d.getAllByText(/Dueños · OCUPACION#1/)).toHaveLength(2);
    expect(d.queryByText(/1202552/)).not.toBeInTheDocument();
  });

  it('si el token de Meta no puede leer anuncios avisa qué permiso falta, sin inventar nombres', async () => {
    const d = await open({ names_status: 'no_access' });
    const card = within(await d.findByLabelText('Anuncio de origen'));
    expect(await card.findByText(/necesita el permiso «ads_read»/)).toBeInTheDocument();
    expect(card.queryByText(/Campaña:/)).not.toBeInTheDocument();
  });
});
