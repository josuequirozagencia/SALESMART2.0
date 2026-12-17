// Pixel y mensajería de Meta por sucursal · Fase 1 (2026-12-17): el modelo de datos (`meta_branches` y los enlaces), sus reglas en la base, el aislamiento entre empresas
// y el relleno de la migración 0190 (sucursal «Por omisión» con la configuración de hoy y la conexión de cada clic que ya existe).
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ORG_A, ORG_B } from '../support/constants';
import { requireDb } from '../support/harness';

const info = requireDb();
let admin: Client;

const DATASET_A = '111122223333444';
const SEALED_A = 'v1.sobre-cifrado-de-prueba-A';

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});
beforeEach(async () => {
  await admin.query('TRUNCATE meta_events, meta_branches, meta_settings, contact_touch_events, messages, conversations, queues, channel_accounts, contact_tags, tags, contacts, organizations CASCADE');
  for (const [id, name] of [[ORG_A, 'SICP'], [ORG_B, 'Otra']] as const) await admin.query(`INSERT INTO organizations(id, kind, name, timezone) VALUES ($1, 'client', $2, 'UTC')`, [id, name]);
});

const one = async <T = string>(q: string, p: unknown[] = []): Promise<T> => Object.values((await admin.query(q, p)).rows[0] ?? {})[0] as T;
const channel = async (org: string, provider: string, name: string): Promise<string> =>
  (await admin.query(`INSERT INTO channel_accounts(organization_id, id, provider, name) VALUES ($1, gen_random_uuid(), $2, $3) RETURNING id`, [org, provider, name])).rows[0].id as string;
const contact = async (org: string, name: string, clid: string | null): Promise<string> =>
  (await admin.query(`INSERT INTO contacts(id, organization_id, name, ctwa_cl_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, name, clid])).rows[0].id as string;
let seq = 0;
/** Una conversación del contacto por esa conexión, con un mensaje entrante a esa hora. */
async function chat(org: string, contactId: string, ch: string, at: Date): Promise<void> {
  seq += 1;
  const conv = (
    await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, last_message_at, last_inbound_at, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'unassigned', $4, $4, $5) RETURNING id`, [org, contactId, ch, at, `59398${String(seq).padStart(6, '0')}`])
  ).rows[0].id as string;
  await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', 'text', 'hola', 'received', $5)`, [org, conv, ch, `wamid.SB${seq}`, at]);
}
const click = async (org: string, contactId: string, clid: string, at: Date): Promise<string> =>
  (await admin.query(`INSERT INTO contact_touch_events(id, organization_id, contact_id, occurred_at, kind, source, ctwa_clid, origin_ref) VALUES (gen_random_uuid(), $1, $2, $3, 'ad_click', 'meta_ctwa', $4, $4) RETURNING id`, [org, contactId, at, clid])).rows[0].id as string;
const branch = (org: string, name: string, over: Record<string, unknown> = {}) => {
  const v = { is_default: false, status: 'active', dataset_id: null, ...over };
  return admin.query(`INSERT INTO meta_branches(organization_id, id, name, is_default, status, dataset_id) VALUES ($1, gen_random_uuid(), $2, $3, $4, $5) RETURNING id`, [org, name, v.is_default, v.status, v.dataset_id]);
};
async function fails(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return String((e as { constraint?: string; code?: string }).constraint ?? (e as { code?: string }).code);
  }
  throw new Error('se esperaba un rechazo de la base');
}

