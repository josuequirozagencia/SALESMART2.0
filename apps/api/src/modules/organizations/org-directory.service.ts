import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { Database, organizations, plans, trialConfig } from '../../db';
import { normalizeFeatures, type PlanFeatureKey } from './plan-features';
import { operatingOrg } from './operating';
import { TenantContext } from '../../tenant';
import { OrgMembersService } from './org-members.service';

export interface OrgDirectory {
  readonly timeZone: string;
  /** Personas que pueden recibir trabajo hoy. */
  readonly assignable: ReadonlySet<string>;
  /** Nombre de la empresa (`{{empresa}}` en los mensajes automáticos). */
  readonly orgName?: string;
  /** Nombre de cada persona asignable que lo tiene (`{{asesor}}`). Sin correos: esto puede acabar en un mensaje al cliente. */
  readonly names?: ReadonlyMap<string, string>;
}

const CACHE_MS = 30_000;
const FALLBACK_ZONE = 'UTC';

/**
 * Lo que el reparto de conversaciones necesita de la IDENTIDAD de la empresa del contexto: su zona horaria y quiénes pueden recibir trabajo (M5.3). Se lee ANTES de
 * abrir la transacción de negocio (las tablas de identidad no se pueden tocar dentro de ella) y se guarda 30 s por empresa: la tarea que procesa los avisos lo pide
 * en cada pasada. Quien revocó su membresía puede recibir una conversación hasta 30 s después, como máximo.
 */
