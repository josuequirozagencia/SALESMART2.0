import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Qualification } from '../src/features/contacts/QualificationSection';
import type { Contact, ContactAccess } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, trial, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const ALL: ContactAccess = { message: true, sell: true, view_all: true, write: true, delete: true, import: true, export: true };
const ANA: Contact = { id: 'c1', name: 'Ana Torres', email: null, phones: [{ e164: '+593987000111', primary: true }], owner: null, source: 'manual', consent: 'unknown', consent_updated_at: null, custom_fields: {}, tags: [], companies: [], attribution: null, created_at: '2026-10-10T15:00:00.000Z', updated_at: '2026-10-10T15:00:00.000Z' };
const BY_AI: Qualification = { interest: 'Curso de barbería', wants_schedule: true, wants_price: true, source: 'ai', by: null, agent: { id: 'g1', name: 'Sofía (IA)' }, conversation_id: 'conv-1', created_at: '2026-12-26T15:00:00.000Z', updated_at: '2026-12-26T15:00:00.000Z' };

async function openContact(start: Qualification | null, over: { contact?: Contact; routes?: Record<string, Handler> } = {}) {
  let current = start;
  const sent: unknown[] = [];
  const contact = over.contact ?? ANA;
  const api = mockApi({
    ...authed(ME_ADMIN, trial()),
    'GET /contacts': () => ({ body: { items: [contact], next_cursor: null, total: 1, access: ALL } }),
    'GET /contacts/owners': () => ({ body: { items: [] } }),
    'GET /contacts/c1': () => ({ body: contact }),
    'GET /contacts/c1/qualification': () => ({ body: { qualification: current } }),
    'PUT /contacts/c1/qualification': (c) => {
      sent.push(c.body);
      current = { ...(c.body as Pick<Qualification, 'interest' | 'wants_schedule' | 'wants_price'>), source: 'manual', by: { id: 'u1', name: 'Alicia Torres' }, agent: null, conversation_id: null, created_at: '2026-12-26T16:00:00.000Z', updated_at: '2026-12-26T16:00:00.000Z' };
      return { body: { qualification: current } };
    },
    'DELETE /contacts/c1/qualification': () => {
      current = null;
      return { body: { qualification: null } };
    },
    ...over.routes,
  });
  const user = userEvent.setup();
  renderApp('/contacts');
  await user.click(await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' }));
  const section = within(await screen.findByRole('region', { name: 'Calificación' }));
  return { user, api, sent, section };
}

describe('prospecto calificado en la ficha (ADR-102)', () => {
  it('muestra lo que marcó el agente y deja quitarlo', async () => {
    const { user, section } = await openContact(BY_AI);
    expect(await section.findByText('★ Prospecto calificado')).toBeInTheDocument();
    expect(section.getByText('Curso de barbería')).toBeInTheDocument();
    expect(section.getByText('horarios y precios')).toBeInTheDocument();
    expect(section.getByText(/Lo marcó Sofía \(IA\)/)).toBeInTheDocument();
    expect(section.getByRole('link', { name: 'Ver la conversación' })).toHaveAttribute('href', '/inbox/conv-1');
    await user.click(section.getByRole('button', { name: 'Quitar' }));
    expect(await section.findByRole('button', { name: 'Marcar como calificado' })).toBeInTheDocument();
  });

  it('se marca a mano con el interés y lo que quiere saber; sin eso no se envía', async () => {
    const { user, section, sent } = await openContact(null);
    await user.click(await section.findByRole('button', { name: 'Marcar como calificado' }));
    await user.click(section.getByRole('button', { name: 'Guardar calificación' }));
    expect(await section.findByText('Escribe el área o producto que le interesa.')).toBeInTheDocument();
    await user.type(section.getByLabelText('Área o producto que le interesa'), 'Blanqueamiento');
    await user.click(section.getByRole('button', { name: 'Guardar calificación' }));
    expect(await section.findByText('Marca si quiere saber horarios, precios o ambos.')).toBeInTheDocument();
    expect(sent).toHaveLength(0);
    await user.click(section.getByRole('checkbox', { name: 'Precios' }));
    await user.click(section.getByRole('button', { name: 'Guardar calificación' }));
    await waitFor(() => expect(sent).toEqual([{ interest: 'Blanqueamiento', wants_schedule: false, wants_price: true }]));
    expect(await section.findByText(/Lo marcó Alicia Torres/)).toBeInTheDocument();
  });

  it('a quien pidió no ser contactado no se le ofrece marcarlo', async () => {
    const { section } = await openContact(null, { contact: { ...ANA, consent: 'revoked' } });
    expect(await section.findByText(/Pidió no ser contactado/)).toBeInTheDocument();
    expect(section.queryByRole('button', { name: 'Marcar como calificado' })).toBeNull();
  });

  it('si no se puede leer lo dice, sin romper la ficha', async () => {
    const { section } = await openContact(null, { routes: { 'GET /contacts/c1/qualification': () => err(404, 'NOT_FOUND') } });
    expect(await section.findByText('No pudimos cargar la calificación.')).toBeInTheDocument();
  });
});