describe('sucursales de Meta · reglas en la base', () => {
  it('una sola sucursal por omisión por empresa, activa; nombre único sin importar mayúsculas; pixel solo dígitos', async () => {
    await branch(ORG_A, 'Por omisión', { is_default: true });
    expect(await fails(branch(ORG_A, 'Otra por omisión', { is_default: true }))).toBe('meta_branches_one_default_uq');
    await branch(ORG_B, 'Por omisión', { is_default: true }); // cada empresa la suya
    expect(await fails(branch(ORG_A, 'POR OMISIÓN'))).toBe('meta_branches_org_name_uq');
    expect(await fails(branch(ORG_B, 'Inactiva', { is_default: true, status: 'inactive' }))).toBe('meta_branches_default_active');
    expect(await fails(branch(ORG_A, 'Norte', { dataset_id: 'abc123' }))).toBe('meta_branches_dataset_shape');
    expect(await fails(branch(ORG_A, '   '))).toBe('meta_branches_name_shape');
    const sur = (await branch(ORG_A, 'Sur')).rows[0].id as string;
    expect(await fails(admin.query(`UPDATE meta_branches SET status = 'paused' WHERE id = $1`, [sur]))).toBe('meta_branches_status_valid');
    // Token: sobre, versión de llave y últimos 4 van juntos; `legacy_aad` solo con sobre
    expect(await fails(admin.query(`UPDATE meta_branches SET credentials_sealed = 'x' WHERE id = $1`, [sur]))).toBe('meta_branches_credentials_pair');
    expect(await fails(admin.query(`UPDATE meta_branches SET legacy_aad = true WHERE id = $1`, [sur]))).toBe('meta_branches_legacy_needs_sealed');
    await admin.query(`UPDATE meta_branches SET credentials_sealed = 'x', key_version = 1, token_last4 = 'abcd', legacy_aad = true WHERE id = $1`, [sur]);
  });

  it('la WABA escrita a mano solo va en conexiones QR o Zernio (la oficial vive en whatsapp_accounts); WABA y dataset de mensajería solo dígitos', async () => {
    const qr = await channel(ORG_A, 'evolution', 'SICP');
    const zernio = await channel(ORG_A, 'zernio', 'Facebook');
    const oficial = await channel(ORG_A, 'meta_cloud', 'Oficial');
    await admin.query(`UPDATE channel_accounts SET meta_waba_id = '102938475610', meta_messaging_dataset_id = '998877665544' WHERE id = $1`, [qr]);
    await admin.query(`UPDATE channel_accounts SET meta_waba_id = '102938475611' WHERE id = $1`, [zernio]);
    expect(await fails(admin.query(`UPDATE channel_accounts SET meta_waba_id = '102938475612' WHERE id = $1`, [oficial]))).toBe('channel_accounts_meta_waba_provider');
    await admin.query(`UPDATE channel_accounts SET meta_messaging_dataset_id = '998877665545' WHERE id = $1`, [oficial]); // el dataset sí: es por conexión
    expect(await fails(admin.query(`UPDATE channel_accounts SET meta_waba_id = 'waba-1' WHERE id = $1`, [qr]))).toBe('channel_accounts_meta_waba_shape');
    expect(await fails(admin.query(`UPDATE channel_accounts SET meta_messaging_dataset_id = '12' WHERE id = $1`, [qr]))).toBe('channel_accounts_meta_messaging_shape');
  });

  it('un departamento, una conexión o un evento no pueden apuntar a la sucursal de OTRA empresa', async () => {
    const surB = (await branch(ORG_B, 'Sur')).rows[0].id as string;
    const surA = (await branch(ORG_A, 'Sur')).rows[0].id as string;
    const qA = (await admin.query(`INSERT INTO queues(organization_id, id, name) VALUES ($1, gen_random_uuid(), 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
    const chA = await channel(ORG_A, 'evolution', 'ESBOR');
    expect(await fails(admin.query(`UPDATE queues SET meta_branch_id = $2 WHERE id = $1`, [qA, surB]))).toBe('queues_meta_branch_fk');
    expect(await fails(admin.query(`UPDATE channel_accounts SET meta_branch_id = $2 WHERE id = $1`, [chA, surB]))).toBe('channel_accounts_meta_branch_fk');
    await admin.query(`UPDATE queues SET meta_branch_id = $2 WHERE id = $1`, [qA, surA]);
    await admin.query(`UPDATE channel_accounts SET meta_branch_id = $2 WHERE id = $1`, [chA, surA]);
    const cA = await contact(ORG_A, 'Ana', null);
    const chB = await channel(ORG_B, 'evolution', 'Otra');
    expect(await fails(admin.query(`UPDATE contacts SET ctwa_channel_account_id = $2 WHERE id = $1`, [cA, chB]))).toBe('contacts_ctwa_channel_fk');
    const ev = (r: { branch?: string; ch?: string; q?: string }) =>
      admin.query(`INSERT INTO meta_events(organization_id, id, event_id, type, contact_id, send_after, payload, branch_id, channel_account_id, queue_id) VALUES ($1, gen_random_uuid(), gen_random_uuid()::text, 'InitiateCheckout', $2, now(), '{}', $3, $4, $5)`, [ORG_A, cA, r.branch ?? null, r.ch ?? null, r.q ?? null]);
    await ev({ branch: surA, ch: chA, q: qA }); // «Pago iniciado» ya es un tipo válido
    expect(await fails(ev({ branch: surB }))).toBe('meta_events_branch_fk');
    expect(await fails(ev({ ch: chB }))).toBe('meta_events_channel_fk');
  });

  it('la etiqueta fija «Pago iniciado» (checkout) y el evento InitiateCheckout son valores admitidos; otros no', async () => {
    await admin.query(`INSERT INTO tags(organization_id, id, name, color, is_system, system_key) VALUES ($1, gen_random_uuid(), 'Pago iniciado', '#7c3aed', true, 'checkout')`, [ORG_A]);
    expect(await fails(admin.query(`INSERT INTO tags(organization_id, id, name, color, is_system, system_key) VALUES ($1, gen_random_uuid(), 'Otra', '#7c3aed', true, 'refund')`, [ORG_A]))).toBe('tags_system_key_valid');
    const cA = await contact(ORG_A, 'Ana', null);
    expect(await fails(admin.query(`INSERT INTO meta_events(organization_id, id, event_id, type, contact_id, send_after, payload) VALUES ($1, gen_random_uuid(), 'x', 'AddToCart', $2, now(), '{}')`, [ORG_A, cA]))).toBe('meta_events_type_valid');
  });
});

describe('sucursales de Meta · aislamiento A↔B con la aplicación (RLS forzada)', () => {
  it('cada empresa solo ve y cambia SUS sucursales; no puede crear una a nombre de otra ni borrar ninguna', async () => {
    const surA = (await branch(ORG_A, 'Sur')).rows[0].id as string;
    const surB = (await branch(ORG_B, 'Sur B')).rows[0].id as string;
    const rw = new Client({ connectionString: info.rwUrl });
    await rw.connect();
    try {
      await rw.query('BEGIN');
      await rw.query(`SELECT set_config('app.org_id', $1, true)`, [ORG_A]);
      const seen = (await rw.query(`SELECT id FROM meta_branches`)).rows.map((r) => r.id as string);
      expect(seen).toEqual([surA]);
      expect((await rw.query(`UPDATE meta_branches SET name = 'Tocado' WHERE id = $1`, [surB])).rowCount).toBe(0);
      await rw.query('SAVEPOINT s1');
      expect(await fails(rw.query(`INSERT INTO meta_branches(organization_id, id, name) VALUES ($1, gen_random_uuid(), 'Intruso')`, [ORG_B]))).toBe('42501');
      await rw.query('ROLLBACK TO SAVEPOINT s1');
      expect(await fails(rw.query(`DELETE FROM meta_branches WHERE id = $1`, [surA]))).toBe('42501'); // sin DELETE: se desactiva
      await rw.query('ROLLBACK');
    } finally {
      await rw.end();
    }
    expect(await one(`SELECT name FROM meta_branches WHERE id = $1`, [surB])).toBe('Sur B');
  });
});

describe('migración 0190 · datos de hoy', () => {
  const block = readFileSync(path.join(__dirname, '../../src/db/migrations/0190_sucursales_meta.sql'), 'utf8').split('--> statement-breakpoint').find((x) => x.includes('DO $$'))!;

  it('cada empresa con conexión a Meta recibe su sucursal «Por omisión» con el MISMO pixel y token; sin conexión, ninguna; repetible', async () => {
    await admin.query(
      `INSERT INTO meta_settings(organization_id, id, dataset_id, credentials_sealed, key_version, token_last4, test_event_code, waba_id, messaging_dataset_id, last_error) VALUES ($1, gen_random_uuid(), $2, $3, 3, 'wxyz', 'TEST123', '102938475610', '998877665544', 'Token vencido')`,
      [ORG_A, DATASET_A, SEALED_A],
    );
    const owner = new Client({ connectionString: info.ownerUrl }); // con RLS forzada: sin el bucle por empresa no crearía nada
    await owner.connect();
    try {
      await owner.query(block);
      await owner.query(block); // idempotente
    } finally {
      await owner.end();
    }
    const rows = (await admin.query(`SELECT * FROM meta_branches ORDER BY organization_id`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organization_id: ORG_A, name: 'Por omisión', is_default: true, status: 'active', dataset_id: DATASET_A, credentials_sealed: SEALED_A, key_version: 3, token_last4: 'wxyz', legacy_aad: true, test_event_code: 'TEST123', last_error: 'Token vencido' });
    // La configuración de hoy no se toca: el envío la sigue leyendo hasta la Fase 2
    expect(await one(`SELECT count(*)::int AS n FROM meta_settings WHERE organization_id = $1 AND waba_id = '102938475610' AND messaging_dataset_id = '998877665544'`, [ORG_A])).toBe(1);
  });

  it('rellena por qué conexión entró cada clic solo cuando se sabe: mensaje entrante a la misma hora, o un único chip; si no, queda vacío', async () => {
    const norte = await channel(ORG_A, 'evolution', 'SICP');
    const sur = await channel(ORG_A, 'evolution', 'ESBOR');
    const otra = await channel(ORG_B, 'evolution', 'Otra');
    const t1 = new Date('2026-12-10T15:00:00Z');
    const t2 = new Date('2026-12-11T15:00:00Z');
    // 1. Escribió por los dos chips; el clic coincide con el mensaje del SUR
    const ana = await contact(ORG_A, 'Ana', 'clid-ana-2');
    await chat(ORG_A, ana, norte, t1);
    await chat(ORG_A, ana, sur, t2);
    const anaOld = await click(ORG_A, ana, 'clid-ana-1', t1);
    const anaLast = await click(ORG_A, ana, 'clid-ana-2', t2);
    // 2. Escribió por los dos chips y el clic no coincide con ningún mensaje: no se adivina
    const beto = await contact(ORG_A, 'Beto', 'clid-beto');
    await chat(ORG_A, beto, norte, t1);
    await chat(ORG_A, beto, sur, t2);
    const betoClick = await click(ORG_A, beto, 'clid-beto', new Date('2026-12-12T09:00:00Z'));
    // 3. Solo escribió por un chip: es ese
    const caro = await contact(ORG_A, 'Caro', 'clid-caro');
    await chat(ORG_A, caro, norte, t1);
    const caroClick = await click(ORG_A, caro, 'clid-caro', new Date('2026-12-09T09:00:00Z'));
    // 4. Otra empresa, su propio chip
    const dora = await contact(ORG_B, 'Dora', 'clid-dora');
    await chat(ORG_B, dora, otra, t1);
    const doraClick = await click(ORG_B, dora, 'clid-dora', t1);

    const owner = new Client({ connectionString: info.ownerUrl });
    await owner.connect();
    try {
      await owner.query(block);
      await owner.query(block);
    } finally {
      await owner.end();
    }
    const touch = (id: string) => one<string | null>(`SELECT channel_account_id AS v FROM contact_touch_events WHERE id = $1`, [id]);
    const ctwa = (id: string) => one<string | null>(`SELECT ctwa_channel_account_id AS v FROM contacts WHERE id = $1`, [id]);
    expect(await touch(anaOld)).toBe(norte);
    expect(await touch(anaLast)).toBe(sur);
    expect(await ctwa(ana)).toBe(sur); // la del ÚLTIMO clic, el que manda los eventos
    expect(await touch(betoClick)).toBeNull();
    expect(await ctwa(beto)).toBeNull();
    expect(await touch(caroClick)).toBe(norte);
    expect(await ctwa(caro)).toBe(norte);
    expect(await touch(doraClick)).toBe(otra);
    expect(await ctwa(dora)).toBe(otra);
  });
});
