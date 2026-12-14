// La columna «Seguimiento» de Contactos (ADR-87): dice el estado con texto y no marca lo cancelado.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { catalogOf, DEFAULT_COLUMNS, normalizeColumns } from '../src/features/contacts/columns';
import { followUpChip } from '../src/lib/followUpChip';

describe('columna «Seguimiento» de Contactos', () => {
  it('está en el catálogo, no viene puesta por omisión y se puede guardar', () => {
    const catalog = catalogOf([]);
    expect(catalog.map((c) => c.key)).toContain('follow_up');
    expect(DEFAULT_COLUMNS).not.toContain('follow_up');
    expect(normalizeColumns(['follow_up'], catalog)).toEqual(['name', 'follow_up']);
  });

  it('el chip nombra paso y total, y no marca lo respondido o cancelado', () => {
    const chip = followUpChip({ status: 'active', step: 2, total: 3 });
    render(<span aria-label={chip!.label}>{chip!.text}</span>);
    expect(screen.getByLabelText('Seguimiento con IA en curso: paso 2 de 3')).toHaveTextContent('Seguimiento 2/3');
    expect(followUpChip({ status: 'cancelled', step: 1, total: 3 })).toBeNull();
    expect(followUpChip(null)).toBeNull();
  });
});
