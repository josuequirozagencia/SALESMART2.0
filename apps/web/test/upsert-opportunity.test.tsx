// ADR-54: «Crear o actualizar oportunidad»: pipeline por omisión o elegido y solo etapas abiertas.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanAction } from '../src/features/automations/useAutomations';
import { authed, ME_ADMIN, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const stage = (id: string, name: string, kind: string, position: number) => ({ id, name, kind, position, color: 'gray', is_hidden: false });

function server(created: unknown[]): Record<string, Handler> {
  return {
    ...authed(ME_ADMIN),
    'GET /custom-fields': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /tags': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /pipelines': () => ({ body: { items: [
      { id: 'p1', name: 'Ventas', appointment_stage_id: null, stages: [stage('s1', 'Calificado', 'open', 0), stage('s2', 'Ganada', 'won', 1), stage('s3', 'Perdida', 'lost', 2)] },
      { id: 'p2', name: 'Cursos', appointment_stage_id: null, stages: [stage('s4', 'Interesado', 'open', 0)] },
    ], access: { manage: true, write: true, view_all: true } } }),
    'GET /queues': () => ({ body: { items: [], limits: { max_queues: 20 } } }),
    'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
    'GET /contacts/owners': () => ({ body: { items: [] } }),
    'GET /appointment-types': () => ({ body: { items: [], limits: { max_types: 50 }, variables: [] } }),
    'GET /agendas': () => ({ body: { items: [], limits: { max_agendas: 50 } } }),
    'GET /automations/settings': () => ({ body: { http_allowed_hosts: [], limits: { max_hosts: 20 } } }),
    'GET /automations': () => ({ body: { items: [], limits: { max_automations: 50 } } }),
    'POST /automations': (c) => { created.push(c.body); return { status: 201, body: { id: 'a1', ...(c.body as object) } }; },
  };
}

describe('acción «Crear o actualizar oportunidad»', () => {
  it('manda el pipeline solo cuando se elige uno', () => {
    expect(cleanAction({ type: 'upsert_opportunity', stage_id: 's1' })).toEqual({ type: 'upsert_opportunity', stage_id: 's1' });
    expect(cleanAction({ type: 'upsert_opportunity', stage_id: 's4', pipeline_id: 'p2', lost_reason: 'x' })).toEqual({ type: 'upsert_opportunity', stage_id: 's4', pipeline_id: 'p2' });
  });

  it('ofrece el pipeline por omisión y solo etapas abiertas; al cambiar de pipeline pide la etapa otra vez', async () => {
    const created: unknown[] = [];
    mockApi(server(created));
    renderApp('/automations/new');
    await userEvent.type(await screen.findByLabelText(/^Nombre/), 'Calificado');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar acción' }));
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: qué hacer'), 'Crear o actualizar oportunidad');
    const pipeline = screen.getByLabelText('Acción 1: pipeline');
    const etapa = screen.getByLabelText('Acción 1: etapa');
    expect(within(pipeline).getByRole('option', { name: 'Ventas (por omisión)' })).toBeInTheDocument();
    expect(within(etapa).getAllByRole('option').map((o) => o.textContent)).toEqual(['Elige una etapa', 'Calificado']);
    await userEvent.selectOptions(etapa, 'Calificado');
    await userEvent.selectOptions(pipeline, 'Cursos');
    expect(etapa).toHaveValue('');
    await userEvent.selectOptions(etapa, 'Interesado');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar como borrador' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ actions: [{ type: 'upsert_opportunity', pipeline_id: 'p2', stage_id: 's4' }] });
  });
});
