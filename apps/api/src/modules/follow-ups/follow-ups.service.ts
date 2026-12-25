import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import { agentChannels, agentFollowUpChains, agentFollowUpFiles, agentFollowUpRuns, agentFollowUps, agentFollowUpSteps, agentFollowUpStepTemplates, automations, channelAccounts, Database, messageTemplates, pipelines, pipelineStages } from '../../db';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { AgentsService } from '../ai';
import { writeAudit } from '../audit';
import { AttachmentsService, baseMime, MAX_BYTES, outboundKind } from '../attachments';
import { networkOf } from '../conversations';
import { CustomValuesService } from '../custom-fields';
import { availableVariables, unknownAutomaticVariables } from '../message-variables';
import { TemplatesService } from '../templates';
import { cumulativeMinutes, FILES_GHL_MESSAGE, FILES_OUTSIDE_WINDOW_MESSAGE, insideOfficialWindow, MAX_FILES_PER_STEP, OWN_VARIABLES, SCENARIO, STAGE_SCENARIO, stageKey, supportsStepTemplate } from './follow-up-rules';
import type { FollowUpFileView, FollowUpStageRow, FollowUpStepTemplateView, FollowUpsView, FollowUpTemplateChannel, SetFollowUpsDto } from './follow-ups.dto';

type StepTemplateRow = { stepPosition: number; channelAccountId: string; templateId: string; params: Record<string, string>; backupTemplateId: string | null; backupParams: Record<string, string> };
type Tx = Parameters<Parameters<Database['withTenant']>[0]>[0];

/** Archivos de seguimiento que una secuencia puede tener a la vez (5 pasos × 3 archivos). */
const MAX_FILES_PER_AGENT = 15;

const KIND_LABEL: Record<string, string> = { image: 'La imagen', video: 'El video', audio: 'El audio', document: 'El documento' };

/**
 * La configuración de los seguimientos de un agente (v11 S5, ADR-68): GET y PUT de la secuencia completa del escenario «El contacto dejó de responder». Solo el administrador (`agents.manage`).
 * El servidor valida todo (la pantalla es ayuda): pasos de 1 a 5 en orden, textos con solo las variables permitidas y automatizaciones que existan, estén activas y sean de la empresa.
 * Guardar apagado o con cero pasos es válido; lo que ya estaba programado se cancela solo (el motor lo comprueba antes de cada envío: «el escenario se deshabilitó» o «el paso ya no existe»).
 *
 * v15: los pasos de texto fijo pueden llevar hasta 3 archivos. Se suben aparte (`uploadFile`, con las mismas reglas de tipo REAL, tamaño y antivirus que los adjuntos de conversación), se asignan a un paso
 * al guardar la secuencia (`file_ids`) y se validan contra los canales del agente: GoHighLevel no admite archivos y, por WhatsApp oficial, un paso que cae pasadas 24 h de espera acumulada solo podría
 * enviar una plantilla. Un archivo quitado o sin asignar vence y la tarea borra el objeto del almacenamiento.
 */
