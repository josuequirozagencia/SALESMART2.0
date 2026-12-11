// ADR-87 (Fase 4) en la web: disparadores del seguimiento de la IA, condiciones nuevas y «detenerse si el cliente responde» en el editor de automatizaciones.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanAction, type Automation } from '../src/features/automations/useAutomations';
import { opLabel, opsFor } from '../src/features/automations/labels';
import { authed, ME_ADMIN, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const NOW = new Date().toISOString();
const saved: Automation = {
  id: 'a1', name: 'Sin respuesta', description: null, status: 'draft', trigger: { type: 'follow_up_finished_no_reply', filter: {} }, conditions: [], actions: [], version: 1,
  recent: { done: 0, skipped: 0, failed: 0, queued: 0, waiting: 0 }, created_at: NOW, updated_at: NOW,
};

function server(created: unknown[], existing?: Automation): Record<string, Handler> {
  return {
    ...authed(ME_ADMIN),
    'GET /custom-fields': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /tags': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /pipelines': () => ({ body: { items: [], access: { manage: true, write: true, view_all: true } } }),
    'GET /queues': () => ({ body: { items: [], limits: { max_queues: 20 } } }),
    'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
    'GET /contacts/owners': () => ({ body: { items: [] } }),
    'GET /appointment-types': () => ({ body: { items: [], limits: { max_types: 50 }, variables: [] } }),
    'GET /agendas': () => ({ body: { items: [], limits: { max_agendas: 50 } } }),
    'GET /automations/settings': () => ({ body: { http_allowed_hosts: [], limits: { max_hosts: 20 } } }),
    'GET /automations': () => ({ body: { items: existing ? [existing] : created.length ? [{ ...saved, ...(created.at(-1) as Partial<Automation>) }] : [], limits: { max_automations: 50 } } }),
    'POST /automations': (c) => { created.push(c.body); return { status: 201, body: { ...saved, ...(c.body as Partial<Automation>) } }; },
    'GET /automations/a1/runs': () => ({ body: { items: [], next_cursor: null } }),
  };
}

describe('etiquetas y operadores', () => {
  it('cada condición del seguimiento ofrece solo comparaciones que el servidor acepta, dichas en español', () => {
    expect(opsFor('follow_up_status')).toEqual(['eq', 'neq']);
    expect(opsFor('follow_up_step')).toEqual(['gte', 'eq', 'lte']);
    expect(opsFor('follow_up_idle_days')).toEqual(['gte', 'gt', 'eq', 'lt', 'lte']);
    expect(opsFor('client_never_replied')).toEqual(['eq']);
    expect(opLabel('follow_up_step', 'gte')).toBe('es al menos');
    expect(opLabel('follow_up_idle_days', 'gt')).toBe('es más de');
    expect(opLabel('follow_up_status', 'neq')).toBe('no es');
  });

  it('la espera conserva la opción de detenerse solo cuando está encendida', () => {
    expect(cleanAction({ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true })).toEqual({ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true });
    expect(cleanAction({ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: false })).toEqual({ type: 'wait', amount: 3, unit: 'days' });
  });
});

describe('Automatizaciones · seguimiento de la IA', () => {
  it('arma «termina sin respuesta + nunca respondió → esperar 3 días deteniéndose si responde → tarea» y lo guarda con la forma exacta', async () => {
    const created: unknown[] = [];
    mockApi(server(created));
    renderApp('/automations/new');
    await userEvent.type(await screen.findByLabelText(/^Nombre/), 'Seguimiento sin respuesta');
    await userEvent.selectOptions(screen.getByLabelText('Cuando ocurre'), 'El seguimiento de la IA termina sin respuesta');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar condición' }));
    await userEvent.selectOptions(screen.getByLabelText('Condición 1: campo'), 'El cliente nunca ha respondido');
    expect(screen.getByLabelText('Condición 1: valor')).toHaveDisplayValue('Sí');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar condición' }));
    await userEvent.selectOptions(screen.getByLabelText('Condición 2: campo'), 'Días sin respuesta del cliente');
    await userEvent.selectOptions(screen.getByLabelText('Condición 2: comparación'), 'es más de');
    await userEvent.clear(screen.getByLabelText('Condición 2: número de días'));
    await userEvent.type(screen.getByLabelText('Condición 2: número de días'), '2');
    await userEvent.click(screen.getByRole('button', { name: 'Agregar acción' }));
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: qué hacer'), 'Esperar');
    await userEvent.clear(screen.getByLabelText('Acción 1: cuánto esperar'));
    await userEvent.type(screen.getByLabelText('Acción 1: cuánto esperar'), '3');
    await userEvent.selectOptions(screen.getByLabelText('Acción 1: unidad de la espera'), 'días');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Acción 1: detenerse si el cliente responde' }));
    await userEvent.click(screen.getByRole('button', { name: 'Guardar como borrador' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({
      trigger: { type: 'follow_up_finished_no_reply', filter: {} },
      conditions: [{ field: 'client_never_replied', op: 'eq', value: 'yes' }, { field: 'follow_up_idle_days', op: 'gt', value: '2' }],
      actions: [{ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true }],
    });
  });

  it('«envía un paso» pide el paso opcional y lo manda como número', async () => {
    const created: unknown[] = [];
    mockApi(server(created));
    renderApp('/automations/new');
    await userEvent.type(await screen.findByLabelText(/^Nombre/), 'Segundo paso');
    expect(screen.queryByLabelText('Paso (opcional)')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Cuando ocurre'), 'El seguimiento de la IA envía un paso');
    await userEvent.selectOptions(await screen.findByLabelText('Paso (opcional)'), 'Solo el paso 2');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar como borrador' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ trigger: { type: 'follow_up_step_sent', filter: { step: 2 } } });
  });

  it('una regla ya guardada con el paso como número se abre y se vuelve a guardar sin romperse', async () => {
    const existing: Automation = { ...saved, trigger: { type: 'follow_up_step_sent', filter: { step: 2 } as unknown as Record<string, string> }, conditions: [{ field: 'follow_up_status', op: 'eq', value: 'active' }], actions: [{ type: 'wait', amount: 1, unit: 'hours', cancel_if_client_replies: true }] };
    mockApi(server([], existing));
    renderApp('/automations/a1');
    expect(await screen.findByLabelText('Paso (opcional)')).toHaveDisplayValue('Solo el paso 2');
    expect(screen.getByLabelText('Condición 1: valor')).toHaveDisplayValue('En curso');
    expect(screen.getByRole('checkbox', { name: 'Acción 1: detenerse si el cliente responde' })).toBeChecked();
  });

  it('las condiciones del seguimiento se ofrecen con cualquier disparador y no se quitan al cambiar de disparador', async () => {
    mockApi(server([]));
    renderApp('/automations/new');
    await screen.findByLabelText(/^Nombre/);
    await userEvent.click(screen.getByRole('button', { name: 'Agregar condición' }));
    const field = screen.getByLabelText('Condición 1: campo');
    for (const name of ['Estado del seguimiento', 'Pasos enviados del seguimiento', 'Silencio del cliente', 'Días sin respuesta del cliente', 'El cliente nunca ha respondido']) expect(within(field).getByRole('option', { name })).toBeInTheDocument();
    await userEvent.selectOptions(field, 'Estado del seguimiento');
    await userEvent.selectOptions(screen.getByLabelText('Cuando ocurre'), 'Llega un mensaje del cliente');
    expect(screen.getByLabelText('Condición 1: campo')).toHaveDisplayValue('Estado del seguimiento');
  });
});