@Injectable()
export class OrgDirectoryService {
  private readonly cache = new Map<string, { at: number; value: OrgDirectory }>();
  private readonly welcome = new Map<string, { at: number; value: number }>();
  private readonly zones = new Map<string, { at: number; value: string }>();

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
  ) {}

  /** La organización sale SIEMPRE del TenantContext. `fresh` ignora lo guardado (acciones de una persona, no de la tarea periódica). */
  async current(opts: { fresh?: boolean; now?: number } = {}): Promise<OrgDirectory> {
    const org = TenantContext.current().organizationId;
    const now = opts.now ?? Date.now();
    const hit = this.cache.get(org);
    if (!opts.fresh && hit && now - hit.at < CACHE_MS) return hit.value;
    const [row] = await this.db.withIdentity((tx) => tx.select({ timezone: organizations.timezone, name: organizations.name }).from(organizations).where(eq(organizations.id, org)).limit(1));
    const people = await this.members.assignable();
    const value: OrgDirectory = { timeZone: row?.timezone || FALLBACK_ZONE, assignable: new Set(people.map((p) => p.id)), orgName: row?.name ?? '', names: new Map(people.filter((p) => !p.name.includes('@')).map((p) => [p.id, p.name])) };
    this.cache.set(org, { at: now, value });
    return value;
  }

  /**
   * Solo la zona horaria de la empresa del contexto (más liviana que `current`: no consulta a las personas asignables). Para los filtros por fecha de Contactos (los límites de cada día son los de la
   * EMPRESA). Se lee ANTES de abrir la transacción de negocio y se guarda 30 s.
   */
  async timeZone(opts: { now?: number } = {}): Promise<string> {
    const org = TenantContext.current().organizationId;
    const now = opts.now ?? Date.now();
    const hit = this.zones.get(org);
    if (hit && now - hit.at < CACHE_MS) return hit.value;
    const [row] = await this.db.withIdentity((tx) => tx.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, org)).limit(1));
    const value = row?.timezone || FALLBACK_ZONE;
    this.zones.set(org, { at: now, value });
    return value;
  }

  /**
   * ¿El plan de la empresa del contexto enciende esta función? (v17, ADR-72 #10: la primera función de plan que el servidor EXIGE). Una empresa sin plan asignado está en su prueba gratis y la
   * prueba da acceso a todo. Se lee ANTES de abrir la transacción de negocio (es identidad).
   */
  async featureEnabled(key: PlanFeatureKey): Promise<boolean> {
    const org = TenantContext.current().organizationId;
    const [row] = await this.db.withIdentity((tx) =>
      tx.select({ planId: organizations.planId, features: plans.features }).from(organizations).leftJoin(plans, eq(plans.id, organizations.planId)).where(eq(organizations.id, org)).limit(1),
    );
    if (!row?.planId) return true;
    return normalizeFeatures(row.features)[key];
  }

  /** El plan asignado a la empresa del contexto (o null: está en su prueba). Para «Plan y pagos» (ADR-102). Se lee ANTES de la transacción de negocio. */
  async currentPlan(): Promise<{ id: string; name: string } | null> {
    const org = TenantContext.current().organizationId;
    const [row] = await this.db.withIdentity((tx) => tx.select({ id: plans.id, name: plans.name }).from(organizations).innerJoin(plans, eq(plans.id, organizations.planId)).where(eq(organizations.id, org)).limit(1));
    return row ?? null;
  }

  /** El nombre de la empresa del contexto, para las variables de las respuestas rápidas (`{{empresa}}`). Se lee ANTES de la transacción de negocio. */
  async organizationName(): Promise<string> {
    const org = TenantContext.current().organizationId;
    const [row] = await this.db.withIdentity((tx) => tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, org)).limit(1));
    return row?.name ?? '';
  }

  /** Moneda de la empresa del contexto (ISO 4217). Se lee ANTES de la transacción de negocio. */
  async currency(): Promise<string> {
    const org = TenantContext.current().organizationId;
    const [row] = await this.db.withIdentity((tx) => tx.select({ currency: organizations.currency }).from(organizations).where(eq(organizations.id, org)).limit(1));
    return row?.currency ?? 'USD';
  }

  /** Tope de espacio de la biblioteca de archivos de la empresa del contexto, en bytes (V21, ADR-75). Se lee ANTES de la transacción de negocio y SIN caché: es lo que decide si una subida cabe. */
  async storageQuotaBytes(): Promise<number> {
    const org = TenantContext.current().organizationId;
    const [row] = await this.db.withIdentity((tx) => tx.select({ quota: organizations.storageQuotaBytes }).from(organizations).where(eq(organizations.id, org)).limit(1));
    return row?.quota ?? 1_073_741_824;
  }

  /** El cupo incluido de una empresa concreta (para el Súper Admin, que lo consulta desde el contexto de plataforma). */
  async storageQuotaBytesOf(organizationId: string): Promise<number> {
    const [row] = await this.db.withIdentity((tx) => tx.select({ quota: organizations.storageQuotaBytes }).from(organizations).where(eq(organizations.id, organizationId)).limit(1));
    return row?.quota ?? 1_073_741_824;
  }

  /** Cuántas cuentas de Facebook, Instagram y WhatsApp puede tener conectadas por Zernio la empresa del contexto (ADR-82 #11). Se lee ANTES de la transacción de negocio y sin caché. */
  async socialAccountLimit(): Promise<number> {
    const org = TenantContext.current().organizationId;
    const [row] = await this.db.withIdentity((tx) => tx.select({ limit: organizations.socialAccountLimit }).from(organizations).where(eq(organizations.id, org)).limit(1));
    return row?.limit ?? 3;
  }

  /** Cambia la moneda de la empresa del contexto (la regla de cuándo se puede la aplica ventas). */
  async setCurrency(currency: string): Promise<void> {
    const org = TenantContext.current().organizationId;
    await this.db.withIdentity((tx) => tx.update(organizations).set({ currency, updatedAt: new Date() }).where(eq(organizations.id, org)));
  }

  /**
   * Créditos IA de bienvenida de la empresa del contexto (M8.1): los de `trial_config.welcome_credits` si es una empresa CLIENTE; 0 para agencias y la plataforma. Se lee ANTES de la transacción
   * de negocio (el monedero se crea la primera vez que se usa) y se guarda 60 s por empresa.
   */
  async welcomeCredits(now = Date.now()): Promise<number> {
    const org = TenantContext.current().organizationId;
    const hit = this.welcome.get(org);
    if (hit && now - hit.at < 60_000) return hit.value;
    const value = await this.db.withIdentity(async (tx) => {
      const [o] = await tx.select({ kind: organizations.kind }).from(organizations).where(eq(organizations.id, org)).limit(1);
      if (o?.kind !== 'client') return 0;
      const [c] = await tx.select({ credits: trialConfig.welcomeCredits }).from(trialConfig).limit(1);
      return c?.credits ?? 0;
    });
    this.welcome.set(org, { at: now, value });
    return value;
  }

  /** ¿Existe esa organización y es una empresa CLIENTE? (la Súper Admin consulta o regala créditos a empresas ajenas al contexto). */
  async isClient(organizationId: string): Promise<boolean> {
    const [o] = await this.db.withIdentity((tx) => tx.select({ kind: organizations.kind }).from(organizations).where(eq(organizations.id, organizationId)).limit(1));
    return o?.kind === 'client';
  }

  /** ¿La empresa está operando (activa y no eliminada)? Las puertas públicas lo usan para ignorar lo que llega a una empresa detenida (ADR-59 #5). */
  async isOperating(organizationId: string): Promise<boolean> {
    const [o] = await this.db.withIdentity((tx) => tx.select({ id: organizations.id }).from(organizations).where(and(eq(organizations.id, organizationId), operatingOrg())).limit(1));
    return o !== undefined;
  }

  /**
   * Las empresas CLIENTE que están operando (para las tareas que recorren a todas, como el procesamiento de documentos). Una empresa suspendida o eliminada (ADR-59 #4) NO sale: así se detienen de golpe
   * todas las tareas periódicas que usan esta lista (y las otras tres enumeraciones, que aplican el mismo filtro con `operatingOrg`).
   */
  async clientOrganizationIds(): Promise<string[]> {
    const rows = await this.db.withIdentity((tx) => tx.select({ id: organizations.id }).from(organizations).where(and(eq(organizations.kind, 'client'), operatingOrg())));
    return rows.map((r) => r.id);
  }

  invalidate(): void {
    this.welcome.clear();
    this.cache.clear();
  }
}
