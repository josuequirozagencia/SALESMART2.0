// Escalamiento (enmienda a ADR-55) — AdCreativesService (dirección pendiente) y AdThumbnailsJob (la descarga aparte, sin autenticación, solo dominios de Meta).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logger';
import { AdReferralsService, type AdInfo } from '../../src/modules/ad-referrals';
import { AD_THUMBNAIL_GIVE_UP_MS, AdCreativesService, AdThumbnailsJob } from '../../src/modules/ads';
import type { AttachmentsService } from '../../src/modules/attachments';
import type { AttributionEndpointsService } from '../../src/modules/organizations';
import { ORG_A, ORG_B } from '../support/constants';
import { asOrg, makeRig, requireDb, type TestRig } from '../support/harness';

const info = requireDb();
const LOG = createLogger({ level: 'silent' });
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

/** Lo mínimo que `AdCreativesService`/`AdThumbnailsJob` piden de `AttachmentsService`: subir y borrar. */
class FakeFiles {
  readonly objects = new Map<string, { bytes: Buffer; mime: string }>();
  down = false;
  async putAsset(organizationId: string, _folder: 'ads', bytes: Buffer, mime: string): Promise<string | null> {
    if (this.down) return null;
    const key = `org/${organizationId}/ads/${randomUUID()}`;
    this.objects.set(key, { bytes: Buffer.from(bytes), mime });
    return key;
  }
  async remove(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

function bodyOf(bytes: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

let admin: Client;
let rig: TestRig;
let files: FakeFiles;
let creatives: AdCreativesService;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  rig = makeRig();
});
afterAll(async () => {
  await rig.close();
  await admin.end();
});
beforeEach(async () => {
  await admin.query('TRUNCATE ad_creatives, organization_members, organizations, users CASCADE');
  await admin.query(`INSERT INTO organizations(id, kind, name, timezone) VALUES ($1,'client','Empresa A','America/Guayaquil'), ($2,'client','Empresa B','America/Guayaquil')`, [ORG_A, ORG_B]);
  files = new FakeFiles();
  creatives = new AdCreativesService(new AdReferralsService(rig.db), files as unknown as AttachmentsService);
});

const AD = (sourceId: string): AdInfo => ({ sourceId, headline: 'Promo corte', body: null, sourceUrl: null, platform: 'facebook' });

function jobWith(orgIds: readonly string[]): AdThumbnailsJob {
  const endpoints = { activeClientOrgIds: async () => [...orgIds] } as unknown as AttributionEndpointsService;
  return new AdThumbnailsJob(rig.db, files as unknown as AttachmentsService, endpoints, LOG);
}

describe('AdCreativesService.remember — dirección pendiente (Zernio, Meta oficial)', () => {
  it('con una dirección y sin miniatura, la deja pendiente; sin bytes, nunca sube nada', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-1'), { url: 'https://scontent.fbcdn.net/ad1.jpg' }, ORG_A));
    const [row] = (await admin.query(`SELECT thumbnail_key, thumbnail_pending_url, thumbnail_attempts FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row).toMatchObject({ thumbnail_key: null, thumbnail_pending_url: 'https://scontent.fbcdn.net/ad1.jpg', thumbnail_attempts: 0 });
    expect(files.objects.size).toBe(0);
  });

  it('una dirección de un dominio que no es de confianza no se guarda ni siquiera como pendiente', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-2'), { url: 'https://evil.com/ad2.jpg' }, ORG_A));
    const [row] = (await admin.query(`SELECT thumbnail_pending_url FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row.thumbnail_pending_url).toBeNull();
  });

  it('ya con miniatura (bytes), una dirección posterior no la pisa ni queda pendiente', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-3'), { bytes: JPEG_BYTES, mime: 'image/jpeg' }, ORG_A));
    await asOrg(ORG_A, () => creatives.remember(AD('ad-3'), { url: 'https://scontent.fbcdn.net/ad3-nueva.jpg' }, ORG_A));
    const [row] = (await admin.query(`SELECT thumbnail_key, thumbnail_pending_url FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row.thumbnail_key).not.toBeNull();
    expect(row.thumbnail_pending_url).toBeNull();
  });

  it('una dirección nueva mientras sigue pendiente renueva la dirección y reinicia los intentos', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-4'), { url: 'https://scontent.fbcdn.net/ad4-vieja.jpg' }, ORG_A));
    await admin.query(`UPDATE ad_creatives SET thumbnail_attempts = 3, next_thumbnail_attempt_at = now() + interval '1 hour' WHERE source_id = 'ad-4'`);
    await asOrg(ORG_A, () => creatives.remember(AD('ad-4'), { url: 'https://scontent.fbcdn.net/ad4-nueva.jpg' }, ORG_A));
    const [row] = (await admin.query(`SELECT thumbnail_pending_url, thumbnail_attempts, next_thumbnail_attempt_at FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row).toMatchObject({ thumbnail_pending_url: 'https://scontent.fbcdn.net/ad4-nueva.jpg', thumbnail_attempts: 0, next_thumbnail_attempt_at: null });
  });
});

describe('AdThumbnailsJob', () => {
  it('descarga lo pendiente, lo guarda UNA vez y limpia la dirección', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-10'), { url: 'https://scontent.fbcdn.net/ad10.jpg' }, ORG_A));
    const job = jobWith([ORG_A]);
    const fetchImpl = (async () => new Response(bodyOf(JPEG_BYTES), { status: 200, headers: { 'content-type': 'image/jpeg' } })) as unknown as typeof fetch;
    // La descarga real usa `fetch` global: se sustituye solo durante esta prueba.
    const original = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      const done = await job.run(new Date());
      expect(done).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
    const [row] = (await admin.query(`SELECT thumbnail_key, thumbnail_mime, thumbnail_pending_url, thumbnail_attempts FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row).toMatchObject({ thumbnail_mime: 'image/jpeg', thumbnail_pending_url: null, thumbnail_attempts: 0 });
    expect(row.thumbnail_key).not.toBeNull();
    expect(files.objects.get(row.thumbnail_key)?.bytes).toEqual(JPEG_BYTES);
  });

  it('un fallo transitorio (red, almacenamiento) programa un reintento con espera creciente, sin agotarse de una vez', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-11'), { url: 'https://scontent.fbcdn.net/ad11.jpg' }, ORG_A));
    const job = jobWith([ORG_A]);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('timeout');
    }) as unknown as typeof fetch;
    const t0 = new Date('2026-12-16T00:00:00.000Z');
    try {
      await job.run(t0);
    } finally {
      globalThis.fetch = original;
    }
    const [row] = (await admin.query(`SELECT thumbnail_pending_url, thumbnail_attempts, next_thumbnail_attempt_at FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row.thumbnail_pending_url).not.toBeNull(); // se sigue intentando
    expect(row.thumbnail_attempts).toBe(1);
    expect(new Date(row.next_thumbnail_attempt_at).getTime()).toBe(t0.getTime() + 2 * 60_000);
  });

  it('una dirección ya vencida (404) se deja de intentar de una vez: nunca se inventa una miniatura', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-12'), { url: 'https://scontent.fbcdn.net/ad12.jpg' }, ORG_A));
    const job = jobWith([ORG_A]);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    const now = new Date();
    try {
      await job.run(now);
    } finally {
      globalThis.fetch = original;
    }
    const [row] = (await admin.query(`SELECT thumbnail_key, thumbnail_pending_url, next_thumbnail_attempt_at FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row).toMatchObject({ thumbnail_key: null, thumbnail_pending_url: null });
    // la consulta a Meta de la imagen del anuncio espera un día antes de volver a pedirla
    expect(new Date(row.next_thumbnail_attempt_at).getTime()).toBe(now.getTime() + AD_THUMBNAIL_GIVE_UP_MS);
  });

  it('tras agotar los intentos, se deja de insistir', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-13'), { url: 'https://scontent.fbcdn.net/ad13.jpg' }, ORG_A));
    await admin.query(`UPDATE ad_creatives SET thumbnail_attempts = 4 WHERE source_id = 'ad-13'`);
    const job = jobWith([ORG_A]);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('timeout');
    }) as unknown as typeof fetch;
    try {
      await job.run(new Date());
    } finally {
      globalThis.fetch = original;
    }
    const [row] = (await admin.query(`SELECT thumbnail_pending_url, thumbnail_attempts FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows;
    expect(row).toMatchObject({ thumbnail_pending_url: null, thumbnail_attempts: 5 });
  });

  it('A↔B: cada pasada solo descarga lo pendiente de la empresa que le toca', async () => {
    await asOrg(ORG_A, () => creatives.remember(AD('ad-a'), { url: 'https://scontent.fbcdn.net/a.jpg' }, ORG_A));
    await asOrg(ORG_B, () => creatives.remember(AD('ad-b'), { url: 'https://scontent.fbcdn.net/b.jpg' }, ORG_B));
    const job = jobWith([ORG_A]); // solo A está en la lista de empresas activas de esta pasada
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(bodyOf(JPEG_BYTES), { status: 200, headers: { 'content-type': 'image/jpeg' } })) as unknown as typeof fetch;
    try {
      const done = await job.run(new Date());
      expect(done).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
    expect((await admin.query(`SELECT thumbnail_key FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).rows[0].thumbnail_key).not.toBeNull();
    expect((await admin.query(`SELECT thumbnail_key FROM ad_creatives WHERE organization_id = $1`, [ORG_B])).rows[0].thumbnail_key).toBeNull();
  });
});
