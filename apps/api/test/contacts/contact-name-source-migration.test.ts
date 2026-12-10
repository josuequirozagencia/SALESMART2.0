// Tres mejoras · Parte 1 — el relleno prudente de `contacts.name_source` de la migración 0180 (varias empresas, RLS forzada, repetible)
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
  await admin.query('TRUNCATE audit_logs, contact_phones, contacts, organizations CASCADE');
  for (const [id, name] of [[ORG_A, 'A'], [ORG_B, 'B']] as const) await admin.query(`INSERT INTO organizations(id, kind, name, timezone) VALUES ($1, 'client', $2, 'UTC')`, [id, name]);
});

const mk = async (org: string, name: string, source: string, createdBy: string | null = null): Promise<string> =>
  (await admin.query(`INSERT INTO contacts(id, organization_id, name, source, created_by) VALUES (gen_random_uuid(), $1, $2, $3, $4) RETURNING id`, [org, name, source, createdBy])).rows[0].id as string;
const sourceOf = async (id: string): Promise<string> => (await admin.query(`SELECT name_source FROM contacts WHERE id = $1`, [id])).rows[0].name_source as string;
const audit = (org: string, contact: string, source: string) =>
  admin.query(`INSERT INTO audit_logs(id, organization_id, entity_type, entity_id, field, old_value, new_value, source) VALUES (gen_random_uuid(), $1, 'contact', $2, 'name', '"x"', '"y"', $3)`, [org, contact, source]);

describe('migración 0180 · relleno de name_source', () => {
  it('marca solo lo que seguro no escribió una persona, en todas las empresas, y se puede repetir', async () => {
    const block = readFileSync(path.join(__dirname, '../../src/db/migrations/0180_ia_nombre_contacto.sql'), 'utf8').split('--> statement-breakpoint').find((x) => x.includes('DO $$'))!;
    const user = (await admin.query(`INSERT INTO users(id, email, password_hash, status) VALUES (gen_random_uuid(), 'x@x.test', '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', 'active') RETURNING id`)).rows[0].id as string;
    const c = {
      waAuto: await mk(ORG_A, 'Juan 🔥', 'whatsapp'), // creado por el canal, nadie lo tocó → profile
      waByPerson: await mk(ORG_A, 'Ana', 'whatsapp', user), // lo creó una persona → manual
      waEdited: await mk(ORG_A, 'Luis Mora', 'whatsapp'), // creado por el canal pero una persona cambió el nombre → manual
      waAiEdited: await mk(ORG_A, 'Rosa', 'messenger'), // el cambio de nombre fue de otro origen (no una persona) → profile
      manual: await mk(ORG_A, 'Pedro', 'manual', user), // alta manual → manual
      imp: await mk(ORG_A, 'Marta', 'import'), // importado → import
      form: await mk(ORG_A, 'Eva', 'form'), // formulario → form
      ghl: await mk(ORG_B, 'Carlos', 'ghl'), // otra empresa → profile
      ig: await mk(ORG_B, 'Sofía', 'instagram'), // otra empresa → profile
      manualB: await mk(ORG_B, 'Dora', 'manual', user), // otra empresa, manual
    };
    await audit(ORG_A, c.waEdited, 'manual');
    await audit(ORG_A, c.waAiEdited, 'meta');
    const expected = { waAuto: 'profile', waByPerson: 'manual', waEdited: 'manual', waAiEdited: 'profile', manual: 'manual', imp: 'import', form: 'form', ghl: 'profile', ig: 'profile', manualB: 'manual' };
    const owner = new Client({ connectionString: info.ownerUrl }); // con RLS forzada: sin el bucle por empresa no tocaría nada
    await owner.connect();
    try {
      await owner.query(block);
      for (const [k, v] of Object.entries(expected)) expect(await sourceOf(c[k as keyof typeof c]), k).toBe(v);
      await owner.query(block); // idempotente
      for (const [k, v] of Object.entries(expected)) expect(await sourceOf(c[k as keyof typeof c]), k).toBe(v);
    } finally {
      await owner.end();
    }
  });
});
