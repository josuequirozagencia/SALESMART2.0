// ADR-87 (opción A): una regla puede mover la oportunidad a «perdida», con su motivo; «ganada» no se ofrece.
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
    'GET /pipelines': () => ({ body: { items: [{ id: 'p1', name: 'Ventas', appointment_stage_id: null, stages: [stage('s1', 'Nuevo', 'open', 0), stage('s2', 'Ganada', 'won', 1), stage('s3', 'Perdida', 'lost', 2)] }], access: { manage: true, write: true, view_all: true } } }),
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

describe('acción «mover de etapa» a perdida', () => {
  it('envía el motivo solo cuando lo hay y nunca vacío', () => {
    expect(cleanAction({ type: 'move_stage', stage_id: 's1', lost_reason: ' Sin respuesta ' })).toEqual({ type: 'move_stage', stage_id: 's1', lost_reason: 'Sin respuesta' });
    expect(cleanAction({ type: 'move_stage', stage_id: 's1', lost_reason: '   ' })).toEqual({ type: 'move_stage', stage_id: 's1' });
    expect(cleanAction({ type: 'move_stage', stage_id: 's1' })).toEqual({ type: 'move_stage', stage_id: 's1' });
  });

  it('«crear si no tiene»: se marca en una etapa abierta, se guarda y desaparece en «perdida»', async () => {
    const created: unknown[] = [];
    mockApi(server(created));
    renderApp('/automations/new');
    await userEvent.type(await screen.findByLabelText(/^Nombre/), 'Calificado');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar acción' }));
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: qué hacer'), 'Mover la oportunidad de etapa');
    const select = screen.getByLabelText('Acción 1: etapa');
    const box = 'Acción 1: crear la oportunidad si no tiene';
    expect(screen.queryByLabelText(box)).toBeNull();
    await userEvent.selectOptions(select, 'Nuevo');
    await userEvent.click(screen.getByLabelText(box));
    await userEvent.selectOptions(select, 'Perdida (cierra)');
    expect(screen.queryByLabelText(box)).toBeNull();
    await userEvent.selectOptions(select, 'Nuevo');
    expect(screen.getByLabelText(box)).not.toBeChecked();
    await userEvent.click(screen.getByLabelText(box));
    await userEvent.click(screen.getByRole('button', { name: 'Guardar como borrador' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ actions: [{ type: 'move_stage', stage_id: 's1', create_if_missing: true }] });
  });

  it('el editor ofrece «perdida» (no «ganada»), propone el motivo y lo quita al volver a una etapa abierta', async () => {
    const created: unknown[] = [];
    mockApi(server(created));
    renderApp('/automations/new');
    await userEvent.type(await screen.findByLabelText(/^Nombre/), 'Descalificar');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar acción' }));
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: qué hacer'), 'Mover la oportunidad de etapa');
    const select = screen.getByLabelText('Acción 1: etapa');
    expect(within(select).queryByRole('option', { name: /Ganada/ })).toBeNull();
    await userEvent.selectOptions(select, 'Perdida (cierra)');
    expect(screen.getByLabelText('Acción 1: motivo de la pérdida')).toHaveValue('Sin respuesta');
    await userEvent.selectOptions(select, 'Nuevo');
    expect(screen.queryByLabelText('Acción 1: motivo de la pérdida')).toBeNull();
    await userEvent.selectOptions(select, 'Perdida (cierra)');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar como borrador' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ actions: [{ type: 'move_stage', stage_id: 's3', lost_reason: 'Sin respuesta' }] });
  });
});
