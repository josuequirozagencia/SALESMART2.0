// ADR-108 — la migración 0212 pasa a la etapa ganada a quien YA tenía una venta o la etiqueta «Venta» (varias empresas, RLS forzada, repetible)
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ORG_A, ORG_B } from '../support/constants';
import { requireDb } from '../support/harness';

const info = requireDb();
const SOLD = '2026-11-20T15:00:00.000Z';
let admin: Client;
let user = '';

const id = async (sql: string, args: unknown[]): Promise<string> => (await admin.query(`${sql} RETURNING id`, args)).rows[0].id as string;
const contact = (org: string, name: string) => id(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3)`, [org, name, user]);
const stage = (org: string, pipe: string, name: string, pos: number, kind: string) => id(`INSERT INTO pipeline_stages(id, organization_id, pipeline_id, name, position, kind) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`, [org, pipe, name, pos, kind]);
const tag = (org: string, name: string, key: string | null) => id(`INSERT INTO tags(id, organization_id, name, color, is_system, system_key) VALUES (gen_random_uuid(), $1, $2, '#d97706', $3, $4)`, [org, name, key !== null, key]);
const mark = (org: string, c: string, t: string) => admin.query(`INSERT INTO contact_tags(organization_id, contact_id, tag_id, set_by) VALUES ($1, $2, $3, 'system')`, [org, c, t]);
const opp = (org: string, pipe: string, st: string, c: string, status: string) =>
  id(`INSERT INTO opportunities(id, organization_id, pipeline_id, stage_id, contact_id, amount, status, lost_reason, closed_at, created_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 70, $5, CASE WHEN $5 = 'lost' THEN 'Precio' END, CASE WHEN $5 <> 'open' THEN now() END, '2026-11-01')`, [org, pipe, st, c, status]);
async function sale(org: string, c: string, amount: number, cancelled = false): Promise<void> {
  const q = await id(`INSERT INTO queues(id, organization_id, name) VALUES (gen_random_uuid(), $1, $2)`, [org, `Q ${c}`]);
  const p = await id(`INSERT INTO queue_products(id, organization_id, queue_id, name, kind, price) VALUES (gen_random_uuid(), $1, $2, 'Curso', 'service', $3)`, [org, q, amount]);
  await admin.query(
    `INSERT INTO sales(id, organization_id, contact_id, queue_id, product_id, product_name, product_kind, quantity, amount, currency, seller_id, idempotency_key, created_by, created_at, status, cancelled_at, cancelled_by, cancel_reason)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Curso', 'service', 1, $5, 'USD', $6, 'clave-' || gen_random_uuid(), $6, $7, CASE WHEN $8 THEN 'cancelled' ELSE 'active' END, CASE WHEN $8 THEN now() END, CASE WHEN $8 THEN $6::uuid END, CASE WHEN $8 THEN 'Error' END)`,
    [org, c, q, p, amount, user, SOLD, cancelled],
  );
}
const of = async (c: string) =>
  (await admin.query(`SELECT o.id, o.status, o.amount, o.closed_at, o.lost_reason, s.name AS stage FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id WHERE o.contact_id = $1 ORDER BY o.created_at`, [c])).rows as Array<Record<string, unknown>>;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});
beforeEach(async () => {
  await admin.query('TRUNCATE stage_history, opportunities, pipeline_stages, pipelines, sales, queue_products, queues, contact_tags, tags, contacts, organizations, users CASCADE');
  for (const [o, name] of [[ORG_A, 'A'], [ORG_B, 'B']] as const) await admin.query(`INSERT INTO organizations(id, kind, name, timezone) VALUES ($1, 'client', $2, 'UTC')`, [o, name]);
  user = await id(`INSERT INTO users(id, email, password_hash, status) VALUES (gen_random_uuid(), 'x@x.test', '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', 'active')`, []);
});

describe('migración 0212 · ganado por venta', () => {
  it('mueve o crea lo que falta en cada empresa, respeta lo que ya estaba y se puede repetir', async () => {
    const block = readFileSync(path.join(__dirname, '../../src/db/migrations/0212_ganado_por_venta.sql'), 'utf8');
    const pipe = await id(`INSERT INTO pipelines(id, organization_id, name, position) VALUES (gen_random_uuid(), $1, 'Ventas', 0)`, [ORG_A]);
    const st = { open: await stage(ORG_A, pipe, 'Nuevo', 0, 'open'), won: await stage(ORG_A, pipe, 'Cerrado', 1, 'won'), lost: await stage(ORG_A, pipe, 'Perdido', 2, 'lost') };
    const system = await tag(ORG_A, 'Venta (Meta)', 'sale');
    const own = await tag(ORG_A, 'VENTA', null);
    const vip = await tag(ORG_A, 'VIP', null);
    const names = ['sold', 'open', 'lost', 'tagged', 'own', 'vip', 'cancelled', 'already'] as const;
    const c = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await contact(ORG_A, n)]))) as Record<(typeof names)[number], string>;
    await sale(ORG_A, c.sold, 40); // venta sin oportunidad → se crea
    await sale(ORG_A, c.open, 40);
    const openOpp = await opp(ORG_A, pipe, st.open, c.open, 'open'); // abierta → pasa a ganada con su monto
    await mark(ORG_A, c.lost, system);
    const lostOpp = await opp(ORG_A, pipe, st.lost, c.lost, 'lost'); // perdida → pasa a ganada
    await mark(ORG_A, c.tagged, system);
    await mark(ORG_A, c.own, own);
    await mark(ORG_A, c.vip, vip); // otra etiqueta → nada
    await sale(ORG_A, c.cancelled, 40, true);
    await mark(ORG_A, c.cancelled, system); // solo ventas anuladas → nada
    await sale(ORG_A, c.already, 40);
    await opp(ORG_A, pipe, st.won, c.already, 'won');
    const again = await opp(ORG_A, pipe, st.open, c.already, 'open'); // ya ganó antes y sigue otra negociación → no se toca
    const b = await contact(ORG_B, 'de B');
    await sale(ORG_B, b, 90); // empresa sin pipeline → se crea el de por omisión

    const owner = new Client({ connectionString: info.ownerUrl }); // con RLS forzada
    await owner.connect();
    try {
      for (const pass of [1, 2]) {
        await owner.query(block);
        const w = (over: Record<string, unknown>) => [expect.objectContaining({ status: 'won', stage: 'Cerrado', lost_reason: null, ...over })];
        expect(await of(c.sold), `pasada ${pass}`).toEqual(w({ amount: '40.00', closed_at: new Date(SOLD) }));
        expect(await of(c.open)).toEqual(w({ id: openOpp, amount: '70.00', closed_at: new Date(SOLD) }));
        expect(await of(c.lost)).toEqual(w({ id: lostOpp }));
        expect(await of(c.tagged)).toEqual(w({ amount: '0.00' }));
        expect(await of(c.own)).toEqual(w({}));
        expect(await of(c.vip)).toEqual([]);
        expect(await of(c.cancelled)).toEqual([]);
        expect((await of(c.already)).find((o) => o['id'] === again)).toMatchObject({ status: 'open' });
        expect(await of(c.already)).toHaveLength(2);
        expect(await of(b)).toEqual([expect.objectContaining({ status: 'won', stage: 'Ganado', amount: '90.00' })]);
        expect((await admin.query(`SELECT count(*)::int n FROM stage_history`)).rows[0].n).toBe(6);
      }
    } finally {
      await owner.end();
    }
  });
});
