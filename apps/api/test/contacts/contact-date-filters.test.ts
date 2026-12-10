// Contactos — filtros por fecha «Creado» y «Actualizado» (Parte 2 de «Tres mejoras»). No agrega rutas: amplía GET /v1/contacts, las listas dinámicas
// (GET|POST /v1/contact-lists) y POST /v1/contacts/export con created_* y updated_*. PostgreSQL real, RLS incluida.
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AttributionModule } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ContactsModule } from '../../src/modules/contacts';
import { OrganizationsModule } from '../../src/modules/organizations';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, AttributionModule.register(), HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  alice: 'a0000000-0000-4000-8000-00000000000a', // client_admin de A (Guayaquil, UTC−5)
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // client_admin de B (Nueva York)
};

interface View { id: string; name: string; created_at: string; updated_at: string }
interface Page { items: View[]; next_cursor: string | null; total: number | null }

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
const saved = { ...process.env };
let T: Record<'alice' | 'carol' | 'bob', string>;

const json = async <T2,>(r: Response): Promise<T2> => (await r.json()) as T2;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const list = async (t: string, qs = ''): Promise<Page> => {
  const r = await call('GET', `/contacts${qs}`, t);
  expect(r.status, qs).toBe(200);
  return json<Page>(r);
};
const names = (p: Page): string[] => p.items.map((i) => i.name).sort();
const code = async (r: Response): Promise<{ code: string; message: string; details?: unknown }> => (await json<{ error: { code: string; message: string; details?: unknown } }>(r)).error;

/** Inserta un contacto con fechas exactas (UTC). */
async function put(org: string, name: string, createdAt: string, updatedAt: string = createdAt, owner: string | null = null): Promise<string> {
  const r = await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id, created_at, updated_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING id`, [org, name, owner, createdAt, updatedAt]);
  return r.rows[0].id as string;
}

async function seed() {
  await admin.query('TRUNCATE contact_list_members, contact_lists, contact_tags, contact_companies, companies, contact_phones, contacts, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,'client','Barbería Norte','America/Guayaquil'), ($2,'client','Estudio Luna','America/New_York')`, [ORG_A, ORG_B]);
  const users: Array<[string, string, string]> = [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna']];
  for (const [id, email, name] of users) await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  const members: Array<[string, string, string]> = [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']];
  for (const [u, o, r] of members) await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
}

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake' });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
});
afterAll(async () => {
  await app.close();
  await admin.end();
  process.env = saved;
});
beforeEach(async () => {
  await admin.query('TRUNCATE contact_list_members, contact_lists, contact_tags, contact_companies, companies, contact_phones, contacts, audit_logs CASCADE');
});

/** Cuatro contactos pegados a las fronteras del 8 de diciembre en Guayaquil (05:00 UTC = 00:00 local). */
async function borders() {
  await put(ORG_A, 'Ana', '2026-12-08T04:59:59.999Z'); // 7-dic 23:59:59.999 local
  await put(ORG_A, 'Beto', '2026-12-08T05:00:00.000Z'); // 8-dic 00:00 local
  await put(ORG_A, 'Cora', '2026-12-09T04:59:59.999Z'); // 8-dic 23:59:59.999 local
  await put(ORG_A, 'Dani', '2026-12-09T05:00:00.000Z'); // 9-dic 00:00 local
}