@Injectable()
export class FollowUpsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AgentsService) private readonly agents: AgentsService,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
  ) {}

  async get(agentId: string, stageId: string | null = null): Promise<FollowUpsView> {
    await this.agents.runtimeSettings(agentId); // 404 uniforme si no existe o es de otra empresa
    const storageOk = await this.files.available();
    return this.db.withTenant(async (tx) => {
      if (stageId) await this.stage(tx, stageId);
      return this.view(tx, agentId, storageOk, stageId);
    });
  }

  /** ADR-99: las etapas de los pipelines y qué secuencia tiene este agente en cada una. */
  async stages(agentId: string): Promise<FollowUpStageRow[]> {
    await this.agents.runtimeSettings(agentId);
    return this.db.withTenant(async (tx) => {
      const rows = await tx
        .select({ pipelineId: pipelines.id, pipelineName: pipelines.name, stageId: pipelineStages.id, stageName: pipelineStages.name })
        .from(pipelineStages)
        .innerJoin(pipelines, and(eq(pipelines.id, pipelineStages.pipelineId), eq(pipelines.organizationId, pipelineStages.organizationId)))
        .where(and(isNull(pipelineStages.deletedAt), isNull(pipelines.deletedAt)))
        .orderBy(asc(pipelines.name), asc(pipelineStages.position), asc(pipelineStages.id));
      const rules = await tx
        .select({ stageId: agentFollowUps.stageId, enabled: agentFollowUps.enabled, steps: sql<number>`(SELECT count(*)::int FROM agent_follow_up_steps s WHERE s.organization_id = agent_follow_ups.organization_id AND s.follow_up_id = agent_follow_ups.id)` })
        .from(agentFollowUps)
        .where(and(eq(agentFollowUps.agentId, agentId), isNotNull(agentFollowUps.stageId)));
      return rows.map((r) => {
        const rule = rules.find((x) => x.stageId === r.stageId);
        return { pipeline_id: r.pipelineId, pipeline_name: r.pipelineName, stage_id: r.stageId, stage_name: r.stageName, rule: rule && rule.steps > 0 ? { enabled: rule.enabled, steps: rule.steps } : null };
      });
    });
  }

  /** La etapa vigente de la empresa (404 si no existe, está borrada o es de otra). */
  private async stage(tx: Tx, stageId: string): Promise<{ id: string; name: string }> {
    const [row] = await tx.select({ id: pipelineStages.id, name: pipelineStages.name }).from(pipelineStages).where(and(eq(pipelineStages.id, stageId), isNull(pipelineStages.deletedAt))).limit(1);
    if (!row) throw new NotFoundError();
    return row;
  }

  /** La fila de la secuencia del agente (la general o la de una etapa). */
  private own(agentId: string, stageId: string | null) {
    return and(eq(agentFollowUps.agentId, agentId), stageId ? eq(agentFollowUps.stageId, stageId) : eq(agentFollowUps.scenario, SCENARIO));
  }

  async set(agentId: string, input: SetFollowUpsDto, stageId: string | null = null): Promise<FollowUpsView> {
    await this.agents.runtimeSettings(agentId);
    const userId = TenantContext.current().userId ?? null;
    const storageOk = await this.files.available();
    return this.db.withTenant(async (tx) => {
      if (stageId) await this.stage(tx, stageId);
      const custom = await this.customKeys(tx);
      this.validateTexts(input, custom);
      const ids = [...new Set(input.steps.map((s) => s.start_automation_id).filter((x): x is string => !!x))];
      if (ids.length > 0) {
        const ok = await tx.select({ id: automations.id }).from(automations).where(and(inArray(automations.id, ids), isNull(automations.deletedAt)));
        if (ok.length !== ids.length) throw new ValidationError([{ path: 'steps', code: 'automation_not_found', message: 'Alguna de las automatizaciones elegidas no existe' }]);
      }
      const before = await this.view(tx, agentId, storageOk, stageId);
      const chosen = stageId
        ? input.include_attended === undefined ? {} : { includeAttended: input.include_attended }
        : input.auto_start === undefined ? {} : { autoStart: input.auto_start };
      const followUpId = await this.upsert(tx, agentId, stageId, { enabled: input.enabled, ...chosen, updatedBy: userId, updatedAt: new Date() });
      const assignments = await this.validateFiles(tx, agentId, followUpId, input);
      const stepTemplates = await this.validateTemplates(tx, agentId, input, custom);
      await tx.delete(agentFollowUpStepTemplates).where(eq(agentFollowUpStepTemplates.followUpId, followUpId));
      await tx.delete(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, followUpId));
      if (input.steps.length > 0) {
        await tx.insert(agentFollowUpSteps).values(
          input.steps.map((s, i) => ({ followUpId, position: i + 1, delayMinutes: s.delay_minutes, mode: s.mode, fixedText: s.mode === 'fixed_text' ? (s.fixed_text ?? null) : null, startAutomationId: s.start_automation_id ?? null })),
        );
      }
      if (stepTemplates.length > 0) await tx.insert(agentFollowUpStepTemplates).values(stepTemplates.map((t) => ({ followUpId, ...t })));
      await this.applyAssignments(tx, followUpId, assignments);
      const after = await this.view(tx, agentId, storageOk, stageId);
      const shape = (v: FollowUpsView) => ({ stage_id: v.stage?.id ?? null, include_attended: v.include_attended, enabled: v.enabled, auto_start: v.auto_start, steps: v.steps.map((s) => ({ delay_minutes: s.delay_minutes, mode: s.mode, has_text: s.fixed_text !== null, automation: s.start_automation_id, files: s.files.map((f) => `${f.kind}:${f.size_bytes}`), templates: s.templates.map((t) => `${t.channel_id}:${t.template_id}${t.backup ? `+${t.backup.template_id}` : ''}`).sort() })) });
      if (JSON.stringify(shape(before)) !== JSON.stringify(shape(after))) await writeAudit(tx, { entityType: 'agent', entityId: agentId, field: 'follow_ups', oldValue: shape(before), newValue: shape(after), source: 'manual' }); // el texto y el contenido no van a la auditoría
      return after;
    });
  }

  /** Crea o actualiza la secuencia (única por agente y llave: la general o la de cada etapa) y devuelve su id. */
  private async upsert(tx: Tx, agentId: string, stageId: string | null, set: Partial<typeof agentFollowUps.$inferInsert>): Promise<string> {
    const [row] = await tx
      .insert(agentFollowUps)
      .values({ agentId, scenario: stageId ? stageKey(stageId) : SCENARIO, stageId, ...set })
      .onConflictDoUpdate({ target: [agentFollowUps.organizationId, agentFollowUps.agentId, agentFollowUps.scenario], set })
      .returning({ id: agentFollowUps.id });
    return row!.id;
  }

  // ------------------------------------------------------------------ archivos de los pasos (v15)

  /**
   * Sube un archivo para un paso. Mismas reglas que un adjunto de conversación (tipo declarado, tamaño, contenido REAL, antivirus; un audio grabado por el navegador se convierte a OGG/Opus) más las del
   * canal: GoHighLevel no admite archivos. Queda «sin asignar» hasta guardar la secuencia con su `file_ids` (si no, vence a las 24 h). 413/415/422/503 como en la conversación.
   */
  async uploadFile(agentId: string, file: { bytes: Buffer; contentType: string | undefined; filename: string | null }, stageId: string | null = null): Promise<FollowUpFileView> {
    await this.agents.runtimeSettings(agentId);
    const userId = TenantContext.current().userId ?? null;
    const organizationId = TenantContext.current().organizationId;
    // El tamaño se dice con el número real y el máximo del tipo, antes de revisar nada más
    const declared = outboundKind(baseMime(file.contentType));
    if (declared && file.bytes.length > MAX_BYTES[declared]) {
      const mb = (n: number): string => (n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1).replace('.0', '');
      throw new AppError(413, 'ATTACHMENT_TOO_LARGE', `${KIND_LABEL[declared] ?? 'El archivo'} pesa ${mb(file.bytes.length)} MB; WhatsApp permite hasta ${Math.floor(MAX_BYTES[declared] / (1024 * 1024))} MB`);
    }
    // Primero lo barato: que el agente exista, no atienda GoHighLevel y no esté lleno (no se gasta almacenamiento ni antivirus en algo que no se podría usar)
    const followUpId = await this.db.withTenant(async (tx) => {
      if (stageId) await this.stage(tx, stageId);
      const channels = await this.channelsOf(tx, agentId);
      if (channels.ghl) throw new ConflictError('FOLLOW_UP_FILES_GHL', FILES_GHL_MESSAGE);
      const [existing] = await tx.select({ id: agentFollowUps.id }).from(agentFollowUps).where(this.own(agentId, stageId)).limit(1);
      const id = existing?.id ?? (await this.upsert(tx, agentId, stageId, { updatedBy: userId }));
      const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(agentFollowUpFiles).where(and(eq(agentFollowUpFiles.followUpId, id), eq(agentFollowUpFiles.state, 'ready')));
      if ((n?.n ?? 0) >= MAX_FILES_PER_AGENT) throw new ConflictError('FOLLOW_UP_FILES_LIMIT', `Un agente puede tener hasta ${MAX_FILES_PER_AGENT} archivos en sus seguimientos: quita alguno`);
      return id;
    });
    const prepared = await this.files.prepareUpload(file.bytes, file.contentType, file.filename);
    if (prepared.kind === 'sticker') throw new AppError(415, 'ATTACHMENT_UNSUPPORTED_TYPE', 'Un seguimiento puede llevar imágenes, documentos, videos o audios');
    const id = uuidv7();
    const stored = await this.files.scanAndStore(organizationId, id, prepared, `follow-ups/${followUpId}`);
    try {
      const view = await this.db.withTenant(async (tx) => {
        const [row] = await tx
          .insert(agentFollowUpFiles)
          .values({ id, followUpId, kind: prepared.kind, mimeType: prepared.mime, filename: prepared.filename, sizeBytes: prepared.bytes.length, storageKey: stored.key, checksum: prepared.checksum, scanStatus: stored.scanStatus, createdBy: userId })
          .returning();
        await writeAudit(tx, { entityType: 'agent', entityId: agentId, field: 'follow_up_file_added', oldValue: null, newValue: { kind: prepared.kind, size_bytes: prepared.bytes.length, name: prepared.filename }, source: 'manual' });
        return fileView(row!);
      });
      return view;
    } catch (e) {
      await this.files.remove(stored.key); // si no se pudo anotar, no queda suelto en el almacenamiento
      throw e;
    }
  }

  /** Quita un archivo: queda vencido (la tarea borra el objeto del almacenamiento) y sale de su paso. 404 si no es de este agente. Lo ya enviado a clientes no se toca (cada envío tiene su propia copia). */
  async removeFile(agentId: string, fileId: string): Promise<FollowUpsView> {
    await this.agents.runtimeSettings(agentId);
    const storageOk = await this.files.available();
    return this.db.withTenant(async (tx) => {
      const [f] = await tx
        .select({ id: agentFollowUpFiles.id, stageId: agentFollowUps.stageId, kind: agentFollowUpFiles.kind, size: agentFollowUpFiles.sizeBytes, name: agentFollowUpFiles.filename })
        .from(agentFollowUpFiles)
        .innerJoin(agentFollowUps, and(eq(agentFollowUps.id, agentFollowUpFiles.followUpId), eq(agentFollowUps.organizationId, agentFollowUpFiles.organizationId)))
        .where(and(eq(agentFollowUpFiles.id, fileId), eq(agentFollowUps.agentId, agentId), eq(agentFollowUpFiles.state, 'ready')))
        .limit(1);
      if (!f) throw new NotFoundError();
      await tx.update(agentFollowUpFiles).set({ state: 'expired', stepPosition: null, updatedAt: new Date() }).where(eq(agentFollowUpFiles.id, fileId));
      await writeAudit(tx, { entityType: 'agent', entityId: agentId, field: 'follow_up_file_removed', oldValue: { kind: f.kind, size_bytes: f.size, name: f.name }, newValue: null, source: 'manual' });
      return this.view(tx, agentId, storageOk, f.stageId);
    });
  }

  /** Una URL firmada de pocos minutos para PREVISUALIZAR el archivo (miniatura o descarga). 404 si no es de este agente o ya no existe. */
  async fileUrl(agentId: string, fileId: string): Promise<{ url: string; expires_at: string; kind: string; mime_type: string; filename: string }> {
    await this.agents.runtimeSettings(agentId);
    const f = await this.db.withTenant(async (tx) => {
      const [row] = await tx
        .select({ key: agentFollowUpFiles.storageKey, kind: agentFollowUpFiles.kind, mime: agentFollowUpFiles.mimeType, name: agentFollowUpFiles.filename })
        .from(agentFollowUpFiles)
        .innerJoin(agentFollowUps, and(eq(agentFollowUps.id, agentFollowUpFiles.followUpId), eq(agentFollowUps.organizationId, agentFollowUpFiles.organizationId)))
        .where(and(eq(agentFollowUpFiles.id, fileId), eq(agentFollowUps.agentId, agentId), eq(agentFollowUpFiles.state, 'ready')))
        .limit(1);
      return row ?? null;
    });
    if (!f || !f.key) throw new NotFoundError();
    const signed = await this.files.signedUrl(f.key, f.kind as 'image', f.mime, f.name);
    return { url: signed.url, expires_at: signed.expiresAt.toISOString(), kind: f.kind, mime_type: f.mime, filename: f.name };
  }

  // ------------------------------------------------------------------ validación

  /**
   * Valida los archivos que cada paso pide (`file_ids`) contra lo subido y contra los canales del agente, y devuelve a qué paso y en qué orden quedan. Reglas: solo pasos de texto fijo, hasta 3 por paso,
   * cada archivo en un solo paso y de ESTE agente y sin vencer; GoHighLevel no admite archivos; por WhatsApp oficial un paso con espera acumulada de 24 h o más solo podría enviar una plantilla.
   */
  private async validateFiles(tx: Tx, agentId: string, followUpId: string, input: SetFollowUpsDto): Promise<Map<string, { position: number; order: number }>> {
    const out = new Map<string, { position: number; order: number }>();
    const wanted = input.steps.flatMap((s) => s.file_ids ?? []);
    if (wanted.length === 0) return out;
    if (new Set(wanted).size !== wanted.length) throw new ValidationError([{ path: 'steps', code: 'file_repeated', message: 'Un archivo solo puede estar en un paso' }]);
    const rows = await tx.select({ id: agentFollowUpFiles.id }).from(agentFollowUpFiles).where(and(eq(agentFollowUpFiles.followUpId, followUpId), eq(agentFollowUpFiles.state, 'ready'), inArray(agentFollowUpFiles.id, wanted)));
    if (rows.length !== wanted.length) throw new ValidationError([{ path: 'steps', code: 'file_not_found', message: 'Alguno de los archivos ya no existe o venció: súbelo de nuevo' }]);
    const channels = await this.channelsOf(tx, agentId);
    if (channels.ghl) throw new ConflictError('FOLLOW_UP_FILES_GHL', FILES_GHL_MESSAGE);
    const cumulative = cumulativeMinutes(input.steps.map((s) => s.delay_minutes));
    input.steps.forEach((s, i) => {
      const ids = s.file_ids ?? [];
      if (ids.length === 0) return;
      if (s.mode !== 'fixed_text') throw new ValidationError([{ path: `steps.${i}.file_ids`, code: 'files_need_fixed_text', message: 'Solo los pasos con texto fijo pueden llevar archivos (la IA no elige archivos)' }]);
      if (ids.length > MAX_FILES_PER_STEP) throw new ValidationError([{ path: `steps.${i}.file_ids`, code: 'too_many_files', message: `Un paso lleva hasta ${MAX_FILES_PER_STEP} archivos` }]);
      if (channels.official && !insideOfficialWindow(cumulative[i]!)) throw new ConflictError('FOLLOW_UP_FILES_OUTSIDE_WINDOW', FILES_OUTSIDE_WINDOW_MESSAGE);
      ids.forEach((id, k) => out.set(id, { position: i + 1, order: k }));
    });
    return out;
  }

  /** Asigna cada archivo a su paso y orden. Lo que estaba en un paso y ya no está en ninguno vence (la tarea borra el objeto); lo recién subido sin asignar espera 24 h por si se asigna en otro guardado. */
  private async applyAssignments(tx: Tx, followUpId: string, assignments: Map<string, { position: number; order: number }>): Promise<void> {
    const now = new Date();
    const ready = and(eq(agentFollowUpFiles.followUpId, followUpId), eq(agentFollowUpFiles.state, 'ready'));
    const wasAssigned = (await tx.select({ id: agentFollowUpFiles.id }).from(agentFollowUpFiles).where(and(ready, sql`${agentFollowUpFiles.stepPosition} IS NOT NULL`))).map((r) => r.id);
    // Primero se sueltan todos (el índice único de la ranura no admite dos en el mismo lugar a la vez) y luego se asigna
    await tx.update(agentFollowUpFiles).set({ stepPosition: null, updatedAt: now }).where(ready);
    for (const [id, a] of assignments) await tx.update(agentFollowUpFiles).set({ stepPosition: a.position, sortOrder: a.order, updatedAt: now }).where(eq(agentFollowUpFiles.id, id));
    const dropped = wasAssigned.filter((id) => !assignments.has(id));
    if (dropped.length > 0) await tx.update(agentFollowUpFiles).set({ state: 'expired', updatedAt: now }).where(inArray(agentFollowUpFiles.id, dropped));
  }

  /**
   * Valida las plantillas de respaldo (ADR-94): la conexión es del agente y admite plantillas, la plantilla es de ESA conexión y hoy se puede enviar, sus valores cumplen las reglas de Meta y solo
   * usan las variables de un seguimiento. Lo que falle dice en qué paso.
   */
  private async validateTemplates(tx: Tx, agentId: string, input: SetFollowUpsDto, custom: ReadonlySet<string>): Promise<StepTemplateRow[]> {
    const out: StepTemplateRow[] = [];
    if (!input.steps.some((s) => (s.templates?.length ?? 0) > 0)) return out;
    const eligible = new Set((await this.templateChannelRows(tx, agentId)).map((c) => c.id));
    for (const [i, s] of input.steps.entries()) {
      for (const t of s.templates ?? []) {
        const path = `steps.${i}.templates`;
        const bad = (code: string, message: string): ValidationError => new ValidationError([{ path, code, message: `Paso ${i + 1}: ${message}` }]);
        if (!eligible.has(t.channel_id)) throw bad('channel_without_templates', 'esa conexión no es del agente o no admite plantillas');
        if (t.backup && t.backup.template_id === t.template_id) throw bad('template_backup_same', 'la alternativa tiene que ser otra plantilla');
        for (const choice of [t, ...(t.backup ? [t.backup] : [])]) {
          try {
            const row = await this.templates.getSendable(tx, t.channel_id, choice.template_id);
            this.templates.prepare(row, { ...choice.params });
          } catch (e) {
            if (e instanceof NotFoundError) throw bad('template_not_found', 'esa plantilla ya no existe en la conexión');
            if (e instanceof ConflictError) throw bad('template_not_available', e.message);
            if (e instanceof ValidationError) throw bad('template_params', 'completa los datos de la plantilla (sin saltos de línea)');
            throw e;
          }
          const unknown = [...new Set(Object.values(choice.params).flatMap((v) => unknownAutomaticVariables(v, custom, OWN_VARIABLES)))];
          if (unknown.length > 0) throw bad('variable_not_allowed', `variables no permitidas: ${unknown.map((b) => `{{${b}}}`).join(', ')}`);
        }
        out.push({ stepPosition: i + 1, channelAccountId: t.channel_id, templateId: t.template_id, params: t.params, backupTemplateId: t.backup?.template_id ?? null, backupParams: t.backup?.params ?? {} });
      }
    }
    return out;
  }

  /** Las conexiones vivas del agente donde una plantilla salva la ventana de 24 h. */
  private async templateChannelRows(tx: Tx, agentId: string): Promise<Array<{ id: string; name: string; via: 'official' | 'zernio' }>> {
    const rows = await tx
      .select({ id: channelAccounts.id, name: channelAccounts.name, provider: channelAccounts.provider, settings: channelAccounts.settings })
      .from(agentChannels)
      .innerJoin(channelAccounts, and(eq(channelAccounts.id, agentChannels.channelId), eq(channelAccounts.organizationId, agentChannels.organizationId)))
      .where(and(eq(agentChannels.agentId, agentId), isNull(channelAccounts.deletedAt)))
      .orderBy(asc(channelAccounts.name));
    return rows.filter((r) => supportsStepTemplate(r.provider, networkOf(r.provider, r.settings))).map((r) => ({ id: r.id, name: r.name, via: r.provider === 'meta_cloud' ? ('official' as const) : ('zernio' as const) }));
  }

  private async templateChannels(tx: Tx, agentId: string): Promise<FollowUpTemplateChannel[]> {
    const channels = await this.templateChannelRows(tx, agentId);
    if (channels.length === 0) return [];
    const rows = await tx
      .select({ id: messageTemplates.id, channelId: messageTemplates.channelAccountId, name: messageTemplates.name, language: messageTemplates.language, category: messageTemplates.category, bodyText: messageTemplates.bodyText, variables: messageTemplates.variables })
      .from(messageTemplates)
      .where(and(inArray(messageTemplates.channelAccountId, channels.map((c) => c.id)), eq(messageTemplates.sendable, true), isNull(messageTemplates.deletedAt)))
      .orderBy(asc(messageTemplates.name), asc(messageTemplates.language));
    return channels.map((c) => ({
      ...c,
      templates: rows.filter((r) => r.channelId === c.id).map((r) => ({
        id: r.id,
        name: r.name,
        language: r.language,
        category: r.category,
        body_text: r.bodyText,
        variables: (r.variables as Array<{ id: string; part: string; key: string; example?: string | null }>).map((v) => ({ id: v.id, part: v.part, key: v.key, example: v.example ?? null })),
      })),
    }));
  }

  /** Lo guardado en cada paso, con el nombre de la plantilla y si hoy se puede enviar. */
  private async stepTemplates(tx: Tx, followUpId: string): Promise<Array<FollowUpStepTemplateView & { position: number }>> {
    const rows = await tx
      .select({ position: agentFollowUpStepTemplates.stepPosition, channelId: agentFollowUpStepTemplates.channelAccountId, templateId: agentFollowUpStepTemplates.templateId, params: agentFollowUpStepTemplates.params, backupId: agentFollowUpStepTemplates.backupTemplateId, backupParams: agentFollowUpStepTemplates.backupParams, name: messageTemplates.name, language: messageTemplates.language, category: messageTemplates.category, sendable: messageTemplates.sendable, deletedAt: messageTemplates.deletedAt })
      .from(agentFollowUpStepTemplates)
      .innerJoin(messageTemplates, and(eq(messageTemplates.id, agentFollowUpStepTemplates.templateId), eq(messageTemplates.organizationId, agentFollowUpStepTemplates.organizationId)))
      .where(eq(agentFollowUpStepTemplates.followUpId, followUpId));
    const backupIds = rows.flatMap((r) => (r.backupId ? [r.backupId] : []));
    const backups = backupIds.length === 0 ? [] : await tx.select({ id: messageTemplates.id, name: messageTemplates.name, language: messageTemplates.language, sendable: messageTemplates.sendable, deletedAt: messageTemplates.deletedAt }).from(messageTemplates).where(inArray(messageTemplates.id, backupIds));
    return rows.map((r) => {
      const b = backups.find((x) => x.id === r.backupId);
      return { position: r.position, channel_id: r.channelId, template_id: r.templateId, name: r.name, language: r.language, category: r.category, params: r.params, available: r.sendable && r.deletedAt === null, backup: b ? { template_id: b.id, name: b.name, language: b.language, params: r.backupParams, available: b.sendable && b.deletedAt === null } : null };
    });
  }

  /** Los tipos de conexión que atiende el agente: oficial (con ventana de 24 h), QR (sin ventana) y GoHighLevel (solo texto). */
  private async channelsOf(tx: Tx, agentId: string): Promise<{ official: boolean; qr: boolean; ghl: boolean }> {
    const rows = await tx
      .select({ provider: channelAccounts.provider })
      .from(agentChannels)
      .innerJoin(channelAccounts, and(eq(channelAccounts.id, agentChannels.channelId), eq(channelAccounts.organizationId, agentChannels.organizationId)))
      .where(and(eq(agentChannels.agentId, agentId), isNull(channelAccounts.deletedAt))); // sin conexiones eliminadas (V29)
    const providers = new Set(rows.map((r) => r.provider));
    return { official: providers.has('meta_cloud'), qr: providers.has('evolution') || providers.has('waha'), ghl: providers.has('ghl') };
  }

  /** Los campos personalizados del contacto que hoy se pueden usar como `{{contact.<campo>}}`. */
  private async customKeys(tx: Tx): Promise<Set<string>> {
    return new Set((await this.custom.definitionsByKey(tx, 'contact')).keys());
  }

  /** Los textos fijos solo pueden llevar las variables permitidas (se rechaza lo demás antes de guardar). */
  private validateTexts(input: SetFollowUpsDto, custom: ReadonlySet<string>): void {
    input.steps.forEach((s, i) => {
      if (s.mode !== 'fixed_text' || !s.fixed_text) return;
      const bad = unknownAutomaticVariables(s.fixed_text, custom, OWN_VARIABLES);
      if (bad.length > 0) throw new ValidationError([{ path: `steps.${i}.fixed_text`, code: 'variable_not_allowed', message: `Variables no permitidas: ${bad.map((b) => `{{${b}}}`).join(', ')}. Usa solo ${availableVariables(custom, OWN_VARIABLES).map((v) => `{{${v}}}`).join(', ')}` }]);
    });
  }

  private async view(tx: Tx, agentId: string, storageOk: boolean, stageId: string | null = null): Promise<FollowUpsView> {
    const [fu] = await tx.select().from(agentFollowUps).where(this.own(agentId, stageId)).limit(1);
    const stage = stageId ? await this.stage(tx, stageId) : null;
    const steps = fu ? await tx.select().from(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, fu.id)).orderBy(asc(agentFollowUpSteps.position)) : [];
    const fileRows = fu ? await tx.select().from(agentFollowUpFiles).where(and(eq(agentFollowUpFiles.followUpId, fu.id), eq(agentFollowUpFiles.state, 'ready'))).orderBy(asc(agentFollowUpFiles.sortOrder), asc(agentFollowUpFiles.createdAt)) : [];
    const autos = await tx.select({ id: automations.id, name: automations.name }).from(automations).where(and(eq(automations.status, 'active'), isNull(automations.deletedAt))).orderBy(asc(automations.name)).limit(100);
    const recent = await tx
      .select({ status: agentFollowUpRuns.status, reason: agentFollowUpRuns.reason, n: sql<number>`count(*)::int` })
      .from(agentFollowUpRuns)
      .where(
        and(
          eq(agentFollowUpRuns.agentId, agentId),
          gt(agentFollowUpRuns.createdAt, new Date(Date.now() - 7 * 86_400_000)),
          // ADR-99: cada secuencia cuenta lo suyo
          stageId
            ? sql`EXISTS (SELECT 1 FROM ${agentFollowUpChains} ch WHERE ch.organization_id = ${agentFollowUpRuns.organizationId} AND ch.id = ${agentFollowUpRuns.chainId} AND ch.follow_up_id = ${fu?.id ?? null})`
            : eq(agentFollowUpRuns.scenario, SCENARIO),
        ),
      )
      .groupBy(agentFollowUpRuns.status, agentFollowUpRuns.reason)
      .orderBy(desc(sql`count(*)`));
    const summary = { sent: 0, skipped: 0, cancelled: 0, pending: 0, reasons: {} as Record<string, number> };
    for (const r of recent) {
      summary[r.status as 'sent' | 'skipped' | 'cancelled' | 'pending'] += r.n;
      if (r.reason) summary.reasons[r.reason] = (summary.reasons[r.reason] ?? 0) + r.n;
    }
    const channels = await this.channelsOf(tx, agentId);
    const chosen = fu ? await this.stepTemplates(tx, fu.id) : [];
    return {
      scenario: stageId ? STAGE_SCENARIO : SCENARIO,
      stage,
      include_attended: fu?.includeAttended ?? false,
      enabled: fu?.enabled ?? false,
      auto_start: fu?.autoStart ?? true,
      steps: steps.map((s) => ({
        position: s.position,
        delay_minutes: s.delayMinutes,
        mode: s.mode as 'ai' | 'fixed_text' | 'none',
        fixed_text: s.fixedText,
        start_automation_id: s.startAutomationId,
        files: fileRows.filter((f) => f.stepPosition === s.position).map(fileView),
        templates: chosen.filter((t) => t.position === s.position).map(({ position: _position, ...t }) => t),
      })),
      loose_files: fileRows.filter((f) => f.stepPosition === null).map(fileView),
      files_storage: { files: fileRows.length, bytes: fileRows.reduce((n, f) => n + f.sizeBytes, 0), available: storageOk, limits: { max_per_step: MAX_FILES_PER_STEP, max_mb: { image: MAX_BYTES.image / 1048576, video: MAX_BYTES.video / 1048576, audio: MAX_BYTES.audio / 1048576, document: MAX_BYTES.document / 1048576 } } },
      channels,
      template_channels: await this.templateChannels(tx, agentId),
      variables: availableVariables(await this.customKeys(tx), OWN_VARIABLES),
      automations: autos,
      summary,
      updated_at: fu?.updatedAt.toISOString() ?? null,
    };
  }
}

const fileView = (f: typeof agentFollowUpFiles.$inferSelect): FollowUpFileView => ({
  id: f.id,
  kind: f.kind as FollowUpFileView['kind'],
  mime_type: f.mimeType,
  filename: f.filename,
  size_bytes: f.sizeBytes,
  scan_status: f.scanStatus as 'clean' | 'skipped',
  step_position: f.stepPosition,
  sort_order: f.sortOrder,
});
