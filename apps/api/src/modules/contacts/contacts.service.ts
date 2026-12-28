import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { isAgentSeat } from '../agent-seats';
import { auditLogs, contactPhones, contacts, Database, opportunities, touchContacts, type TenantTx } from '../../db';
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { ContactOwnerChangedBus } from './contact-owner-changed.bus';
import { DomainEventBus } from '../events';
import { writeAudit, type AuditSource } from '../audit';
import { CustomValuesService, type CustomValues } from '../custom-fields';
import { OrgDirectoryService, OrgMembersService, type OrgPerson } from '../organizations';
import { ContactTaggingService, SystemTagsService, type TagView } from '../tags';
import { resolveDateFilter } from './contact-dates';
import { checkCfValue, mergeFilters, parseCf, type ContactFilters, type ResolvedCf } from './contact-filters';
import { MAX_EXPORT_ROWS, type ExportDto } from './contact-export';
import { ContactListsRepository } from './contact-lists.repository';
import { savedFilters } from './contact-lists.service';
import type { CreateContactDto, ListContactsQuery, UpdateContactDto } from './contacts.dto';
import { CompaniesService } from './companies.service';
import { channelOf, CONTACT_CHANNELS, type ContactChannel } from './contact-channel';
import { canAiReplaceName } from './contact-name';
import { ContactsRepository, type ContactRow, type IdentityKind, type PhoneRow, type Scope } from './contacts.repository';
import { followUpSummaries, type FollowUpSummary } from '../../db/follow-up-summary';
import { qualificationSummaries, type QualificationSummary } from '../../db/qualification-summary';

export interface ContactView {
  id: string;
  name: string;
  email: string | null;
  /** El primero es el principal. */
  phones: Array<{ e164: string; primary: boolean }>;
  owner: { id: string; name: string } | null;
  source: string;
  consent: 'unknown' | 'granted' | 'revoked';
  consent_updated_at: string | null;
  /** Campos personalizados (M3.2): `{ variable: valor }`, solo los no vacíos de campos no archivados. */
  custom_fields: CustomValues;
  /** Etiquetas del contacto (M3.3): las del sistema las pone el sistema. */
  tags: TagView[];
  /** Empresas a las que pertenece (M3.6, ADR-48). */
  companies: Array<{ id: string; name: string }>;
  /** Origen del lead por Click-to-WhatsApp (M3.3, ADR-45); null si el contacto no llegó por un anuncio. */
  attribution: ContactAttribution | null;
  /** Canal de entrada (M3.3 §11): facebook, instagram, whatsapp, manual u otro. Se fija al crear el contacto. */
  channel: ContactChannel;
  /** Seguimiento de la IA de sus conversaciones abiertas (ADR-87); null si no tiene. */
  follow_up: FollowUpSummary | null;
  /** Prospecto calificado (ADR-102); null si no lo está. */
  qualification: QualificationSummary | null;
  created_at: string;
  updated_at: string;
}
export interface Touch {
  at: string;
  source: string | null;
  campaign: string | null;
  adset: string | null;
  ad: string | null;
  /** Id del anuncio de Meta (el nombre puede repetirse o cambiar; el id no). */
  ad_id: string | null;
}
export interface ContactAttribution {
  ctwa_cl_id: string | null;
  /** Canal de entrada del contacto (M3.3 §11); el mismo valor que `channel` de la ficha. */
  channel: ContactChannel;
  first_touch: Touch | null;
  last_touch: Touch | null;
  /** Último evento Purchase hacia Meta (null si nunca se creó uno). */
  capi: { status: string; sent_at: string | null } | null;
}
/** Datos de un clic de Click-to-WhatsApp (el webhook de atribución). */
export interface TouchInput {
  /** El id del clic a un anuncio de WhatsApp. `null` (Messenger e Instagram, ADR-82): el anuncio no lo trae y el que ya hubiera no se borra. */
  ctwaClId: string | null;
  source: string;
  campaign: string | null;
  adset: string | null;
  ad: string | null;
  adId?: string | null;
  /** Conexión por la que entró el clic (ADR-90). */
  channelAccountId?: string | null;
  at: Date;
}
interface Extras {
  custom: Map<string, CustomValues>;
  tags: Map<string, TagView[]>;
  capi: Map<string, { status: string; sentAt: Date | null }>;
  /** Empresas vigentes del contacto (M3.6). */
  companies: Map<string, Array<{ id: string; name: string }>>;
  followUps: Map<string, FollowUpSummary>;
  qualified: Map<string, QualificationSummary>;
}
/** Lo leído para una exportación, aún sin los nombres de los responsables (esos viven en identidad y se resuelven FUERA de la transacción del tenant). */
export interface ExportBundle {
  rows: ContactRow[];
  phones: Map<string, PhoneRow[]>;
  extras: Extras;
}
export interface ContactList {
  items: ContactView[];
  next_cursor: string | null;
  /** Solo en la primera página (sin cursor). */
  total: number | null;
  /** Zona horaria de la empresa: con ella la pantalla muestra «Creado» y «Actualizado» y arma los días de los filtros. */
  timezone: string;
}

/** Lo que el controlador sabe del que pregunta (de sus permisos verificados). El id de la persona sale de TenantContext. */
/** Un contacto de la audiencia de una campaña: solo lo que hace falta para decidir si se le escribe. */
export interface AudienceContact {
  id: string;
  name: string;
  consent: 'unknown' | 'granted' | 'revoked';
  /** Teléfono principal (E.164); null si no tiene. */
  phone: string | null;
}

export interface ContactScope {
  readonly viewAll: boolean;
}

const iso = (d: Date): string => d.toISOString();
const touchOf = (at: Date | null, source: string | null, campaign: string | null, adset: string | null, ad: string | null, adId: string | null): Touch | null => (at ? { at: at.toISOString(), source, campaign, adset, ad, ad_id: adId } : null);
const attributionOf = (r: ContactRow, capi: { status: string; sentAt: Date | null } | undefined): ContactAttribution | null =>
  r.ctwaClId === null && r.firstTouchAt === null
    ? null
    : {
        ctwa_cl_id: r.ctwaClId,
        channel: asChannel(r.channel),
        first_touch: touchOf(r.firstTouchAt, r.firstTouchSource, r.firstTouchCampaign, r.firstTouchAdset, r.firstTouchAd, r.firstTouchAdId),
        last_touch: touchOf(r.lastTouchAt, r.lastTouchSource, r.lastTouchCampaign, r.lastTouchAdset, r.lastTouchAd, r.lastTouchAdId),
        capi: capi ? { status: capi.status, sent_at: capi.sentAt ? capi.sentAt.toISOString() : null } : null,
      };
const asChannel = (v: string): ContactChannel => ((CONTACT_CHANNELS as readonly string[]).includes(v) ? (v as ContactChannel) : 'other');
const asConsent = (v: string): ContactView['consent'] => (v === 'granted' || v === 'revoked' ? v : 'unknown');

/**
 * Contactos (M3.1, ADR-43; ADR-32 #2/#3).
 *  - La ORGANIZACIÓN siempre sale de TenantContext y la aísla la RLS. Dentro de la organización, quien no tiene `contacts.view_all` solo ve y toca los
 *    contactos que tiene asignados: uno ajeno responde 404 igual que uno inexistente.
 *  - El asesor crea contactos asignados a sí mismo; asignar a otra persona o cambiar el dueño exige `contacts.view_all` y que la persona pueda recibir trabajo.
 *  - El teléfono (E.164) es único por organización entre los contactos vigentes. Borrar un contacto es LÓGICO y libera sus teléfonos.
 *  - Cada cambio queda en la auditoría del cliente (misma transacción), con la marca «actuando como» si lo hace una agencia o el Súper Admin.
 */
