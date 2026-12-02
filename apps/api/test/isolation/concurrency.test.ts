// Concurrencia: ≥200 transacciones, 3 organizaciones, pool pequeño (mucha reutilización de conexiones): cero fugas.
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { contacts } from '../fixtures/schema';
import { ORG_A, ORG_B, ORG_C } from '../support/constants';
import { asOrg, makeRig, sleep } from '../support/harness';

const rig = makeRig({ appMax: 5 });
afterAll(() => rig.close());

describe('concurrencia multiempresa', () => {
  it('240 transacciones intercaladas (3 orgs, pool 5): cada una solo ve y escribe lo suyo', async () => {
    const orgs = [ORG_A, ORG_B, ORG_C];
    const N = 240;
    const written = { [ORG_A]: 0, [ORG_B]: 0, [ORG_C]: 0 } as Record<string, number>;
    const label = (o: string) => (o === ORG_A ? 'A' : o === ORG_B ? 'B' : 'C');
    const leaks: string[] = [];

    await Promise.all(
      Array.from({ length: N }, (_, i) => {
        const org = orgs[Math.floor(Math.random() * 3)]!;
        return asOrg(org, () =>
          rig.db.withTenant(async (tx) => {
            await sleep(Math.random() * 15);
            const before = await tx.select().from(contacts);
            for (const r of before) if (r.organizationId !== org) leaks.push(`lectura: fila de ${r.organizationId} en ${org}`);
            if (i % 2 === 0) {
              await tx.insert(contacts).values({ name: `conc-${label(org)}-${i}` });
              written[org] = (written[org] ?? 0) + 1;
            }
            await sleep(Math.random() * 15);
            const after = await tx.select().from(contacts);
            for (const r of after) if (r.organizationId !== org) leaks.push(`lectura2: fila de ${r.organizationId} en ${org}`);
          }),
        );
      }),
    );
    expect(leaks).toEqual([]);

    // Verificación independiente con superusuario (bypassa RLS): cada fila `conc-X-*` pertenece a la org X
    const admin = new Client({ connectionString: rig.info.adminDbUrl });
    await admin.connect();
    try {
      const rows = (await admin.query(`SELECT organization_id, name FROM fx_contacts WHERE name LIKE 'conc-%'`)).rows as Array<{ organization_id: string; name: string }>;
      for (const r of rows) expect(r.organization_id, r.name).toBe(r.name.split('-')[1] === 'A' ? ORG_A : r.name.split('-')[1] === 'B' ? ORG_B : ORG_C);
      for (const o of orgs) expect(rows.filter((r) => r.organization_id === o).length).toBe(written[o]);
      expect(rows.length).toBe(Object.values(written).reduce((a, b) => a + b, 0));
      expect(rows.length).toBeGreaterThan(80);
      await admin.query(`DELETE FROM fx_contacts WHERE name LIKE 'conc-%'`);
    } finally {
      await admin.end();
    }
    expect(rig.appPool.totalCount).toBeLessThanOrEqual(5);
  });
});

describe('bloqueo de transacción por organización + clave (V28 · Fase A: base de la reserva atómica por agenda)', () => {
  /** El mismo patrón que ya usa `openConversation`: `pg_advisory_xact_lock` sobre la clave y `app_org()`. */
  const critical = (name: string, key: string, holdMs: number, order: string[], org = ORG_A) =>
    asOrg(org, () =>
      rig.db.withTenant(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agenda:${key}`}::text || ':' || app_org()::text, 0))`);
        order.push(`${name}:entra`);
        await sleep(holdMs);
        order.push(`${name}:sale`);
      }),
    );
  const later = <T,>(ms: number, fn: () => Promise<T>): Promise<T> => sleep(ms).then(fn);

  it('dos transacciones por la misma agenda se serializan; otra agenda u otra empresa no esperan', async () => {
    const same: string[] = [];
    await Promise.all([critical('a1', 'X', 150, same), later(30, () => critical('a2', 'X', 10, same))]);
    expect(same).toEqual(['a1:entra', 'a1:sale', 'a2:entra', 'a2:sale']);

    const apart: string[] = [];
    await Promise.all([critical('b1', 'X', 200, apart), later(30, () => critical('b2', 'Y', 10, apart)), later(30, () => critical('b3', 'X', 10, apart, ORG_B))]);
    expect(apart.indexOf('b2:sale')).toBeLessThan(apart.indexOf('b1:sale'));
    expect(apart.indexOf('b3:sale')).toBeLessThan(apart.indexOf('b1:sale'));
  });

  it('el bloqueo se suelta al confirmar o al fallar (no queda ninguno colgado en la conexión reutilizada)', async () => {
    await expect(asOrg(ORG_A, () => rig.db.withTenant(async (tx) => { await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'agenda:Z'}::text || ':' || app_org()::text, 0))`); throw new Error('falla a propósito'); }))).rejects.toThrow('falla a propósito');
    const order: string[] = [];
    await critical('c1', 'Z', 5, order);
    expect(order).toEqual(['c1:entra', 'c1:sale']);
  });

  it('con `lock_timeout` quien espera de más recibe un error en vez de agotar el pool', async () => {
    const held = critical('d1', 'W', 300, []);
    const waiter = later(40, () => asOrg(ORG_A, () => rig.db.withTenant(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '80ms'`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'agenda:W'}::text || ':' || app_org()::text, 0))`);
    })));
    await expect(waiter).rejects.toThrow();
    await held;
  });
});
