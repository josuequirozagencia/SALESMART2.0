// ADR-87 — la reconstrucción de las cadenas históricas de la migración 0182 (varias empresas, RLS forzada, repetible)
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ORG_A, ORG_B } from '../support/constants';
import { requireDb } from '../support/harness';

const info = requireDb();
let admin: Client;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});
beforeEach(async () => {
  await admin.query('TRUNCATE agent_follow_up_chains, agent_follow_up_runs, agent_follow_up_steps, agent_follow_ups, agents, messages, conversations, contact_phones, contacts, channel_accounts, organizations CASCADE');
  for (const [id, name] of [[ORG_A, 'A'], [ORG_B, 'B']] as const) await admin.query(`INSERT INTO organizations(id, kind, name, timezone) VALUES ($1, 'client', $2, 'UTC')`, [id, name]);
});

interface Fx { agent: string; conv: string }
async function fixture(org: string): Promise<Fx> {
  const channel = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas') RETURNING id`, [org])).rows[0].id as string;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Cliente') RETURNING id`, [org])).rows[0].id as string;
  const conv = (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'unassigned', now(), now(), 0, '593987000000') RETURNING id`, [org, contact, channel])).rows[0].id as string;
  const agent = (await admin.query(`INSERT INTO agents(id, organization_id, name, model) VALUES (gen_random_uuid(), $1, 'Sofía', 'gpt-4o-mini') RETURNING id`, [org])).rows[0].id as string;
  const fu = (await admin.query(`INSERT INTO agent_follow_ups(id, organization_id, agent_id, scenario, enabled) VALUES (gen_random_uuid(), $1, $2, 'stopped_replying', true) RETURNING id`, [org, agent])).rows[0].id as string;
  for (const [i, d] of [[1, 5], [2, 60], [3, 120]]) await admin.query(`INSERT INTO agent_follow_up_steps(id, organization_id, follow_up_id, position, delay_minutes, mode, fixed_text) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'fixed_text', 'Hola')`, [org, fu, i, d]);
  return { agent, conv };
}
let n = 0;
async function run(org: string, f: Fx, chainAt: string, pos: number, status: string, reason: string | null): Promise<void> {
  n += 1;
  await admin.query(
    `INSERT INTO agent_follow_up_runs(id, organization_id, agent_id, conversation_id, scenario, chain_id, chain_inbound_at, anchor_at, step_position, due_at, status, reason, processed_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 'stopped_replying', $4, $5, $5, $6, $5::timestamptz + interval '1 hour', $7, $8, CASE WHEN $7 = 'pending' THEN NULL ELSE $5::timestamptz + interval '2 hour' END)`,
    [org, f.agent, f.conv, '00000000-0000-4000-8000-00000000dead', chainAt, pos, status, reason],
  );
  void n;
}

describe('migración 0182 · cadenas históricas', () => {
  it('reconstruye el estado de cada cadena desde sus pasos, en todas las empresas, y se puede repetir', async () => {
    const block = readFileSync(path.join(__dirname, '../../src/db/migrations/0182_seguimiento_ia_dato.sql'), 'utf8').split('--> statement-breakpoint').find((x) => x.includes('DO $$'))!;
    const a = await fixture(ORG_A);
    const b = await fixture(ORG_B);
    // Antes de la migración los pasos no tenían cadena: se quita la restricción solo para este ensayo y se repone al final
    await admin.query('ALTER TABLE agent_follow_up_runs DROP CONSTRAINT agent_follow_up_runs_chain_fk, ALTER COLUMN chain_id DROP NOT NULL');
    try {
      await admin.query(`UPDATE agent_follow_up_runs SET chain_id = NULL`);
      // Conversación A: tres cadenas viejas. La última sigue pendiente (vigente)
      await run(ORG_A, a, '2026-12-01T10:00:00Z', 1, 'sent', null);
      await run(ORG_A, a, '2026-12-01T10:00:00Z', 2, 'cancelled', 'client_replied'); // respondió tras el paso 1
      await run(ORG_A, a, '2026-12-02T10:00:00Z', 1, 'sent', null);
      await run(ORG_A, a, '2026-12-02T10:00:00Z', 2, 'sent', null);
      await run(ORG_A, a, '2026-12-02T10:00:00Z', 3, 'sent', null); // la secuencia corrió completa
      await run(ORG_A, a, '2026-12-03T10:00:00Z', 1, 'sent', null);
      await run(ORG_A, a, '2026-12-03T10:00:00Z', 2, 'pending', null); // viva
      // Conversación B: una cadena cortada por la ventana de WhatsApp
      await run(ORG_B, b, '2026-12-01T10:00:00Z', 1, 'skipped', 'window_closed');
      await admin.query(`UPDATE agent_follow_up_runs SET chain_id = NULL`);
      const owner = new Client({ connectionString: info.ownerUrl }); // con RLS forzada: sin el bucle por empresa no vería nada
      await owner.connect();
      try {
        await owner.query(block);
        const snapshot = async () =>
          (await admin.query(`SELECT conversation_id, chain_inbound_at, status, ended_reason, last_step_sent, total_steps, is_current, origin, silence_kind, replied_step FROM agent_follow_up_chains ORDER BY conversation_id, chain_inbound_at`)).rows;
        const first = await snapshot();
        expect(first).toHaveLength(4);
        const of = (conv: string, day: string) => first.find((r) => r.conversation_id === conv && new Date(r.chain_inbound_at).toISOString().startsWith(day))!;
        expect(of(a.conv, '2026-12-01')).toMatchObject({ status: 'replied', ended_reason: 'client_replied', last_step_sent: 1, replied_step: 1, is_current: false, origin: 'auto', silence_kind: 'stopped_replying', total_steps: 3 });
        expect(of(a.conv, '2026-12-02')).toMatchObject({ status: 'finished_no_reply', ended_reason: 'sequence_finished', last_step_sent: 3, is_current: false });
        expect(of(a.conv, '2026-12-03')).toMatchObject({ status: 'active', ended_reason: null, last_step_sent: 1, is_current: true });
        expect(of(b.conv, '2026-12-01')).toMatchObject({ status: 'cancelled', ended_reason: 'window_closed', last_step_sent: 0, is_current: true });
        // Todos los pasos quedaron ligados a su cadena
        expect((await admin.query(`SELECT count(*)::int AS n FROM agent_follow_up_runs WHERE chain_id IS NULL`)).rows[0].n).toBe(0);
        expect((await admin.query(`SELECT count(*)::int AS n FROM agent_follow_up_runs r JOIN agent_follow_up_chains c ON c.organization_id = r.organization_id AND c.id = r.chain_id AND c.conversation_id = r.conversation_id AND c.chain_inbound_at = r.chain_inbound_at`)).rows[0].n).toBe(8);
        // Repetirla no cambia nada
        await owner.query(block);
        expect(await snapshot()).toEqual(first);
      } finally {
        await owner.end();
      }
    } finally {
      await admin.query('TRUNCATE agent_follow_up_chains, agent_follow_up_runs CASCADE');
      await admin.query('ALTER TABLE agent_follow_up_runs ALTER COLUMN chain_id SET NOT NULL, ADD CONSTRAINT agent_follow_up_runs_chain_fk FOREIGN KEY (organization_id, chain_id) REFERENCES agent_follow_up_chains(organization_id, id)');
    }
  });
});