describe('rango por días de la empresa', () => {
  it('«desde» y «hasta» son días de la zona de la EMPRESA e inclusivos: un contacto de las 23:59 locales entra, el de las 00:00 del día siguiente no', async () => {
    await borders();
    const p = await list(T.alice, '?created_from=2026-12-08&created_to=2026-12-08&sort=name&order=asc');
    expect(names(p)).toEqual(['Beto', 'Cora']);
    expect(p.total).toBe(2);
  });

  it('un solo extremo deja el otro abierto', async () => {
    await borders();
    expect(names(await list(T.alice, '?created_from=2026-12-08'))).toEqual(['Beto', 'Cora', 'Dani']);
    expect(names(await list(T.alice, '?created_to=2026-12-08'))).toEqual(['Ana', 'Beto', 'Cora']);
  });

  it('cada empresa usa SU zona: los mismos instantes caen en otros días en Nueva York (UTC−5 en diciembre pero cambia con el verano)', async () => {
    // 8-dic 05:00 UTC es medianoche en Guayaquil Y en Nueva York (EST = UTC−5): misma frontera en diciembre
    await put(ORG_B, 'Nora', '2026-12-08T04:59:59.999Z');
    await put(ORG_B, 'Omar', '2026-12-08T05:00:00.000Z');
    expect(names(await list(T.bob, '?created_from=2026-12-08&created_to=2026-12-08'))).toEqual(['Omar']);
    // En verano (EDT = UTC−4) la medianoche local de Nueva York es a las 04:00 UTC
    await put(ORG_B, 'Pilar', '2026-07-15T03:59:59.999Z');
    await put(ORG_B, 'Quino', '2026-07-15T04:00:00.000Z');
    expect(names(await list(T.bob, '?created_from=2026-07-15&created_to=2026-07-15'))).toEqual(['Quino']);
    // …y para la empresa A, que no cambia de hora, la frontera sigue siendo 05:00 UTC
    await put(ORG_A, 'Rita', '2026-07-15T04:30:00.000Z');
    await put(ORG_A, 'Saul', '2026-07-15T05:00:00.000Z');
    expect(names(await list(T.alice, '?created_from=2026-07-15&created_to=2026-07-15'))).toEqual(['Saul']);
  });

  it('el filtro de «Actualizado» es independiente del de «Creado» y se combinan', async () => {
    await put(ORG_A, 'Vieja', '2026-01-10T12:00:00Z', '2026-12-08T15:00:00Z');
    await put(ORG_A, 'Nueva', '2026-12-08T15:00:00Z', '2026-12-08T15:00:00Z');
    await put(ORG_A, 'Quieta', '2026-01-10T12:00:00Z', '2026-01-10T12:00:00Z');
    expect(names(await list(T.alice, '?updated_from=2026-12-08&updated_to=2026-12-08'))).toEqual(['Nueva', 'Vieja']);
    expect(names(await list(T.alice, '?created_from=2026-12-01'))).toEqual(['Nueva']);
    expect(names(await list(T.alice, '?created_to=2026-02-01&updated_from=2026-12-01'))).toEqual(['Vieja']);
  });
});

describe('atajos', () => {
  it('hoy / últimos 7 días / últimos 30 días / este mes / mes pasado y ayer, contra el reloj real', async () => {
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const DAY = 86_400_000;
    await put(ORG_A, 'Ahora', iso(now - 1000));
    await put(ORG_A, 'Hace 3 días', iso(now - 3 * DAY));
    await put(ORG_A, 'Hace 20 días', iso(now - 20 * DAY));
    await put(ORG_A, 'Hace 90 días', iso(now - 90 * DAY));
    expect(names(await list(T.alice, '?created_preset=today'))).toContain('Ahora');
    expect(names(await list(T.alice, '?created_preset=today'))).not.toContain('Hace 3 días');
    const w = names(await list(T.alice, '?created_preset=last_7d'));
    expect(w).toContain('Ahora');
    expect(w).toContain('Hace 3 días');
    expect(w).not.toContain('Hace 20 días');
    const m = names(await list(T.alice, '?created_preset=last_30d'));
    expect(m).toContain('Hace 20 días');
    expect(m).not.toContain('Hace 90 días');
    expect(names(await list(T.alice, '?created_preset=yesterday'))).not.toContain('Ahora');
    // este mes y el mes pasado nunca se solapan y juntos no incluyen lo de hace 90 días (salvo que el mes pasado sea de hace > 60 días: imposible)
    const thisMonth = names(await list(T.alice, '?created_preset=this_month'));
    const lastMonth = names(await list(T.alice, '?created_preset=last_month'));
    expect(thisMonth).toContain('Ahora');
    expect(lastMonth).not.toContain('Ahora');
    expect(thisMonth.filter((n) => lastMonth.includes(n))).toEqual([]);
  });
});