/** Nombre de reserva de un contacto de GoHighLevel que llegó sin teléfono ni nombre: se reemplaza cuando GHL informe el nombre. */
const GHL_PLACEHOLDER_NAME = 'Contacto de GoHighLevel';

/** El «ahora» y la zona horaria de la empresa con que se resuelven los filtros por fecha: se fijan UNA vez por operación (una exportación o una audiencia recorren muchas páginas). */
export interface DateContext {
  readonly zone: string;
  readonly now: Date;
}

@Injectable()
export class ContactsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsRepository) private readonly repo: ContactsRepository,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
    @Inject(SystemTagsService) private readonly systemTags: SystemTagsService,
    @Inject(CompaniesService) private readonly companies: CompaniesService,
    @Inject(ContactTaggingService) private readonly tagging: ContactTaggingService,
    @Inject(ContactListsRepository) private readonly lists: ContactListsRepository,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Optional() @Inject(DomainEventBus) private readonly events?: DomainEventBus,
    /** Aviso del cambio de responsable (V28, D15): las citas abiertas del contacto lo siguen. Opcional: sin oyentes no pasa nada. */
    @Optional() @Inject(ContactOwnerChangedBus) private readonly ownerChanged?: ContactOwnerChangedBus,
  ) {}

  /** La zona horaria de la empresa y el instante actual, para los filtros por fecha. Se lee ANTES de abrir la transacción de negocio (la zona es de identidad). */
  async dateContext(): Promise<DateContext> {
    return { zone: await this.directory.timeZone(), now: new Date() };
  }

  async list(scope: ContactScope, q: ListContactsQuery): Promise<ContactList> {
    const sc = this.scope(scope);
    const dates = await this.dateContext();
    const page = await this.db.withTenant(async (tx) => {
      const p = await this.pageFor(tx, sc, q, dates);
      const ids = p.rows.map((r) => r.id);
      return { ...p, phones: await this.repo.phonesOf(tx, ids), extras: await this.extras(tx, ids) };
    });
    return { items: await this.views(page.rows, page.phones, page.extras), next_cursor: page.next, total: page.total, timezone: dates.zone };
  }

  async get(scope: ContactScope, id: string): Promise<ContactView> {
    const sc = this.scope(scope);
    const found = await this.db.withTenant(async (tx) => {
      const row = await this.repo.byId(tx, sc, id);
      return row ? { row, phones: await this.repo.phonesOf(tx, [row.id]), extras: await this.extras(tx, [row.id]) } : null;
    });
    if (!found) throw new NotFoundError();
    return (await this.views([found.row], found.phones, found.extras))[0]!;
  }

  async create(scope: ContactScope, input: CreateContactDto): Promise<ContactView> {
    const sc = this.scope(scope);
    const owner = await this.ownerFor(sc, input.owner_id, true);
    const consent = input.consent ?? 'unknown';
    const phones = input.phones ?? [];
    const now = new Date();
    const out = await this.db
      .withTenant(async (tx) => {
      await this.assertPhonesFree(tx, phones);
      const [row] = await tx
        .insert(contacts)
        .values({ name: input.name, email: input.email ?? null, ownerId: owner, source: 'manual', channel: input.channel ?? 'manual', consent, consentUpdatedAt: consent === 'unknown' ? null : now, createdBy: sc.userId })
        .returning();
      const c = row!;
      if (phones.length > 0) await tx.insert(contactPhones).values(phones.map((e164, i) => ({ contactId: c.id, e164, isPrimary: i === 0 })));
      // Campos personalizados: valida todo (obligatorios incluidos) y, si algo falla, la transacción entera se revierte
      const customChanges = await this.custom.apply(tx, 'contact', c.id, input.custom_fields ?? {}, { creating: true });
      const customNew = Object.fromEntries(customChanges.map((x) => [x.key, x.newValue]));
      const tagChange = input.tag_ids && input.tag_ids.length > 0 ? await this.tagging.setCustom(tx, c.id, input.tag_ids) : null;
      await writeAudit(tx, { entityType: 'contact', entityId: c.id, newValue: { name: c.name, email: c.email, owner_id: c.ownerId, consent: c.consent, phones, source: c.source, channel: c.channel, ...(customChanges.length > 0 ? { custom_fields: customNew } : {}), ...(tagChange ? { tags: tagChange.after } : {}) }, source: 'manual' });
      await this.events?.emit(tx, { type: 'contact_created', contactId: c.id, key: `contact_created:${c.id}`, source: 'manual' });
      return { row: c, phones: await this.repo.phonesOf(tx, [c.id]), extras: await this.extras(tx, [c.id]) };
      })
      .catch((e: unknown) => {
        throw this.phoneRace(e, phones);
      });
    return (await this.views([out.row], out.phones, out.extras))[0]!;
  }

  async update(scope: ContactScope, id: string, input: UpdateContactDto): Promise<ContactView> {
    const sc = this.scope(scope);
    let owner: string | null | undefined;
    if (input.owner_id !== undefined && !(await this.keepsAiOwner(sc, id, input.owner_id))) owner = await this.ownerFor(sc, input.owner_id, false);
    const out = await this.db
      .withTenant(async (tx) => {
      const row = await this.repo.byId(tx, sc, id, true);
      if (!row) throw new NotFoundError();
      const current = await this.repo.phonesOf(tx, [id]);
      const before = (current.get(id) ?? []).map((p) => p.e164);
      const set: Partial<typeof contacts.$inferInsert> = {};
      const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
      if (input.name !== undefined && input.name !== row.name) {
        set.name = input.name;
        set.nameSource = 'manual'; // lo escribió una persona: la IA ya no lo cambia
        changes.push({ field: 'name', oldValue: row.name, newValue: input.name });
      }
      if (input.email !== undefined && (input.email ?? null) !== row.email) {
        set.email = input.email ?? null;
        changes.push({ field: 'email', oldValue: row.email, newValue: input.email ?? null });
      }
      if (owner !== undefined && owner !== row.ownerId) {
        set.ownerId = owner;
        changes.push({ field: 'owner_id', oldValue: row.ownerId, newValue: owner });
      }
      if (input.consent !== undefined && input.consent !== row.consent) {
        set.consent = input.consent;
        set.consentUpdatedAt = new Date();
        changes.push({ field: 'consent', oldValue: row.consent, newValue: input.consent });
      }
      const phonesChanged = input.phones !== undefined && JSON.stringify(input.phones) !== JSON.stringify(before);
      if (phonesChanged && input.phones) {
        await this.assertPhonesFree(tx, input.phones, id);
        await this.replacePhones(tx, id, current.get(id) ?? [], input.phones);
        changes.push({ field: 'phones', oldValue: before, newValue: input.phones });
      }
      // Campos personalizados: una fila de auditoría por campo cambiado (`custom.<variable>`)
      if (input.custom_fields) {
        for (const c of await this.custom.apply(tx, 'contact', id, input.custom_fields, { creating: false })) changes.push({ field: `custom.${c.key}`, oldValue: c.oldValue, newValue: c.newValue });
      }
      if (input.tag_ids !== undefined) {
        const t = await this.tagging.setCustom(tx, id, input.tag_ids);
        if (t) changes.push({ field: 'tags', oldValue: t.before, newValue: t.after });
      }
      if (changes.length === 0) return { row, phones: current, extras: await this.extras(tx, [id]) };
      set.updatedAt = new Date();
      const [updated] = await tx.update(contacts).set(set).where(eq(contacts.id, id)).returning();
      for (const c of changes) await writeAudit(tx, { entityType: 'contact', entityId: id, field: c.field, oldValue: c.oldValue, newValue: c.newValue, source: 'manual' });
      return { row: updated!, phones: await this.repo.phonesOf(tx, [id]), extras: await this.extras(tx, [id]) };
      })
      .catch((e: unknown) => {
        throw this.phoneRace(e, input.phones ?? []);
      });
    return (await this.views([out.row], out.phones, out.extras))[0]!;
  }

  /** Borrado LÓGICO: el contacto y sus teléfonos quedan marcados y los números vuelven a estar libres. Los datos se conservan (auditoría, historial). */
  async remove(scope: ContactScope, id: string): Promise<{ id: string; deleted: true }> {
    const sc = this.scope(scope);
    await this.db.withTenant(async (tx) => {
      if (!(await this.removeIn(tx, sc, id, false))) throw new NotFoundError();
    });
    return { id, deleted: true };
  }

  /**
   * Borrado lógico de varios contactos a la vez (hasta 200), todo en UNA transacción: o se registran todos o ninguno. Cada contacto deja su propia auditoría (con la marca de lote) y los que la persona no ve
   * o ya no existen se informan como omitidos sin revelar nada más (404 uniforme). Repetir la misma petición es seguro: los ya borrados salen como omitidos.
   */
  async removeMany(scope: ContactScope, ids: readonly string[]): Promise<{ deleted: string[]; skipped: string[] }> {
    const sc = this.scope(scope);
    const unique = [...new Set(ids)];
    return this.db.withTenant(async (tx) => {
      const deleted: string[] = [];
      const skipped: string[] = [];
      for (const id of unique) {
        if (await this.removeIn(tx, sc, id, true)) deleted.push(id);
        else skipped.push(id);
      }
      return { deleted, skipped };
    });
  }

  private async removeIn(tx: TenantTx, sc: Scope, id: string, bulk: boolean): Promise<boolean> {
    const row = await this.repo.byId(tx, sc, id, true);
    if (!row) return false;
    const now = new Date();
    const phones = (await this.repo.phonesOf(tx, [id])).get(id) ?? [];
    await tx.update(contactPhones).set({ deletedAt: now, isPrimary: false }).where(and(eq(contactPhones.contactId, id), isNull(contactPhones.deletedAt)));
    await tx.update(contacts).set({ deletedAt: now, updatedAt: now }).where(eq(contacts.id, id));
    await writeAudit(tx, { entityType: 'contact', entityId: id, oldValue: { name: row.name, email: row.email, owner_id: row.ownerId, phones: phones.map((p) => p.e164) }, ...(bulk ? { newValue: { deleted: true, bulk: true } } : {}), source: 'manual' });
    // Sus oportunidades dejan de existir con él (M4.2, ADR-49): si no, quedarían invisibles pero seguirían bloqueando borrar etapas y pipelines
    const gone = await tx.update(opportunities).set({ deletedAt: now, updatedAt: now }).where(and(eq(opportunities.contactId, id), isNull(opportunities.deletedAt))).returning({ id: opportunities.id });
    for (const o of gone) await writeAudit(tx, { entityType: 'opportunity', entityId: o.id, field: 'deleted', oldValue: false, newValue: { deleted: true, reason: 'contact_deleted' }, source: 'manual' });
    return true;
  }

  /** El contacto vigente que esta persona puede ver (id, nombre y responsable); 404 uniforme si no. Para los módulos que cuelgan de un contacto, dentro de su transacción. */
  async visibleContactIn(tx: TenantTx, scope: ContactScope, id: string): Promise<{ id: string; name: string; ownerId: string | null }> {
    const row = await this.repo.byId(tx, this.scope(scope), id);
    if (!row) throw new NotFoundError();
    return { id: row.id, name: row.name, ownerId: row.ownerId };
  }

  /**
   * Nombre y dueño de un contacto vigente, SIN alcance por persona: para procesos del sistema que no tienen una persona detrás (la tarea del agente de IA arma las instrucciones con los datos del contacto).
   * No lo uses en una ruta de una persona: allí manda `visibleContactIn`. 404 uniforme si no existe.
   */
  async summaryIn(tx: TenantTx, id: string): Promise<{ id: string; name: string; ownerId: string | null }> {
    const [r] = await tx.select({ id: contacts.id, name: contacts.name, ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, id), isNull(contacts.deletedAt))).limit(1);
    if (!r) throw new NotFoundError();
    return r;
  }

  /** Quién atiende al contacto (su dueño, la «cartera»); null si no tiene. Sin alcance por persona: lo usa el reparto de conversaciones. */
  async ownerOf(tx: TenantTx, id: string): Promise<string | null> {
    const [r] = await tx.select({ ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, id), isNull(contacts.deletedAt))).limit(1);
    return r?.ownerId ?? null;
  }

  /** Pone dueño a un contacto que no tiene (el primer reparto forma su cartera); si ya tiene, no lo cambia. true = lo puso. Auditado como acción automática. */
  async assignOwnerIfNone(tx: TenantTx, id: string, userId: string): Promise<boolean> {
    const rows = await tx.update(contacts).set({ ownerId: userId, updatedAt: new Date() }).where(and(eq(contacts.id, id), isNull(contacts.deletedAt), isNull(contacts.ownerId))).returning({ id: contacts.id });
    if (rows.length === 0) return false;
    await writeAudit(tx, { entityType: 'contact', entityId: id, field: 'owner_id', oldValue: null, newValue: userId, source: 'automation' });
    return true;
  }

  /** El lead cambia de manos (transferir una conversación, M5.5): el contacto pasa a esa persona, la tuviera otra o ninguna. true = cambió; auditado como acción manual (o automática si lo hace la reasignación por SLA). */
  /** ADR-101: se le quita el contacto a `from` sin dárselo a nadie (un agente de IA lo soltó y no había quién). */
  async releaseOwner(tx: TenantTx, id: string, from: string): Promise<void> {
    const rows = await tx.update(contacts).set({ ownerId: null, updatedAt: new Date() }).where(and(eq(contacts.id, id), eq(contacts.ownerId, from), isNull(contacts.deletedAt))).returning({ id: contacts.id });
    if (rows.length > 0) await writeAudit(tx, { entityType: 'contact', entityId: id, field: 'owner_id', oldValue: from, newValue: null, source: 'automation' });
  }

  async reassignOwner(tx: TenantTx, id: string, userId: string, source: 'manual' | 'automation' = 'manual'): Promise<boolean> {
    const [cur] = await tx.select({ ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, id), isNull(contacts.deletedAt))).for('update').limit(1);
    if (!cur || cur.ownerId === userId) return false;
    await tx.update(contacts).set({ ownerId: userId, updatedAt: new Date() }).where(eq(contacts.id, id));
    await writeAudit(tx, { entityType: 'contact', entityId: id, field: 'owner_id', oldValue: cur.ownerId, newValue: userId, source });
    await this.ownerChanged?.publish(tx, { contactId: id, from: cur.ownerId, to: userId, source });
    return true;
  }

  /** Personas a las que se puede asignar un contacto (solo con `contacts.view_all`: lo exige el controlador). */
  async owners(): Promise<{ items: OrgPerson[] }> {
    return { items: await this.members.assignable() };
  }

  /**
   * Para los canales de entrada (atribución, mensajes): el contacto de la empresa activa con ese teléfono, o uno nuevo con el origen del canal, sin consentimiento
   * y sin responsable. Un contacto nuevo se llama como su perfil (`name`) si el canal lo informa; si no, como su teléfono. Serializa por teléfono para que dos llamadas simultáneas no creen dos contactos. Va DENTRO de la transacción del que llama.
   */
  async findOrCreateByPhone(tx: TenantTx, e164: string, source: string, name?: string | null, audit: AuditSource = 'meta'): Promise<{ id: string; created: boolean }> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${`contact_phone:${e164}`}::text || ':' || app_org()::text), 0))`);
    const existing = await this.repo.idByPhone(tx, e164);
    if (existing) return { id: existing, created: false };
    // El nombre del perfil lo escribe quien tiene el teléfono: sin caracteres de control y dentro del largo permitido
    const profile = (name ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 200).trim();
    const finalName = profile === '' ? e164 : profile;
    const [c] = await tx.insert(contacts).values({ name: finalName, nameSource: source === 'form' ? 'form' : 'profile', source, channel: channelOf(source), consent: 'unknown', createdBy: null }).returning();
    await tx.insert(contactPhones).values({ contactId: c!.id, e164, isPrimary: true });
    await writeAudit(tx, { entityType: 'contact', entityId: c!.id, newValue: { name: finalName, source, consent: 'unknown', phones: [e164] }, source: audit });
    await this.events?.emit(tx, { type: 'contact_created', contactId: c!.id, key: `contact_created:${c!.id}`, source });
    return { id: c!.id, created: true };
  }

  /**
   * Quién es la persona que escribió por WhatsApp (ADR-73 y ADR-81). Además del teléfono, WhatsApp la identifica con un código: `@lid` por QR y BSUID por WhatsApp oficial. A veces llega SOLO el código:
   *  - teléfono y código: el contacto del teléfono (o el que ya tenía ese código) y se guarda el par; si el código era de un contacto sin teléfono, aprende el teléfono; si el teléfono ya era de OTRO contacto
   *    NO se fusionan solos (queda constancia en la auditoría para que una persona decida);
   *  - solo teléfono: como siempre;
   *  - solo código: el contacto que ya tenía ese código o, si no hay, uno nuevo SIN teléfono con el nombre del perfil de WhatsApp.
   * Dentro de la transacción del que llama; serializado por teléfono y por código.
   */
  async resolveWhatsapp(tx: TenantTx, input: { phone: string | null; lid?: string | null; bsuid?: string | null; name?: string | null; audit?: AuditSource }): Promise<{ id: string; created: boolean }> {
    const { phone } = input;
    const audit = input.audit ?? 'meta';
    const identity: { kind: IdentityKind; value: string } | null = input.lid ? { kind: 'wa_lid', value: input.lid } : input.bsuid ? { kind: 'wa_bsuid', value: input.bsuid } : null;
    if (!identity) {
      if (!phone) throw new ValidationError([{ path: 'phone', code: 'required', message: 'Falta el teléfono del contacto' }]);
      const c = await this.findOrCreateByPhone(tx, phone, 'whatsapp', input.name, audit);
      if (!c.created) await this.nameFromProfile(tx, c.id, input.name, audit);
      return c;
    }
    await this.lockIdentity(tx, identity.kind, identity.value);
    const known = await this.repo.idByIdentity(tx, identity.kind, identity.value);
    if (!phone) {
      if (known) {
        await this.nameFromProfile(tx, known, input.name, audit);
        return { id: known, created: false };
      }
      const profile = (input.name ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 200).trim();
      const finalName = profile === '' ? 'Contacto sin teléfono' : profile;
      const [c] = await tx.insert(contacts).values({ name: finalName, nameSource: 'profile', source: 'whatsapp', channel: channelOf('whatsapp'), consent: 'unknown', createdBy: null }).returning();
      await this.repo.addIdentity(tx, c!.id, identity.kind, identity.value);
      await writeAudit(tx, { entityType: 'contact', entityId: c!.id, newValue: { name: finalName, source: 'whatsapp', consent: 'unknown', phones: [], identity: identity.kind }, source: audit });
      await this.events?.emit(tx, { type: 'contact_created', contactId: c!.id, key: `contact_created:${c!.id}`, source: 'whatsapp' });
      return { id: c!.id, created: true };
    }
    // Con teléfono y código
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${`contact_phone:${phone}`}::text || ':' || app_org()::text), 0))`);
    const byPhone = await this.repo.idByPhone(tx, phone);
    if (known && !byPhone) {
      // El contacto que se reconocía por su código aprende el teléfono (si ya tenía otro, no se toca)
      if (!(await this.repo.hasPhone(tx, known))) {
        await tx.insert(contactPhones).values({ contactId: known, e164: phone, isPrimary: true });
        await touchContacts(tx, [known]);
        await writeAudit(tx, { entityType: 'contact', entityId: known, field: 'phones', newValue: [phone], source: audit });
      }
      await this.nameFromProfile(tx, known, input.name, audit);
      return { id: known, created: false };
    }
    if (known && byPhone && known !== byPhone) {
      await this.noteIdentityConflict(tx, byPhone, known, identity.kind, audit);
      return { id: byPhone, created: false };
    }
    const c = byPhone ? { id: byPhone, created: false } : await this.findOrCreateByPhone(tx, phone, 'whatsapp', input.name, audit);
    if (!known) await this.repo.addIdentity(tx, c.id, identity.kind, identity.value);
    if (!c.created) await this.nameFromProfile(tx, c.id, input.name, audit);
    return c;
  }

  /** Un contacto que sigue con un nombre automático (su teléfono o «Contacto sin teléfono») toma el del perfil cuando WhatsApp lo informa. Nunca pisa un nombre real. */
  private async nameFromProfile(tx: TenantTx, id: string, name: string | null | undefined, audit: AuditSource): Promise<void> {
    const profile = (name ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 200).trim();
    if (profile === '') return;
    const res = await tx.execute(sql`
      WITH old AS (SELECT id, name FROM contacts WHERE id = ${id} AND deleted_at IS NULL AND name_source = 'profile' AND (name = 'Contacto sin teléfono' OR name ~ '^[+][0-9]{8,15}$') AND name <> ${profile} FOR UPDATE)
      UPDATE contacts c SET name = ${profile}, updated_at = now() FROM old WHERE c.id = old.id RETURNING old.name AS before`);
    const before = (res.rows as Array<{ before: string }>)[0]?.before;
    if (before !== undefined) await writeAudit(tx, { entityType: 'contact', entityId: id, field: 'name', oldValue: before, newValue: profile, source: audit });
  }

  /**
   * Aprende el BSUID de un contacto ya conocido (ADR-81): Meta lo informa en los estados de lo que le enviamos, así que quien mañana escriba sin teléfono se reconoce como la misma persona. Si ese BSUID ya es de
   * OTRO contacto vigente no se toca nada (queda constancia en la auditoría). Devuelve true si lo guardó. Dentro de la transacción del que llama.
   */
  async learnBsuid(tx: TenantTx, contactId: string, bsuid: string, audit: AuditSource = 'meta'): Promise<boolean> {
    // La mayoría de los avisos repiten un identificador que ya está: sin bloqueo ni escritura
    if ((await this.repo.idByIdentity(tx, 'wa_bsuid', bsuid)) === contactId) return false;
    await this.lockIdentity(tx, 'wa_bsuid', bsuid);
    const owner = await this.repo.idByIdentity(tx, 'wa_bsuid', bsuid);
    if (owner) {
      if (owner !== contactId) await this.noteIdentityConflict(tx, contactId, owner, 'wa_bsuid', audit);
      return false;
    }
    return this.repo.addIdentity(tx, contactId, 'wa_bsuid', bsuid);
  }

  /**
   * El teléfono que el cliente COMPARTIÓ con el botón «Compartir contacto» (ADR-81, 81.2). Solo se aprende si el contacto no tiene ninguno: nunca se pisa un teléfono ya guardado, y si ese teléfono ya es de OTRO
   * contacto vigente no se fusiona nada (queda constancia en la auditoría, una sola vez). `learned`: se guardó; `known`: ya lo tenía; `kept`: tenía otro y no se toca; `conflict`: es de otro contacto.
   */
  async learnSharedPhone(tx: TenantTx, contactId: string, phone: string, audit: AuditSource = 'meta'): Promise<'learned' | 'known' | 'kept' | 'conflict'> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${`contact_phone:${phone}`}::text || ':' || app_org()::text), 0))`);
    const owner = await this.repo.idByPhone(tx, phone);
    if (owner === contactId) return 'known';
    if (owner) {
      const [seen] = await tx
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'contact'), eq(auditLogs.entityId, contactId), eq(auditLogs.field, 'shared_phone_conflict'), sql`${auditLogs.newValue} ->> 'other_contact_id' = ${owner}`))
        .limit(1);
      if (!seen) await writeAudit(tx, { entityType: 'contact', entityId: contactId, field: 'shared_phone_conflict', newValue: { other_contact_id: owner }, source: audit });
      return 'conflict';
    }
    if (await this.repo.hasPhone(tx, contactId)) return 'kept';
    await tx.insert(contactPhones).values({ contactId, e164: phone, isPrimary: true });
    await touchContacts(tx, [contactId]);
    await writeAudit(tx, { entityType: 'contact', entityId: contactId, field: 'phones', newValue: [phone], source: audit });
    return 'learned';
  }

  /**
   * A quién se refiere un aviso de cambio de número o de identificador (ADR-81): por el BSUID anterior, por el nuevo si ya lo habíamos aplicado o, en un cambio de número, por el teléfono anterior. Guarda el
   * BSUID nuevo en ese contacto. El teléfono de la ficha NO cambia solo. null si no es nadie conocido.
   */
  async applyWhatsappChange(tx: TenantTx, change: { previousBsuid: string | null; bsuid: string | null; previousPhone: string | null }): Promise<{ id: string; learned: boolean } | null> {
    const id =
      (change.previousBsuid ? await this.repo.idByIdentity(tx, 'wa_bsuid', change.previousBsuid) : undefined) ??
      (change.previousPhone ? await this.repo.idByPhone(tx, change.previousPhone) : undefined) ??
      (change.bsuid ? await this.repo.idByIdentity(tx, 'wa_bsuid', change.bsuid) : undefined);
    if (!id) return null;
    return { id, learned: change.bsuid ? await this.learnBsuid(tx, id, change.bsuid) : false };
  }

  /**
   * Quien escribe por Messenger o por Instagram Direct (ADR-82): no hay teléfono; se reconoce por su identificador en esa página o cuenta. Si no lo conocemos nace un contacto «sin teléfono» (sin
   * consentimiento). Nunca se fusiona con otro contacto por nombre ni por parecido. Dentro de la transacción del que llama.
   */
  async resolveSocial(tx: TenantTx, input: { kind: 'fb_sender' | 'ig_sender'; value: string; name?: string | null; audit?: AuditSource }): Promise<{ id: string; created: boolean }> {
    const { kind, value } = input;
    await this.lockIdentity(tx, kind, value);
    const known = await this.repo.idByIdentity(tx, kind, value);
    if (known) return { id: known, created: false };
    const source = kind === 'fb_sender' ? 'messenger' : 'instagram';
    const profile = (input.name ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 200).trim();
    const finalName = profile !== '' ? profile : kind === 'fb_sender' ? 'Contacto de Messenger' : 'Contacto de Instagram';
    const [c] = await tx.insert(contacts).values({ name: finalName, nameSource: 'profile', source, channel: channelOf(source), consent: 'unknown', createdBy: null }).returning();
    await this.repo.addIdentity(tx, c!.id, kind, value);
    await writeAudit(tx, { entityType: 'contact', entityId: c!.id, newValue: { name: finalName, source, consent: 'unknown', phones: [], identity: kind }, source: input.audit ?? 'meta' });
    await this.events?.emit(tx, { type: 'contact_created', contactId: c!.id, key: `contact_created:${c!.id}`, source });
    return { id: c!.id, created: true };
  }

  /**
   * Un contacto de GoHighLevel que no trae teléfono (o lo trae mal escrito): nace «sin teléfono» y lo reconoce su vínculo con el id de GHL (`ghl_contact_links`, que lo escribe quien llama). Nunca se fusiona con
   * otro contacto por nombre ni por parecido. Dentro de la transacción del que llama.
   */
  async createGhlWithoutPhone(tx: TenantTx, name: string | null): Promise<{ id: string; created: true }> {
    const profile = (name ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 200).trim();
    const finalName = profile === '' ? GHL_PLACEHOLDER_NAME : profile;
    const [c] = await tx.insert(contacts).values({ name: finalName, nameSource: 'profile', source: 'ghl', channel: channelOf('ghl'), consent: 'unknown', createdBy: null }).returning();
    await writeAudit(tx, { entityType: 'contact', entityId: c!.id, newValue: { name: finalName, source: 'ghl', consent: 'unknown', phones: [] }, source: 'ghl' });
    await this.events?.emit(tx, { type: 'contact_created', contactId: c!.id, key: `contact_created:${c!.id}`, source: 'ghl' });
    return { id: c!.id, created: true };
  }

  /**
   * El teléfono que GoHighLevel informa DESPUÉS para un contacto que ya conocíamos sin él. Solo se guarda si el contacto no tiene ninguno (nunca se pisa) y si ese teléfono no es de otro contacto vigente (no se
   * fusiona nada: queda constancia en la auditoría). Sin teléfono que aprender, no bloquea ni escribe. Mismo resultado que `learnSharedPhone`; `kept` también cuando el contacto ya tiene teléfono.
   */
  async learnGhlPhone(tx: TenantTx, contactId: string, phone: string): Promise<'learned' | 'known' | 'kept' | 'conflict'> {
    if (await this.repo.hasPhone(tx, contactId)) return 'kept';
    return this.learnSharedPhone(tx, contactId, phone, 'ghl');
  }

  private async lockIdentity(tx: TenantTx, kind: IdentityKind, value: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${`contact_${kind === 'wa_lid' ? 'lid' : kind === 'wa_bsuid' ? 'bsuid' : kind}:${value}`}::text || ':' || app_org()::text), 0))`);
  }

  /** Dos contactos parecen la misma persona: se deja constancia UNA vez (el código llega en cada aviso) para que una persona decida; nunca se fusionan solos. */
  private async noteIdentityConflict(tx: TenantTx, contactId: string, otherId: string, kind: IdentityKind, audit: AuditSource): Promise<void> {
    const field = `${kind}_conflict`;
    const [seen] = await tx
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'contact'), eq(auditLogs.entityId, contactId), eq(auditLogs.field, field), sql`${auditLogs.newValue} ->> 'other_contact_id' = ${otherId}`))
      .limit(1);
    if (!seen) await writeAudit(tx, { entityType: 'contact', entityId: contactId, field, newValue: { other_contact_id: otherId }, source: audit });
  }

  /**
   * Fija el canal de un contacto RECIÉN creado por un anuncio (M3.3 §11). Solo se llama cuando quien invoca acaba de crear el contacto: un clic posterior nunca cambia el canal.
   */
  async setChannelOnCreate(tx: TenantTx, id: string, channel: ContactChannel): Promise<void> {
    await tx.update(contacts).set({ channel }).where(eq(contacts.id, id));
  }

  /**
   * Completa el perfil de un contacto con lo que informa un canal externo (GoHighLevel, M7.2) SIN pisar lo que la empresa ya tiene: el correo solo si está vacío, y el nombre solo si el
   * contacto aún tiene un nombre de reserva (su teléfono o «Contacto de GoHighLevel»). Devuelve true si cambió algo. Dentro de la transacción del que llama; audita cada campo con su origen.
   */
  async completeProfile(tx: TenantTx, id: string, input: { name?: string | null; email?: string | null }, audit: AuditSource): Promise<boolean> {
    const row = await this.repo.lockById(tx, id);
    if (!row) return false;
    const set: Partial<typeof contacts.$inferInsert> = {};
    const changes: Array<[string, unknown, unknown]> = [];
    if (input.email && !row.email) {
      set.email = input.email;
      changes.push(['email', null, input.email]);
    }
    const placeholder = /^\+\d{8,15}$/.test(row.name) || row.name === GHL_PLACEHOLDER_NAME;
    if (input.name && placeholder && input.name !== row.name) {
      set.name = input.name;
      set.nameSource = 'profile';
      changes.push(['name', row.name, input.name]);
    }
    if (changes.length === 0) return false;
    set.updatedAt = new Date();
    await tx.update(contacts).set(set).where(eq(contacts.id, id));
    for (const [field, before, after] of changes) await writeAudit(tx, { entityType: 'contact', entityId: id, field, oldValue: before, newValue: after, source: audit });
    return true;
  }

  /**
   * El agente de IA pone el nombre que el cliente dijo (Tres mejoras · Parte 1). **El servidor decide, no el modelo:** solo reemplaza el nombre de un perfil, uno puesto antes por la IA o uno automático
   * (`canAiReplaceName`); nunca lo que escribió una persona, una importación o un formulario, y nunca el de un contacto que pidió no recibir mensajes. El nombre ya viene validado (`validateContactName`).
   * Deja `name_source = 'ai'`, mueve «Actualizado» y audita con origen `ai`. Dentro de la transacción del que llama.
   */
  async setNameByAi(tx: TenantTx, id: string, name: string): Promise<{ status: 'changed' | 'unchanged' | 'not_replaceable' | 'revoked' | 'missing'; before: string | null }> {
    const row = await this.repo.lockById(tx, id);
    if (!row) return { status: 'missing', before: null };
    if (row.consent === 'revoked') return { status: 'revoked', before: row.name };
    if (!canAiReplaceName(row.nameSource, row.name)) return { status: 'not_replaceable', before: row.name };
    if (row.name === name) return { status: 'unchanged', before: row.name };
    await tx.update(contacts).set({ name, nameSource: 'ai', updatedAt: new Date() }).where(eq(contacts.id, id));
    await writeAudit(tx, { entityType: 'contact', entityId: id, field: 'name', oldValue: row.name, newValue: name, source: 'ai' });
    return { status: 'changed', before: row.name };
  }

  /**
   * El visitante marcó el consentimiento explícito de un formulario (M9.1, ADR-09): un contacto con consentimiento «sin definir» pasa a «concedido». **Nunca revierte** una revocación (quien pidió no
   * recibir mensajes lo cambia una persona, no un formulario). Dentro de la transacción del que llama; audita con su origen. Devuelve true si cambió.
   */
  async grantConsentIfUnknown(tx: TenantTx, id: string, audit: AuditSource): Promise<boolean> {
    const row = await this.repo.lockById(tx, id);
    if (!row || row.consent !== 'unknown') return false;
    const now = new Date();
    await tx.update(contacts).set({ consent: 'granted', consentUpdatedAt: now, updatedAt: now }).where(eq(contacts.id, id));
    await writeAudit(tx, { entityType: 'contact', entityId: id, field: 'consent', oldValue: 'unknown', newValue: 'granted', source: audit });
    return true;
  }

  /**
   * El contacto pidió no recibir más mensajes (p. ej. respondió «BAJA» a una campaña, v17 · 17.5): pasa a «revocado». Dentro de la transacción del que llama; audita con su origen. Devuelve true si
   * cambió (si ya estaba revocado no hace nada). Solo ESTE camino automático revoca; volver a concederlo lo decide una persona desde la ficha.
   */
  async revokeConsent(tx: TenantTx, id: string, audit: AuditSource): Promise<boolean> {
    const row = await this.repo.lockById(tx, id);
    if (!row || row.consent === 'revoked') return false;
    const now = new Date();
    await tx.update(contacts).set({ consent: 'revoked', consentUpdatedAt: now, updatedAt: now }).where(eq(contacts.id, id));
    await writeAudit(tx, { entityType: 'contact', entityId: id, field: 'consent', oldValue: row.consent, newValue: 'revoked', source: audit });
    return true;
  }

  /**
   * Registra un clic de Click-to-WhatsApp (ADR-45): el PRIMER toque nunca se sobrescribe; el último sí (salvo un clic más antiguo que el último registrado);
   * el mismo `ctwa_cl_id` que ya es el último no cambia nada. Devuelve qué se tocó.
   */
  async applyTouch(tx: TenantTx, id: string, t: TouchInput): Promise<{ duplicate: boolean; firstSet: boolean; lastUpdated: boolean }> {
    const row = await this.repo.lockById(tx, id);
    if (!row) throw new NotFoundError();
    if (t.ctwaClId !== null && row.ctwaClId === t.ctwaClId) return { duplicate: true, firstSet: false, lastUpdated: false };
    const set: Partial<typeof contacts.$inferInsert> = {};
    const firstSet = row.firstTouchAt === null;
    if (firstSet) Object.assign(set, { firstTouchAt: t.at, firstTouchSource: t.source, firstTouchCampaign: t.campaign, firstTouchAdset: t.adset, firstTouchAd: t.ad, firstTouchAdId: t.adId ?? null });
    const lastUpdated = row.lastTouchAt === null || t.at.getTime() >= row.lastTouchAt.getTime();
    if (lastUpdated) Object.assign(set, { ...(t.ctwaClId !== null ? { ctwaClId: t.ctwaClId, ctwaChannelAccountId: t.channelAccountId ?? null } : {}), lastTouchAt: t.at, lastTouchSource: t.source, lastTouchCampaign: t.campaign, lastTouchAdset: t.adset, lastTouchAd: t.ad, lastTouchAdId: t.adId ?? null });
    if (Object.keys(set).length > 0) {
      set.updatedAt = new Date();
      await tx.update(contacts).set(set).where(eq(contacts.id, id));
      await writeAudit(tx, {
        entityType: 'contact',
        entityId: id,
        field: 'attribution',
        oldValue: row.lastTouchAt ? { at: row.lastTouchAt.toISOString(), campaign: row.lastTouchCampaign } : null,
        newValue: { at: t.at.toISOString(), source: t.source, campaign: t.campaign, first: firstSet },
        source: 'meta',
      });
    }
    return { duplicate: false, firstSet, lastUpdated };
  }

  /** Teléfono principal y último clic de un contacto, para armar los eventos hacia Meta (sin alcance por persona: lo usa el sistema). */
  async channelIdentity(tx: TenantTx, id: string): Promise<{ ctwaClId: string | null; primaryPhone: string | null } | null> {
    const row = await this.repo.lockById(tx, id);
    if (!row) return null;
    const phones = (await this.repo.phonesOf(tx, [id])).get(id) ?? [];
    return { ctwaClId: row.ctwaClId, primaryPhone: phones[0]?.e164 ?? null };
  }

  /**
   * Los contactos de una exportación (ADR-47 #8), dentro de la transacción del que llama (que también audita). Respeta el alcance de la persona y, en «vista»,
   * los mismos filtros y la lista abierta del listado; en «todos» ignora filtros. Más de `MAX_EXPORT_ROWS` es un 400: hay que filtrar.
   */
  async exportRowsIn(tx: TenantTx, scope: ContactScope, q: ExportDto, dates: DateContext): Promise<ExportBundle> {
    const sc = this.scope(scope);
    const out: ExportBundle = { rows: [], phones: new Map(), extras: { custom: new Map(), tags: new Map(), capi: new Map(), companies: new Map(), followUps: new Map(), qualified: new Map() } };
    const push = async (rows: ContactRow[]) => {
      const ids = rows.map((r) => r.id);
      const phones = await this.repo.phonesOf(tx, ids);
      const x = await this.extras(tx, ids);
      out.rows.push(...rows);
      for (const [k, v] of phones) out.phones.set(k, v);
      for (const [k, v] of x.custom) out.extras.custom.set(k, v);
      for (const [k, v] of x.tags) out.extras.tags.set(k, v);
      for (const [k, v] of x.capi) out.extras.capi.set(k, v);
      for (const [k, v] of x.companies) out.extras.companies.set(k, v);
      for (const [k, v] of x.followUps) out.extras.followUps.set(k, v);
      for (const [k, v] of x.qualified) out.extras.qualified.set(k, v);
    };
    if (q.scope === 'selection') {
      const visible = await this.repo.visibleIds(tx, sc, q.ids ?? []);
      for (let i = 0; i < visible.length; i += 500) await push(await this.repo.byIds(tx, visible.slice(i, i + 500)));
      return out;
    }
    const filters = q.scope === 'all' ? {} : {
      ...(q.q ? { q: q.q } : {}),
      ...(q.owner ? { owner: q.owner } : {}),
      ...(q.source ? { source: q.source } : {}),
      ...(q.consent ? { consent: q.consent } : {}),
      ...(q.company ? { company: q.company } : {}),
      ...(q.follow_up ? { follow_up: q.follow_up } : {}),
      ...(q.qualified ? { qualified: q.qualified } : {}),
      ...(q.qualified_preset ? { qualified_preset: q.qualified_preset } : {}),
      ...(q.qualified_from ? { qualified_from: q.qualified_from } : {}),
      ...(q.qualified_to ? { qualified_to: q.qualified_to } : {}),
      ...(q.tag && q.tag.length > 0 ? { tag: q.tag } : {}),
      ...(q.cf && q.cf.length > 0 ? { cf: q.cf } : {}),
      ...(q.list ? { list: q.list } : {}),
      ...(q.created_preset ? { created_preset: q.created_preset } : {}),
      ...(q.created_from ? { created_from: q.created_from } : {}),
      ...(q.created_to ? { created_to: q.created_to } : {}),
      ...(q.updated_preset ? { updated_preset: q.updated_preset } : {}),
      ...(q.updated_from ? { updated_from: q.updated_from } : {}),
      ...(q.updated_to ? { updated_to: q.updated_to } : {}),
    };
    let cursor: string | undefined;
    for (;;) {
      const p = await this.pageFor(tx, sc, { ...filters, sort: q.sort, order: q.order, limit: 100, ...(cursor ? { cursor } : {}) }, dates);
      await push(p.rows);
      if (out.rows.length > MAX_EXPORT_ROWS) throw new AppError(400, 'EXPORT_TOO_LARGE', `Son más de ${MAX_EXPORT_ROWS} contactos: aplica filtros o elige una lista para exportar menos`);
      if (!p.next) return out;
      cursor = p.next;
    }
  }

  /**
   * Los contactos de la AUDIENCIA de una campaña (v17, ADR-72), dentro de la transacción del que llama: una lista guardada (fija o dinámica) o filtros sueltos, siempre con el ALCANCE de
   * la persona (sin `contacts.view_all`, solo los suyos). Devuelve solo lo que la campaña necesita (id, nombre, consentimiento y teléfono principal), más cuántos contactos de la
   * empresa cumplen lo mismo SIN el alcance (`company`, para decir «el resto no está disponible para ti» como en el prototipo). Más de `max` es un 400: hay que filtrar.
   */
  async audienceIn(tx: TenantTx, scope: ContactScope, src: { list?: string | undefined; filters?: ContactFilters | undefined }, max: number, dates: DateContext): Promise<{ contacts: AudienceContact[]; visible: number; company: number }> {
    const sc = this.scope(scope);
    const base = (limit: number, viewAll: boolean): [Scope, ListContactsQuery] => [
      { userId: sc.userId, viewAll },
      { ...(src.filters ?? {}), ...(src.list ? { list: src.list } : {}), sort: 'created_at', order: 'asc', limit },
    ];
    const out: AudienceContact[] = [];
    let visible = 0;
    let cursor: string | undefined;
    for (;;) {
      const [s, q] = base(100, scope.viewAll);
      const p = await this.pageFor(tx, s, cursor ? { ...q, cursor } : q, dates);
      if (p.total !== null) visible = p.total;
      const phones = await this.repo.phonesOf(tx, p.rows.map((r) => r.id));
      for (const r of p.rows) out.push({ id: r.id, name: r.name, consent: r.consent as AudienceContact['consent'], phone: phones.get(r.id)?.[0]?.e164 ?? null });
      if (out.length > max) throw new AppError(400, 'AUDIENCE_TOO_LARGE', `La audiencia supera los ${max} contactos: elige una lista más chica o aplica filtros`);
      if (!p.next) break;
      cursor = p.next;
    }
    let company = visible;
    if (!scope.viewAll) {
      const [s, q] = base(1, true);
      company = (await this.pageFor(tx, s, q, dates)).total ?? visible;
    }
    return { contacts: out, visible, company };
  }

  /** Convierte lo leído en vistas de contacto (resuelve responsables en identidad; llamar FUERA de la transacción del tenant). */
  exportViews(b: ExportBundle): Promise<ContactView[]> {
    return this.views(b.rows, b.phones, b.extras);
  }

  /** Una página del listado: mezcla los filtros de la petición con los de la lista guardada (si la hay) y resuelve los filtros por campo personalizado. */
  private async pageFor(tx: TenantTx, sc: Scope, q: ListContactsQuery, dates: DateContext) {
    let filters: ContactFilters = {
      ...(q.q ? { q: q.q } : {}),
      ...(q.owner ? { owner: q.owner } : {}),
      ...(q.source ? { source: q.source } : {}),
      ...(q.consent ? { consent: q.consent } : {}),
      ...(q.company ? { company: q.company } : {}),
      ...(q.follow_up ? { follow_up: q.follow_up } : {}),
      ...(q.qualified ? { qualified: q.qualified } : {}),
      ...(q.qualified_preset ? { qualified_preset: q.qualified_preset } : {}),
      ...(q.qualified_from ? { qualified_from: q.qualified_from } : {}),
      ...(q.qualified_to ? { qualified_to: q.qualified_to } : {}),
      ...(q.tag && q.tag.length > 0 ? { tag: q.tag } : {}),
      ...(q.cf && q.cf.length > 0 ? { cf: q.cf } : {}),
      ...(q.created_preset ? { created_preset: q.created_preset } : {}),
      ...(q.created_from ? { created_from: q.created_from } : {}),
      ...(q.created_to ? { created_to: q.created_to } : {}),
      ...(q.updated_preset ? { updated_preset: q.updated_preset } : {}),
      ...(q.updated_from ? { updated_from: q.updated_from } : {}),
      ...(q.updated_to ? { updated_to: q.updated_to } : {}),
    };
    let memberOf: string | undefined;
    if (q.list) {
      const l = await this.lists.visibleById(tx, sc.userId, q.list);
      if (!l) throw new NotFoundError();
      if (l.kind === 'fixed') memberOf = l.id;
      else filters = mergeFilters(savedFilters(l), filters);
    }
    const cf = await this.resolveCf(tx, filters.cf ?? []);
    return this.repo.page(tx, sc, { sort: q.sort, order: q.order, limit: q.limit, cursor: q.cursor, q: filters.q, owner: filters.owner, source: filters.source, consent: filters.consent, company: filters.company, followUp: filters.follow_up, qualified: filters.qualified, tag: filters.tag,
      qualifiedAt: resolveDateFilter({ preset: filters.qualified_preset, from: filters.qualified_from, to: filters.qualified_to }, dates.zone, dates.now),
      created: resolveDateFilter({ preset: filters.created_preset, from: filters.created_from, to: filters.created_to }, dates.zone, dates.now),
      updated: resolveDateFilter({ preset: filters.updated_preset, from: filters.updated_from, to: filters.updated_to }, dates.zone, dates.now),
    }, { cf, memberOf });
  }

  /** `variable:operador[:valor]` → filtro contra la definición del campo. Un campo que no existe o un operador que no corresponde al tipo es un 400. */
  private async resolveCf(tx: TenantTx, raw: readonly string[]): Promise<ResolvedCf[]> {
    if (raw.length === 0) return [];
    const defs = await this.custom.definitionsByKey(tx, 'contact');
    return raw.map((r) => {
      const f = parseCf(r);
      if (!f) throw new ValidationError([{ path: 'cf', code: 'invalid', message: `Filtro de campo no válido: «${r.slice(0, 60)}»` }]);
      const def = defs.get(f.key);
      if (!def) throw new ValidationError([{ path: 'cf', code: 'unknown_field', message: `El campo «${f.key}» no existe o está archivado` }]);
      const bad = checkCfValue(def.type, f.op, f.value);
      if (bad) throw new ValidationError([{ path: 'cf', code: 'invalid', message: bad }]);
      return { definitionId: def.id, type: def.type, op: f.op, value: f.value };
    });
  }

  private async extras(tx: TenantTx, ids: readonly string[]): Promise<Extras> {
    return { custom: await this.custom.valuesFor(tx, 'contact', ids), tags: await this.systemTags.forContacts(tx, ids), capi: await this.repo.lastPurchaseEvents(tx, ids), companies: await this.companies.forContacts(tx, ids), followUps: await followUpSummaries(tx, ids), qualified: await qualificationSummaries(tx, ids) };
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private scope(s: ContactScope): Scope {
    const userId = TenantContext.current().userId;
    if (!userId) throw new ForbiddenError();
    return { userId, viewAll: s.viewAll };
  }

  /** ADR-101: la ficha reenvía a quien ya es responsable. Si es un agente de IA se deja como está (no se puede asignar a mano a un agente, pero tampoco debe fallar el guardado). */
  private async keepsAiOwner(sc: Scope, id: string, requested: string | null): Promise<boolean> {
    if (!sc.viewAll || requested === null) return false;
    return this.db.withTenant(async (tx) => (await this.repo.byId(tx, sc, id))?.ownerId === requested && (await isAgentSeat(tx, requested)));
  }

  /**
   * Dueño efectivo. Sin `contacts.view_all`: siempre uno mismo (al CREAR se asigna a quien lo crea; mandar otro es 403; cambiarlo en una edición también).
   * Con él: el pedido (null = sin asignar), que debe poder recibir trabajo. Al crear sin pedirlo, queda sin asignar.
   */
  private async ownerFor(sc: Scope, requested: string | null | undefined, creating: boolean): Promise<string | null> {
    if (!sc.viewAll) {
      if (creating) {
        if (requested !== undefined && requested !== sc.userId) throw new ForbiddenError('OWNER_NOT_ALLOWED', 'Solo puedes crear contactos asignados a ti');
        return sc.userId;
      }
      if (requested !== undefined && requested !== sc.userId) throw new ForbiddenError('OWNER_NOT_ALLOWED', 'No puedes cambiar a quién está asignado un contacto');
      return requested ?? sc.userId;
    }
    if (requested === undefined || requested === null) return null;
    if (!(await this.members.canBeAssigned(requested))) throw new ValidationError([{ path: 'owner_id', code: 'invalid_owner', message: 'Esa persona no puede recibir contactos' }]);
    return requested;
  }

  /** Dos altas simultáneas del mismo número: gana una y la otra choca con el índice único (la BD es la última palabra). */
  private phoneRace(e: unknown, phones: readonly string[]): unknown {
    const cause = (e as { cause?: { code?: string; constraint?: string } } | null)?.cause;
    if (cause?.code === '23505' && cause.constraint === 'contact_phones_org_e164_uq') {
      return new AppError(409, 'PHONE_TAKEN', 'Ese teléfono ya está registrado en otro contacto', phones.map((_, i) => ({ path: `phones.${i}`, code: 'duplicate', message: 'Ya existe un contacto con este teléfono' })));
    }
    return e;
  }

  private async assertPhonesFree(tx: TenantTx, e164s: readonly string[], exceptContactId?: string): Promise<void> {
    const taken = await this.repo.takenPhones(tx, e164s, exceptContactId);
    if (taken.size === 0) return;
    throw new AppError(409, 'PHONE_TAKEN', 'Ese teléfono ya está registrado en otro contacto', e164s.flatMap((p, i) => (taken.has(p) ? [{ path: `phones.${i}`, code: 'duplicate', message: 'Ya existe un contacto con este teléfono' }] : [])));
  }

  /** Deja EXACTAMENTE `desired` como teléfonos vigentes (el primero, principal) sin chocar con el índice de «un solo principal». */
  private async replacePhones(tx: TenantTx, contactId: string, current: readonly PhoneRow[], desired: readonly string[]): Promise<void> {
    const now = new Date();
    const keep = new Set(desired);
    await tx.update(contactPhones).set({ isPrimary: false }).where(and(eq(contactPhones.contactId, contactId), isNull(contactPhones.deletedAt), eq(contactPhones.isPrimary, true)));
    for (const p of current) {
      if (!keep.has(p.e164)) await tx.update(contactPhones).set({ deletedAt: now }).where(and(eq(contactPhones.contactId, contactId), eq(contactPhones.e164, p.e164), isNull(contactPhones.deletedAt)));
    }
    const have = new Set(current.map((p) => p.e164));
    const fresh = desired.filter((p) => !have.has(p));
    if (fresh.length > 0) await tx.insert(contactPhones).values(fresh.map((e164) => ({ contactId, e164, isPrimary: false })));
    if (desired[0]) await tx.update(contactPhones).set({ isPrimary: true }).where(and(eq(contactPhones.contactId, contactId), eq(contactPhones.e164, desired[0]), isNull(contactPhones.deletedAt)));
  }

  private async views(rows: readonly ContactRow[], phones: Map<string, PhoneRow[]>, x: Extras): Promise<ContactView[]> {
    const labels = await this.members.labels(rows.flatMap((r) => (r.ownerId ? [r.ownerId] : [])));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      phones: (phones.get(r.id) ?? []).map((p) => ({ e164: p.e164, primary: p.isPrimary })),
      owner: r.ownerId ? (labels.get(r.ownerId) ?? { id: r.ownerId, name: 'Persona desconocida' }) : null,
      source: r.source,
      consent: asConsent(r.consent),
      consent_updated_at: r.consentUpdatedAt ? iso(r.consentUpdatedAt) : null,
      custom_fields: x.custom.get(r.id) ?? {},
      tags: x.tags.get(r.id) ?? [],
      companies: x.companies.get(r.id) ?? [],
      attribution: attributionOf(r, x.capi.get(r.id)),
      channel: asChannel(r.channel),
      follow_up: x.followUps.get(r.id) ?? null,
      qualification: x.qualified.get(r.id) ?? null,
      created_at: iso(r.createdAt),
      updated_at: iso(r.updatedAt),
    }));
  }
}
