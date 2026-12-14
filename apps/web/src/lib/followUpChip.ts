import type { PillKind } from '../ui/Pill';

/** Qué dice la tarjeta o la fila sobre el seguimiento con IA del contacto (texto, nunca solo color). Solo lo que sigue vivo o terminó sin respuesta: lo respondido o cancelado no se marca. */
export function followUpChip(f: { status: string; step: number; total: number } | null | undefined): { kind: PillKind; text: string; label: string } | null {
  if (!f) return null;
  const n = `${f.step}/${f.total}`;
  if (f.status === 'active') return { kind: 'accent', text: `Seguimiento ${n}`, label: `Seguimiento con IA en curso: paso ${f.step} de ${f.total}` };
  if (f.status === 'paused') return { kind: 'warn', text: `Seguimiento en pausa ${n}`, label: `Seguimiento con IA en pausa: paso ${f.step} de ${f.total}` };
  if (f.status === 'finished_no_reply') return { kind: 'muted', text: 'Seguimiento sin respuesta', label: 'El seguimiento con IA terminó y el cliente no respondió' };
  return null;
}