describe('combinación, alcance y páginas', () => {
  it('se combina con los demás filtros (búsqueda, responsable, consentimiento)', async () => {
    await put(ORG_A, 'Ana Perez', '2026-12-08T15:00:00Z', undefined, IDS.carol);
    await put(ORG_A, 'Ana Lopez', '2026-12-08T15:00:00Z', undefined, IDS.alice);
    await put(ORG_A, 'Luis Perez', '2026-12-08T15:00:00Z', undefined, IDS.carol);
    await put(ORG_A, 'Ana Vieja', '2026-01-08T15:00:00Z', undefined, IDS.carol);
    await admin.query(`UPDATE contacts SET consent = 'granted' WHERE name = 'Ana Lopez'`);
    const day = 'created_from=2026-12-08&created_to=2026-12-08';
    expect(names(await list(T.alice, `?${day}&q=ana`))).toEqual(['Ana Lopez', 'Ana Perez']);
    expect(names(await list(T.alice, `?${day}&q=ana&owner=${IDS.carol}`))).toEqual(['Ana Perez']);
    expect(names(await list(T.alice, `?${day}&consent=granted`))).toEqual(['Ana Lopez']);
  });

  it('un asesor solo ve lo SUYO dentro del rango y el total cuenta solo lo suyo; el administrador ve todo', async () => {
    await put(ORG_A, 'De Carol', '2026-12-08T15:00:00Z', undefined, IDS.carol);
    await put(ORG_A, 'De Alice', '2026-12-08T15:00:00Z', undefined, IDS.alice);
    await put(ORG_A, 'Sin dueño', '2026-12-08T15:00:00Z');
    const q = '?created_from=2026-12-08&created_to=2026-12-08';
    const mine = await list(T.carol, q);
    expect(names(mine)).toEqual(['De Carol']);
    expect(mine.total).toBe(1);
    expect(names(await list(T.alice, q))).toEqual(['De Alice', 'De Carol', 'Sin dueño']);
  });

  it('A↔B: lo de otra empresa nunca entra, aunque cumpla el rango', async () => {
    await put(ORG_A, 'De A', '2026-12-08T15:00:00Z');
    await put(ORG_B, 'De B', '2026-12-08T15:00:00Z');
    expect(names(await list(T.alice, '?created_from=2026-12-08&created_to=2026-12-08'))).toEqual(['De A']);
    expect(names(await list(T.bob, '?created_from=2026-12-08&created_to=2026-12-08'))).toEqual(['De B']);
  });

  it('pagina por cursor dentro del rango sin repetir ni saltar, por «Creado» y por «Actualizado»', async () => {
    for (let i = 0; i < 7; i++) await put(ORG_A, `P${i}`, `2026-12-08T1${i}:00:00Z`, `2026-12-08T1${i}:30:00Z`);
    await put(ORG_A, 'Fuera', '2026-12-20T10:00:00Z');
    for (const sort of ['created_at', 'updated_at']) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let first: Page | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const p: Page = await list(T.alice, `?created_from=2026-12-08&created_to=2026-12-08&limit=3&sort=${sort}&order=asc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        first ??= p;
        seen.push(...p.items.map((i) => i.name));
        cursor = p.next_cursor;
        if (!cursor) break;
      }
      expect(first?.total).toBe(7);
      expect(seen).toEqual(['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
    }
  });
});

describe('validación', () => {
  it('desde posterior a hasta, fecha inexistente, atajo desconocido, atajo + rango: 400 con mensaje claro y sin tocar nada', async () => {
    const cases: Array<[string, RegExp]> = [
      ['created_from=2026-12-09&created_to=2026-12-01', /anterior/],
      ['updated_from=2026-02-30', /no es válida/],
      ['created_to=ayer', /AAAA-MM-DD/],
      ['created_preset=next_week', /./],
      ['created_preset=today&created_from=2026-12-01', /atajo o un rango/],
      ['updated_from=1999-01-01', /no es válida/],
    ];
    for (const [qs, re] of cases) {
      const r = await call('GET', `/contacts?${qs}`, T.alice);
      expect(r.status, qs).toBe(400);
      const e = await code(r);
      expect(e.code, qs).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(e), qs).toMatch(re);
    }
  });
});

describe('listas dinámicas', () => {
  it('una lista guardada con un rango o con un atajo lo aplica al abrirla (el atajo se evalúa al abrir) y un filtro de la petición lo reemplaza', async () => {
    const now = Date.now();
    await put(ORG_A, 'Reciente', new Date(now - 1000).toISOString());
    await put(ORG_A, 'De noviembre', '2026-11-10T15:00:00Z');
    await put(ORG_A, 'De octubre', '2026-10-10T15:00:00Z');
    const mk = async (filters: Record<string, unknown>) => {
      const r = await call('POST', '/contact-lists', T.alice, { name: `L${Math.random()}`, kind: 'dynamic', filters });
      expect(r.status, JSON.stringify(filters)).toBe(201);
      return (await json<{ id: string }>(r)).id;
    };
    const rango = await mk({ created_from: '2026-11-01', created_to: '2026-11-30' });
    const relativa = await mk({ created_preset: 'today' });
    expect(names(await list(T.alice, `?list=${rango}`))).toEqual(['De noviembre']);
    expect(names(await list(T.alice, `?list=${relativa}`))).toEqual(['Reciente']);
    // la petición manda: reemplaza el rango guardado por completo
    expect(names(await list(T.alice, `?list=${rango}&created_from=2026-10-01&created_to=2026-10-31`))).toEqual(['De octubre']);
    expect(names(await list(T.alice, `?list=${rango}&created_preset=today`))).toEqual(['Reciente']);
    // y se combina con otros filtros de la petición
    expect(names(await list(T.alice, `?list=${rango}&q=zzz`))).toEqual([]);
  });

  it('guardar una lista con un rango inválido es 400', async () => {
    for (const filters of [{ created_from: '2026-12-09', created_to: '2026-12-01' }, { updated_preset: 'today', updated_to: '2026-12-01' }, { created_from: '2026-02-31' }]) {
      const r = await call('POST', '/contact-lists', T.alice, { name: 'Mala', kind: 'dynamic', filters });
      expect(r.status, JSON.stringify(filters)).toBe(400);
    }
  });

  it('una lista de A no se ve ni se abre desde B', async () => {
    const r = await call('POST', '/contact-lists', T.alice, { name: 'Solo A', kind: 'dynamic', filters: { created_from: '2026-12-01' }, shared: true });
    const id = (await json<{ id: string }>(r)).id;
    expect((await call('GET', `/contacts?list=${id}`, T.bob)).status).toBe(404);
  });
});

describe('exportación', () => {
  it('«vista» exporta solo lo que cae en el rango, con el mismo alcance, y deja los filtros en la auditoría', async () => {
    await put(ORG_A, 'Dentro', '2026-12-08T15:00:00Z', undefined, IDS.alice);
    await put(ORG_A, 'Fuera', '2026-11-08T15:00:00Z', undefined, IDS.alice);
    await put(ORG_B, 'De B', '2026-12-08T15:00:00Z');
    const r = await call('POST', '/contacts/export', T.alice, { scope: 'view', created_from: '2026-12-08', created_to: '2026-12-08' });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-export-count')).toBe('1');
    const csv = await r.text();
    expect(csv).toContain('Dentro');
    expect(csv).not.toContain('Fuera');
    expect(csv).not.toContain('De B');
    const a = await admin.query(`SELECT new_value FROM audit_logs WHERE entity_type = 'contact_export' ORDER BY at DESC LIMIT 1`);
    expect(a.rows[0].new_value.filters).toMatchObject({ created_from: '2026-12-08', created_to: '2026-12-08', updated_from: null });
    // un rango inválido tampoco exporta
    expect((await call('POST', '/contacts/export', T.alice, { scope: 'view', created_from: '2026-12-09', created_to: '2026-12-01' })).status).toBe(400);
  });
});

describe('«Actualizado» cambia solo cuando cambia la ficha', () => {
  const stamp = async (id: string) => new Date((await admin.query(`SELECT updated_at FROM contacts WHERE id = $1`, [id])).rows[0].updated_at as string).getTime();

  it('poner o quitar la etiqueta Lead, etiquetas personalizadas y vincular o desvincular una empresa lo mueven; una nota no', async () => {
    const id = await put(ORG_A, 'Lupe', '2026-01-01T12:00:00Z', '2026-01-01T12:00:00Z', IDS.alice);
    const t0 = await stamp(id);
    expect((await call('PUT', `/contacts/${id}/lead`, T.alice)).status).toBe(200);
    const t1 = await stamp(id);
    expect(t1).toBeGreaterThan(t0);
    // repetir lo mismo no cambia nada → no mueve la fecha
    expect((await call('PUT', `/contacts/${id}/lead`, T.alice)).status).toBe(200);
    expect(await stamp(id)).toBe(t1);
    // empresa
    const company = await json<{ id: string }>(await call('POST', '/companies', T.alice, { name: 'ACME' }));
    expect((await call('POST', `/companies/${company.id}/contacts`, T.alice, { contact_ids: [id] })).status).toBe(200);
    const t2 = await stamp(id);
    expect(t2).toBeGreaterThan(t1);
    expect((await call('POST', `/companies/${company.id}/contacts/remove`, T.alice, { contact_ids: [id] })).status).toBe(200);
    expect(await stamp(id)).toBeGreaterThan(t2);
    // una nota interna NO es un cambio de la ficha
    const t3 = await stamp(id);
    expect((await call('POST', `/contacts/${id}/notes`, T.alice, { body: 'Llamar el lunes' })).status).toBe(201);
    expect(await stamp(id)).toBe(t3);
  });
});

describe('plan de consulta con volumen', () => {
  it('con 200 000 contactos el rango por «Creado» y por «Actualizado» usa su índice por empresa y fecha', async () => {
    await admin.query(
      `INSERT INTO contacts(id, organization_id, name, created_at, updated_at)
       SELECT gen_random_uuid(), $1, 'Bulk ' || g, now() - (g || ' seconds')::interval, now() - ((g / 2) || ' seconds')::interval FROM generate_series(1, 200000) g`,
      [ORG_A],
    );
    await admin.query('ANALYZE contacts');
    for (const [col, idx] of [['created_at', 'contacts_org_created_idx'], ['updated_at', 'contacts_org_updated_idx']] as const) {
      const plan = (
        await admin.query(
          `EXPLAIN (ANALYZE, FORMAT TEXT) SELECT * FROM contacts WHERE organization_id = $1 AND deleted_at IS NULL AND ${col} >= now() - interval '2 days' AND ${col} < now() ORDER BY ${col} DESC, id DESC LIMIT 26`,
          [ORG_A],
        )
      ).rows
        .map((r) => r['QUERY PLAN'] as string)
        .join('\n');
      expect(plan, col).toContain(idx);
      const ms = Number(/Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? '1e9');
      expect(ms, `${col}: ${ms} ms`).toBeLessThan(500);
    }
  }, 120_000);
});
