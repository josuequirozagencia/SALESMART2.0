// ADR-87 · Fase 5 — el seguimiento con IA en Contactos (filtro, dirección de la página, consulta) y la tarjeta del tablero de Oportunidades.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FilterBar } from '../src/features/contacts/FilterBar';
import { filtersFromParams, filtersToParams } from '../src/features/contacts/contactUrl';
import { NO_CONTACT_FILTERS, contactsQuery, hasFilters, type ContactFilters } from '../src/features/contacts/useContacts';
import { followUpChip } from '../src/features/pipelines/OpportunityCard';
import { OpportunityFilterPanel } from '../src/features/pipelines/OpportunityFilterPanel';
import { NO_OPP_FILTERS, countOppFilters, filterParams } from '../src/features/pipelines/useOpportunities';

describe('Contactos: filtro de seguimiento', () => {
  it('viaja a la consulta y a la dirección de la página, y un valor que no existe se ignora', () => {
    const f: ContactFilters = { ...NO_CONTACT_FILTERS, followUp: 'paused' };
    expect(hasFilters(f)).toBe(true);
    expect(new URLSearchParams(contactsQuery(f)).get('follow_up')).toBe('paused');
    const p = filtersToParams(f);
    expect(p.get('follow_up')).toBe('paused');
    expect(filtersFromParams(p).followUp).toBe('paused');
    expect(filtersFromParams(new URLSearchParams('follow_up=nunca')).followUp).toBe('');
    expect(hasFilters(NO_CONTACT_FILTERS)).toBe(false);
    expect(new URLSearchParams(contactsQuery(NO_CONTACT_FILTERS)).has('follow_up')).toBe(false);
  });

  it('el selector cambia el filtro y el chip activo se puede quitar', async () => {
    const onChange = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (f: ContactFilters): ReactElement => <QueryClientProvider client={qc}><FilterBar filters={f} onChange={onChange} tags={[]} fields={[]} /></QueryClientProvider>;
    const { rerender } = render(ui(NO_CONTACT_FILTERS));
    await userEvent.selectOptions(screen.getByLabelText('Seguimiento con IA'), 'any');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ followUp: 'any' }));
    rerender(ui({ ...NO_CONTACT_FILTERS, followUp: 'any' }));
    const chips = screen.getByRole('list', { name: 'Filtros activos' });
    expect(chips.textContent).toContain('Seguimiento con IA: En curso o en pausa');
    await userEvent.click(screen.getByRole('button', { name: /Quitar/ }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ followUp: '' }));
  });
});

describe('Oportunidades: seguimiento en el tablero', () => {
  it('el chip dice paso y total con texto (no solo color); lo respondido o cancelado no se marca', () => {
    expect(followUpChip({ status: 'active', step: 2, total: 3 })).toMatchObject({ kind: 'accent', text: 'Seguimiento 2/3' });
    expect(followUpChip({ status: 'paused', step: 1, total: 2 })).toMatchObject({ kind: 'warn', text: 'Seguimiento en pausa 1/2' });
    expect(followUpChip({ status: 'finished_no_reply', step: 3, total: 3 })?.text).toBe('Seguimiento sin respuesta');
    expect(followUpChip({ status: 'replied', step: 2, total: 3 })).toBeNull();
    expect(followUpChip({ status: 'cancelled', step: 1, total: 3 })).toBeNull();
    expect(followUpChip(null)).toBeNull();
    expect(followUpChip(undefined)).toBeNull();
  });

  it('el filtro se cuenta, se envía y se elige en el panel', async () => {
    expect(countOppFilters({ ...NO_OPP_FILTERS, followUp: 'any' })).toBe(1);
    expect(filterParams({ ...NO_OPP_FILTERS, followUp: 'replied' }).get('follow_up')).toBe('replied');
    expect(filterParams(NO_OPP_FILTERS).has('follow_up')).toBe(false);
    const onChange = vi.fn();
    render(<OpportunityFilterPanel filters={NO_OPP_FILTERS} onChange={onChange} text="" onText={() => {}} viewAll owners={[]} tags={[]} />);
    await userEvent.selectOptions(screen.getByLabelText('Filtrar por seguimiento con IA'), 'paused');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ followUp: 'paused' }));
  });
});
