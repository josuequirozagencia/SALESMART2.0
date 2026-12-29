import { Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { automations, contacts, customFieldDefinitions, customFieldValues, formFields, forms, type TenantTx } from '../../db';
import type { ValueColumns } from './field-types';

export type DefinitionRow = typeof customFieldDefinitions.$inferSelect;
export type DefinitionInsert = typeof customFieldDefinitions.$inferInsert;
export type ValueRow = typeof customFieldValues.$inferSelect;

/** Dónde está en uso un campo: contactos con dato, y formularios y automatizaciones que impedirían eliminarlo. */
export interface FieldUsage {
  contacts: number;
  forms: Array<{ id: string; name: string }>;
  automations: Array<{ id: string; name: string }>;
}

/** ¿Algún texto de la estructura usa `{{contact.<key>}}`? (`key` es una variable validada: solo `[a-z0-9_]`). No se importa `quick-replies`: crearía un ciclo de módulos. */
const mentions = (value: unknown, key: string): boolean => {
  if (typeof value === 'string') return new RegExp(`\\{\\{\\s*contact\\.${key}\\s*\\}\\}`, 'i').test(value);
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value).some((v) => mentions(v, key));
};

/** Consultas de campos personalizados. TODAS reciben la transacción del llamador (`withTenant`): sin TenantContext no hay conexión ni filas. */
@Injectable()
export class CustomFieldsRepository {
  /** Serializa los cambios de definiciones de una entidad en la organización activa (tope de campos y posiciones sin choques). Se libera al terminar la transacción. */
  async lockEntity(tx: TenantTx, entity: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${`custom_fields:${entity}`}::text || ':' || app_org()::text), 0))`);
  }

  list(tx: TenantTx, entity: string, includeArchived: boolean): Promise<DefinitionRow[]> {
    // Los eliminados no se listan nunca: ni siquiera con los archivados
    const alive = and(eq(customFieldDefinitions.entity, entity), isNull(customFieldDefinitions.deletedAt));
    const where = includeArchived ? alive : and(alive, isNull(customFieldDefinitions.archivedAt));
    return tx.select().from(customFieldDefinitions).where(where).orderBy(asc(customFieldDefinitions.position), asc(customFieldDefinitions.id));
  }

  async byId(tx: TenantTx, id: string, lock = false): Promise<DefinitionRow | undefined> {
    const q = tx.select().from(customFieldDefinitions).where(and(eq(customFieldDefinitions.id, id), isNull(customFieldDefinitions.deletedAt)));
    const [row] = await (lock ? q.for('update') : q).limit(1);
    return row;
  }

  /** Por variable, incluidos los archivados y los eliminados (la variable queda reservada para siempre). */
  async byKey(tx: TenantTx, entity: string, varKey: string): Promise<DefinitionRow | undefined> {
    const [row] = await tx.select().from(customFieldDefinitions).where(and(eq(customFieldDefinitions.entity, entity), eq(customFieldDefinitions.varKey, varKey))).limit(1);
    return row;
  }

  async countActive(tx: TenantTx, entity: string): Promise<number> {
    const [r] = await tx.select({ n: sql<number>`count(*)::int` }).from(customFieldDefinitions).where(and(eq(customFieldDefinitions.entity, entity), isNull(customFieldDefinitions.archivedAt)));
    return r?.n ?? 0;
  }

  async nextPosition(tx: TenantTx, entity: string): Promise<number> {
    const [r] = await tx.select({ m: sql<number | null>`max(${customFieldDefinitions.position})` }).from(customFieldDefinitions).where(eq(customFieldDefinitions.entity, entity));
    return r?.m === null || r?.m === undefined ? 0 : r.m + 1;
  }

  async insert(tx: TenantTx, values: DefinitionInsert): Promise<DefinitionRow> {
    const [row] = await tx.insert(customFieldDefinitions).values(values).returning();
    return row!;
  }

  async update(tx: TenantTx, id: string, set: Partial<DefinitionInsert>): Promise<DefinitionRow> {
    const [row] = await tx.update(customFieldDefinitions).set({ ...set, updatedAt: new Date() }).where(eq(customFieldDefinitions.id, id)).returning();
    return row!;
  }

  /** Las automatizaciones cuentan si el campo las dispara, está en una condición, lo cambia una acción o lo escribe un texto; los formularios, si guardan en él. Lo borrado no cuenta. */
  async usage(tx: TenantTx, def: DefinitionRow): Promise<FieldUsage> {
    const [n] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(customFieldValues)
      .innerJoin(contacts, and(eq(contacts.organizationId, customFieldValues.organizationId), eq(contacts.id, customFieldValues.entityId)))
      .where(
        and(
          eq(customFieldValues.definitionId, def.id),
          isNull(contacts.deletedAt),
          sql`num_nonnulls(${customFieldValues.valueText}, ${customFieldValues.valueNumber}, ${customFieldValues.valueBool}, ${customFieldValues.valueDate}, ${customFieldValues.valueDatetime}, ${customFieldValues.valueJson}) > 0`,
        ),
      );
    if (def.entity !== 'contact') return { contacts: n?.n ?? 0, forms: [], automations: [] };

    const inForms = await tx
      .selectDistinct({ id: forms.id, name: forms.name })
      .from(formFields)
      .innerJoin(forms, and(eq(forms.organizationId, formFields.organizationId), eq(forms.id, formFields.formId)))
      .where(and(eq(formFields.mapsTo, `custom:${def.varKey}`), isNull(forms.deletedAt)))
      .orderBy(asc(forms.name));

    const rules = await tx
      .select({ id: automations.id, name: automations.name, triggerType: automations.triggerType, triggerFilter: automations.triggerFilter, conditions: automations.conditions, actions: automations.actions })
      .from(automations)
      .where(isNull(automations.deletedAt))
      .orderBy(asc(automations.name));
    const inRules = rules.filter(
      (r) =>
        (r.triggerType === 'field_changed' && r.triggerFilter['field'] === def.varKey) ||
        r.conditions.some((c) => c['field'] === `custom:${def.varKey}`) ||
        r.actions.some((a) => (a['type'] === 'set_field' && a['field'] === def.varKey) || mentions(a, def.varKey)),
    );
    return { contacts: n?.n ?? 0, forms: inForms, automations: inRules.map((r) => ({ id: r.id, name: r.name })) };
  }

  /** Valores de varias entidades para ciertas definiciones. */
  valuesOf(tx: TenantTx, entity: string, entityIds: readonly string[], definitionIds: readonly string[]): Promise<ValueRow[]> {
    if (entityIds.length === 0 || definitionIds.length === 0) return Promise.resolve([]);
    return tx
      .select()
      .from(customFieldValues)
      .where(and(eq(customFieldValues.entity, entity), inArray(customFieldValues.entityId, [...entityIds]), inArray(customFieldValues.definitionId, [...definitionIds])));
  }

  /** Inserta o reemplaza el valor de (entidad, id, definición): todas las columnas se reescriben, así queda UNA sola con valor. */
  async upsertValue(tx: TenantTx, key: { entity: string; entityId: string; definitionId: string }, cols: ValueColumns, userId: string | null): Promise<void> {
    const now = new Date();
    await tx
      .insert(customFieldValues)
      .values({ ...key, ...cols, updatedBy: userId })
      .onConflictDoUpdate({
        target: [customFieldValues.organizationId, customFieldValues.entity, customFieldValues.entityId, customFieldValues.definitionId],
        set: { ...cols, updatedBy: userId, updatedAt: now },
      });
  }
}
