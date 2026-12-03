import { sql } from 'drizzle-orm';
import type { TenantTx } from './types';

/**
 * Limita cuánto se esperan los bloqueos que `fn` pida dentro de la transacción en curso; al vencer, PostgreSQL falla con `55P03` (`lock_not_available`) y la transacción se revierte.
 * El límite es LOCAL a la transacción y, si `fn` termina bien, vuelve al valor por omisión.
 */
export async function withLockTimeout<T>(tx: TenantTx, ms: number, fn: () => Promise<T>): Promise<T> {
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${Math.trunc(ms)}ms`}, true)`);
  const out = await fn();
  await tx.execute(sql`SET LOCAL lock_timeout TO DEFAULT`);
  return out;
}
