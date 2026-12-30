import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { agents, aiConversationState, conversations, Database, messages, type TenantTx, hasHeldPending, noHeldPending } from '../../../db';
import { ConflictError } from '../../../errors';
import { isAgentSeat, queueHasSeat } from '../../agent-seats';
import type { AppLogger } from '../../../logger';
import { TenantContext } from '../../../tenant';
import { AiCreditsService } from '../ai-credits.service';
import { APP_LOGGER } from '../../../tokens';
import { writeAudit } from '../../audit';
import { loadConversation, scopeOf, type InboxAccess } from '../../inbox';
import { OrgDirectoryService, type OrgDirectory } from '../../organizations';
import { AssignmentService, type AssignmentContext } from '../../queues';
import { RealtimeService } from '../../realtime';
import { isOpenAt, SlaService } from '../../sla';
import { AgentTurnService } from '../agents/agent-turn.service';
import { AgentsService } from '../agents/agents.service';
import { AgentToolsService } from '../tools/agent-tools.service';
import { ProductShareService, type PhotoTurn } from '../tools/product-share.service';
import { AgentMediaService, type MediaImage } from './agent-media.service';
import { AgentReplyBus } from './agent-reply.bus';
import { AgentSeatReleaseService } from './agent-seat-release.service';
import { givesMeetingLink, meetingGuidance, withMeetingLink } from '../tools/meeting-link';
import { AGENDA_TOOLS, hasTools, withClientDay } from '../tools/tool-defs';
import { talksAboutAppointment, wantsAppointmentChange } from '../tools/agenda-intent';
import { asksForPerson, HANDOFF_MESSAGE, handoffNote, MAX_AGENT_TURNS, MAX_UNSUPPORTED_STREAK, type HandoffReason } from './handoff';

export const AGENT_RUNTIME_BATCH = 5;
/** El agente solo contesta mensajes recientes: uno más antiguo (por ejemplo, tras una caída) ya no se contesta solo, lo ve una persona. */
export const AGENT_FRESH_MS = 60 * 60_000;
/** Una conversación «tomada» por la tarea hace más que esto (el proceso murió) se retoma. */
export const AGENT_LEASE_MS = 3 * 60_000;
export const AGENT_MAX_ATTEMPTS = 5;
const HISTORY_MESSAGES = 14;
const MAX_BACKOFF_MS = 10 * 60_000;
const WAIT_FOR_AI_MS = 60_000;

type PauseReason = 'human_message' | 'human_took' | 'manual' | 'no_credits';

interface Claimed {
  conversationId: string;
  contactId: string;
  channelAccountId: string;
  queueId: string | null;
  agentId: string;
  turns: number;
  unsupportedStreak: number;
  attempts: number;
  emptyReplies: number;
  handledUntil: Date | null;
  /** La reserva de este turno (`processing_started_at`): quien pausa, reanuda o retoma la conversación la cambia. */
  claimedAt: Date;
}

export interface AgentStatusView {
  agent: { id: string; name: string; suggestions_enabled: boolean } | null;
  /** `idle`: el agente no ha intervenido (una persona la lleva); `active` contesta; `paused` lo detuvo una persona o faltan créditos; `handed_off` pasó a una persona. */
  state: 'idle' | 'active' | 'paused' | 'handed_off';
  reason: string | null;
  /** Desenlace de la última atención sin respuesta con el agente aún activo (`out_of_hours`: espera el horario de atención). */
  outcome: 'out_of_hours' | null;
  /** `no_credits`: reanudar no serviría (la empresa no tiene créditos de IA disponibles); la bandeja desactiva «Reanudar» y dice por qué. */
  resume_blocked: 'no_credits' | null;
  can_control: boolean;
}

/** A dónde va una conversación cuando el agente la pasa a una persona: la cola de transferencia del agente (si tiene) y el contexto de reparto (la zona horaria y quién puede recibir trabajo se leen ANTES de la transacción). */
interface Route {
  queueId: string | null;
  ctx: AssignmentContext;
}

export type AgentOutcome = 'replied' | 'handed_off' | 'paused' | 'skipped' | 'retry';

/**
 * El agente de IA en vivo (M8.5, ADR-53; F17): atiende los mensajes entrantes de las conexiones donde un agente está activo. Una tarea cada 5 s recorre las conversaciones con algo sin contestar
 * (sin tocar la ingesta de mensajes: nada se acopla a ella) y, para cada una, ejecuta UN turno con el motor común (`AgentTurnService`, el del simulador). Reglas:
 *  - Solo atiende mensajes **recientes** (menos de 1 h) y de **texto**; una conversación cuyo cliente ya fue atendido por una persona, o que una persona tomó, **no se contesta sola** (un mensaje humano
 *    la PAUSA y solo una persona la reanuda).
 *  - **Pasa a una persona** —con un aviso al cliente cuando fue él quien lo pidió, y siempre con una nota interna— si el cliente lo pide (reglas fijas, no del modelo), llega al máximo de respuestas
 *    seguidas, se queda dos veces seguidas sin respaldo en los documentos, envía algo que no es texto o la IA falla 5 veces. Sin créditos se PAUSA.
 *  - Con «retraso de respuesta», espera ese tiempo desde que LLEGÓ el último mensaje del cliente: si sigue escribiendo, vuelve a empezar y contesta todo junto; si en la espera escribe una persona, no contesta.
 *  - Sin clave de IA en la plataforma espera sin gastar intentos. Con «a toda hora» apagado, solo contesta con la cola abierta.
 * Las respuestas salen como mensajes `ai` en cola (los envía el despachador de siempre) y NO cuentan como respuesta humana. Todo cambio de estado deja una nota interna y queda auditado.
 */
/** Motivos por los que el agente no pudo escuchar un audio: ante ellos se envía el texto fijo del agente, si tiene uno. */
const CANT_HEAR: ReadonlySet<HandoffReason> = new Set<HandoffReason>(['audio_off', 'no_transcription', 'audio_unreadable', 'audio_too_long']);

@Injectable()
export class AgentRuntimeService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AgentTurnService) private readonly turns: AgentTurnService,
    @Inject(AgentsService) private readonly agents: AgentsService,
    @Inject(AgentToolsService) private readonly tools: AgentToolsService,
    @Inject(AgentMediaService) private readonly media: AgentMediaService,
    @Inject(AssignmentService) private readonly assignment: AssignmentService,
    @Inject(SlaService) private readonly sla: SlaService,
    @Inject(AiCreditsService) private readonly credits: AiCreditsService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(AgentReplyBus) private readonly replyBus: AgentReplyBus,
    @Inject(AgentSeatReleaseService) private readonly seats: AgentSeatReleaseService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(ProductShareService) private readonly share: ProductShareService,
  ) {}

  /** Procesa lo pendiente de la empresa del contexto. Devuelve cuántas conversaciones tocó. */
  async runDue(now: Date, batch = AGENT_RUNTIME_BATCH): Promise<number> {
    await this.pauseForHumans(now);
    const dir = await this.directory.current(); // identidad: ANTES de la transacción de negocio
    await this.seats.releaseDue(now, dir); // ADR-101: lo que el agente ya no puede atender pasa a una persona
    let touched = 0;
    for (let i = 0; i < batch; i++) {
      const job = await this.claim(now);
      if (!job) break;
      touched += 1;
      const outcome = await this.handle(job, now, dir);
      this.log.info({ org_id: TenantContext.current().organizationId, conversation_id: job.conversationId, agent_id: job.agentId, outcome }, 'agente de IA: desenlace de la atención');
    }
    return touched;
  }

  // ------------------------------------------------------------------ pausar cuando una persona interviene

  /** Pausa a los agentes de las conversaciones donde una persona escribió o la tomó. Solo una persona puede reanudarlos. */
  async pauseForHumans(now: Date): Promise<number> {
    return this.db.withTenant(async (tx) => {
      const res = await tx.execute(sql`
        SELECT s.conversation_id AS id, s.agent_id,
               EXISTS (SELECT 1 FROM messages h WHERE h.conversation_id = c.id AND h.direction = 'out' AND h.sender_type = 'human' AND h.status <> 'internal' AND h.sent_at > GREATEST(COALESCE(s.resumed_at, '-infinity'::timestamptz), COALESCE(c.assigned_at, '-infinity'::timestamptz), ac.created_at)) AS human_message,
               NOT EXISTS (SELECT 1 FROM messages h WHERE h.conversation_id = c.id AND h.direction = 'out' AND h.sender_type = 'human' AND h.status <> 'internal' AND COALESCE(h.meta->>'origin', '') NOT IN ('device', 'external') AND h.sent_at > GREATEST(COALESCE(s.resumed_at, '-infinity'::timestamptz), COALESCE(c.assigned_at, '-infinity'::timestamptz), ac.created_at)) AS outside_only,
               (SELECT p.provider FROM channel_accounts p WHERE p.id = c.channel_account_id AND p.organization_id = c.organization_id) AS provider
          FROM ai_conversation_state s
          JOIN conversations c ON c.id = s.conversation_id AND c.organization_id = s.organization_id
          JOIN agent_channels ac ON ac.channel_id = c.channel_account_id AND ac.organization_id = c.organization_id
         WHERE s.status = 'active' AND c.status <> 'closed'
           AND ((s.resumed_at IS NULL AND c.status NOT IN ('unassigned', 'pending') AND c.owner_id IS DISTINCT FROM s.agent_id)
                -- ADR-101: en un departamento con un agente como integrante, un chat que le tocó o se le transfirió a una persona es suyo desde ya, aunque no lo haya aceptado
                OR (s.resumed_at IS NULL AND c.status = 'pending' AND c.owner_id IS DISTINCT FROM s.agent_id
                    AND NOT EXISTS (SELECT 1 FROM agents o WHERE o.id = c.owner_id AND o.organization_id = c.organization_id)
                    AND EXISTS (SELECT 1 FROM queue_members qm JOIN agents x ON x.id = qm.user_id AND x.organization_id = qm.organization_id AND x.deleted_at IS NULL
                                 WHERE qm.organization_id = c.organization_id AND qm.queue_id = c.queue_id AND qm.active))
                OR EXISTS (SELECT 1 FROM messages h WHERE h.conversation_id = c.id AND h.direction = 'out' AND h.sender_type = 'human' AND h.status <> 'internal' AND h.sent_at > GREATEST(COALESCE(s.resumed_at, '-infinity'::timestamptz), COALESCE(c.assigned_at, '-infinity'::timestamptz), ac.created_at)))
         LIMIT 50
         FOR UPDATE OF s SKIP LOCKED`);
      const rows = res.rows as Array<{ id: string; agent_id: string; human_message: boolean; outside_only: boolean; provider: string }>;
      // `outside_only`: todos los mensajes humanos que lo causaron se escribieron fuera de la plataforma (teléfono de la línea por QR, o la app de Meta u otra vía por Zernio): la nota lo dice
      for (const r of rows) await this.setState(tx, r.id, r.agent_id, { status: 'paused', reason: r.human_message ? 'human_message' : 'human_took' }, now, 'automation', undefined, r.human_message && r.outside_only ? (r.provider === 'zernio' ? 'external' : 'device') : undefined);
      return rows.length;
    });
  }

  // ------------------------------------------------------------------ tomar y atender

  private claim(now: Date): Promise<Claimed | null> {
    return this.db.withTenant(async (tx) => {
      const fresh = new Date(now.getTime() - AGENT_FRESH_MS);
      const lease = new Date(now.getTime() - AGENT_LEASE_MS);
      const res = await tx.execute(sql`
        SELECT c.id AS conversation_id, c.contact_id, c.channel_account_id, c.queue_id, a.id AS agent_id,
               COALESCE(s.turns, 0) AS turns, COALESCE(s.unsupported_streak, 0) AS streak, COALESCE(s.attempts, 0) AS attempts, COALESCE(s.empty_replies, 0) AS empty_replies, s.handled_until
          FROM conversations c
          JOIN agent_channels ac ON ac.channel_id = c.channel_account_id AND ac.organization_id = c.organization_id
          JOIN agents a ON a.id = ac.agent_id AND a.organization_id = ac.organization_id AND a.active AND a.deleted_at IS NULL
          JOIN channel_accounts ch ON ch.id = c.channel_account_id AND ch.organization_id = c.organization_id AND ch.status = 'active' AND ch.deleted_at IS NULL
          LEFT JOIN ai_conversation_state s ON s.conversation_id = c.id AND s.organization_id = c.organization_id
         WHERE c.status <> 'closed'
           AND (s.conversation_id IS NULL OR (s.status = 'active' AND s.next_attempt_at <= ${now} AND (s.processing_started_at IS NULL OR s.processing_started_at < ${lease})))
           AND (s.resumed_at IS NOT NULL
                OR c.owner_id = a.id -- ADR-101: su propio lead
                OR (c.status IN ('unassigned', 'pending')
                    AND (c.owner_id IS NULL
                         -- en un departamento con un agente de IA como integrante, lo de cada persona es suyo: el agente no contesta
                         OR NOT EXISTS (SELECT 1 FROM queue_members qm JOIN agents x ON x.id = qm.user_id AND x.organization_id = qm.organization_id AND x.deleted_at IS NULL
                                         WHERE qm.organization_id = c.organization_id AND qm.queue_id = c.queue_id AND qm.active))))
           AND NOT EXISTS (SELECT 1 FROM messages h WHERE h.conversation_id = c.id AND h.direction = 'out' AND h.sender_type = 'human' AND h.status <> 'internal' AND h.sent_at > GREATEST(COALESCE(s.resumed_at, '-infinity'::timestamptz), COALESCE(c.assigned_at, '-infinity'::timestamptz), ac.created_at))
           AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.direction = 'in' AND m.sent_at > GREATEST(COALESCE(s.handled_until, '-infinity'::timestamptz), ac.created_at, ${fresh}))
           AND (a.reply_delay_seconds = 0 OR NOT EXISTS (SELECT 1 FROM messages w WHERE w.conversation_id = c.id AND w.direction = 'in' AND w.created_at > ${now}::timestamptz - make_interval(secs => a.reply_delay_seconds)))
           AND ${noHeldPending(sql`c.organization_id`, sql`c.id`)}
         ORDER BY c.last_inbound_at NULLS LAST
         LIMIT 1
         FOR UPDATE OF c SKIP LOCKED`);
      const r = (res.rows as Array<{ conversation_id: string; contact_id: string; channel_account_id: string; queue_id: string | null; agent_id: string; turns: number; streak: number; attempts: number; empty_replies: number; handled_until: Date | string | null }>)[0];
      if (!r) return null;
      await tx
        .insert(aiConversationState)
        .values({ conversationId: r.conversation_id, agentId: r.agent_id, processingStartedAt: now, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: [aiConversationState.organizationId, aiConversationState.conversationId], set: { agentId: r.agent_id, processingStartedAt: now, updatedAt: now } });
      return { conversationId: r.conversation_id, contactId: r.contact_id, channelAccountId: r.channel_account_id, queueId: r.queue_id, agentId: r.agent_id, turns: Number(r.turns), unsupportedStreak: Number(r.streak), attempts: Number(r.attempts), emptyReplies: Number(r.empty_replies), handledUntil: r.handled_until ? new Date(r.handled_until) : null, claimedAt: now };
    });
  }

  private async handle(job: Claimed, now: Date, dir: OrgDirectory): Promise<AgentOutcome> {
    try {
      const settings = await this.agents.runtimeSettings(job.agentId);
      const route: Route = { queueId: settings.transferQueueId, ctx: { now, timeZone: dir.timeZone, assignable: dir.assignable } };
      // 1) Lo que hay que contestar: los mensajes del cliente posteriores a lo ya atendido, y la conversación reciente como historial
      const recent = await this.db.withTenant((tx) =>
        tx
          .select({ id: messages.id, direction: messages.direction, sender: messages.senderType, kind: messages.kind, body: messages.body, status: messages.status, at: messages.sentAt, meta: messages.meta })
          .from(messages)
          .where(and(eq(messages.conversationId, job.conversationId), sql`${messages.status} <> 'internal'`, sql`${messages.kind} <> 'note'`, sql`${messages.meta}->'deleted' IS NULL`))
          .orderBy(sql`${messages.sentAt} DESC`, sql`${messages.id} DESC`)
          .limit(HISTORY_MESSAGES),
      );
      const ordered = [...recent].reverse();
      const since = job.handledUntil;
      const pending = ordered.filter((m) => m.direction === 'in' && (since === null || m.at > since));
      const newest = pending.reduce<Date | null>((d, m) => (d === null || m.at > d ? m.at : d), null) ?? now;
      // v13 S5 (ADR-70): con «Leer imágenes» y un modelo con visión, las imágenes del cliente (y su pie de foto) entran al turno; con la opción apagada todo sigue como antes
      const imageMessages = pending.filter((m) => m.kind === 'image');
      const readsImages = settings.readImages && imageMessages.length > 0 && (await this.media.modelSeesImages(settings.model));
      const text = pending.filter((m) => (m.kind === 'text' || (readsImages && m.kind === 'image')) && m.body).map((m) => m.body!).join('\n');
      // S5b: con «Escuchar audios» y un modelo de transcripción cargado, las notas de voz se transcriben MÁS ADELANTE (solo si el agente de verdad va a contestar)
      const audioMessages = pending.filter((m) => m.kind === 'audio');
      const readsAudio = settings.transcribeAudio && audioMessages.length > 0 && (await this.media.transcriptionAvailable());
      let images: MediaImage[] = [];
      let mention = '';
      if (readsImages) {
        const plan = await this.media.prepareImages(job.conversationId, imageMessages.map((m) => ({ id: m.id, at: m.at })), now);
        if (plan.status === 'waiting') {
          // El archivo aún se descarga: se vuelve a mirar en unos segundos (sin gastar intentos)
          await this.db.withTenant((tx) => tx.update(aiConversationState).set({ processingStartedAt: null, nextAttemptAt: new Date(now.getTime() + 10_000), updatedAt: now }).where(this.mine(job)));
          return 'retry';
        }
        if (plan.images.length > 0) {
          if ((await this.media.imagesLeftToday(now)) < plan.images.length) return await this.handoff(job, settings.name, 'daily_limit', newest, false, now, route);
          images = plan.images;
          if (plan.extra > 0) mention = ` (El cliente envió ${plan.extra} ${plan.extra === 1 ? 'imagen' : 'imágenes'} más que no puedes ver.)`;
        } else if (text.trim() === '') {
          return await this.handoff(job, settings.name, plan.blocked > 0 ? 'media_blocked' : 'unsupported_media', newest, false, now, route);
        }
      }
      // Un audio que el agente NO puede escuchar nunca queda en silencio: sin nada más que contestar pasa a una persona diciendo EXACTAMENTE por qué; con texto en el mismo turno, el agente atiende el texto y se lo dice al cliente
      const cannotHear = audioMessages.length > 0 && !readsAudio;
      if (cannotHear && text.trim() === '' && images.length === 0) return await this.handoff(job, settings.name, settings.transcribeAudio ? 'no_transcription' : 'audio_off', newest, false, now, route, settings.audioFallbackText);
      if (cannotHear) mention += ` (El cliente envió ${audioMessages.length === 1 ? 'un audio' : `${audioMessages.length} audios`} que no puedes escuchar: pídele con amabilidad que lo escriba.)`;
      if (text.trim() === '' && images.length === 0 && !readsAudio) return await this.handoff(job, settings.name, 'unsupported_media', newest, false, now, route);
      if (job.turns >= MAX_AGENT_TURNS) return await this.handoff(job, settings.name, 'turn_limit', newest, false, now, route);
      if (settings.transferEnabled && asksForPerson(text)) return await this.handoff(job, settings.name, 'requested', newest, true, now, route);
      // 2) Fuera de horario con «a toda hora» apagado: no contesta (la cola avisa); no se vuelve a intentar con este mensaje
      if (!settings.alwaysOn && job.queueId) {
        const open = await this.db.withTenant(async (tx) => isOpenAt((await this.sla.calendars(tx, dir.timeZone)).forQueue(job.queueId), now));
        if (!open) {
          this.log.info({ org_id: TenantContext.current().organizationId, conversation_id: job.conversationId, agent_id: job.agentId, reason: 'out_of_hours' }, 'agente de IA: sin respuesta (fuera de horario)');
          return await this.finish(job, newest, { replied: 0, grounded: true, outcome: 'out_of_hours' }, now, null, '', route);
        }
      }
      // 2b) Los audios (S5b): ya se sabe que el agente va a contestar; se transcribe el más reciente (los ya transcritos no se cobran de nuevo) y lo dicho entra como si el cliente lo hubiera escrito
      let spoken = '';
      if (readsAudio) {
        const r = await this.media.transcribeForTurn({ agentName: settings.name, agentId: job.agentId, conversationId: job.conversationId, audios: audioMessages.map((m) => ({ id: m.id, at: m.at, meta: m.meta })), now });
        if (r.status === 'waiting') {
          await this.db.withTenant((tx) => tx.update(aiConversationState).set({ processingStartedAt: null, nextAttemptAt: new Date(now.getTime() + 10_000), updatedAt: now }).where(this.mine(job)));
          return 'retry';
        }
        if (r.status === 'handoff') {
          // Con texto o imágenes en el mismo turno, solo falla el audio: el agente igual atiende lo demás; sin nada más, pasa a una persona
          if (text.trim() === '' && images.length === 0) return await this.handoff(job, settings.name, r.reason, newest, false, now, route, settings.audioFallbackText);
        } else {
          spoken = r.lines.map((l) => `[Audio del cliente, transcrito] ${l}`).join('\n');
          if (r.extra > 0) mention += ` (El cliente envió ${r.extra} ${r.extra === 1 ? 'audio' : 'audios'} más que no puedes escuchar.)`;
        }
      }
      const said = [text, spoken].filter((x) => x.trim() !== '').join('\n');
      if (said.trim() === '' && images.length === 0) return await this.handoff(job, settings.name, 'unsupported_media', newest, false, now, route);
      if (spoken !== '' && settings.transferEnabled && asksForPerson(said)) return await this.handoff(job, settings.name, 'requested', newest, true, now, route);
      // 3) El turno
      const history = ordered
        .filter((m) => m.kind === 'text' && m.body && !pending.includes(m) && (m.direction === 'in' || m.status !== 'failed'))
        .map((m) => ({ role: m.direction === 'in' ? ('user' as const) : ('assistant' as const), text: m.body!.slice(0, 1500) }));
      // Herramientas del agente (M8.5b): se ejecutan en el servidor con lo que el agente tiene permitido
      // V28 PR 7: más las citas que este cliente ya tiene y el agente puede cambiar (si su agenda lo permite)
      const clientTexts = [...history.filter((m) => m.role === 'user').map((m) => m.text), said];
      const base = await this.tools.qualifyFor(await this.tools.stageFor(await this.tools.nameFor(await this.tools.appointmentsFor(await this.tools.configFor(job.agentId), job.conversationId), job.contactId), job.contactId), job.contactId);
      // V26 · 26.3: si el agente puede enviar fotos y en esta conversación hay qué enviar, se le da el catálogo del departamento
      const photos = settings.shareProductsEnabled ? await this.share.open({ conversationId: job.conversationId, contactId: job.contactId, agentId: job.agentId, agentName: settings.name, sharePrices: settings.sharePrices, clientText: said, turnAt: newest }) : null;
      const dated = withClientDay(base, said, now); // el día que nombra el cliente, con su fecha
      const config = photos ? { ...dated, photos: { catalog: photos.catalog, currency: photos.currency } } : dated;
      const tools = hasTools(config) ? { config, execute: (call: Parameters<AgentToolsService['execute']>[2]) => this.tools.execute(config, { agentId: job.agentId, agentName: settings.name, conversationId: job.conversationId, contactId: job.contactId, dryRun: false, now, photos, turnAt: newest, queueId: job.queueId, wantsChange: wantsAppointmentChange(clientTexts) }, call) } : undefined;
      // El enlace de la videollamada que el cliente ya tiene agendada: el agente se lo puede volver a dar
      const meetings = await this.tools.meetingsFor(job.conversationId);
      const turn = await this.turns.run({ agentId: job.agentId, message: `${said.slice(0, 1000)}${mention}`, history, contactId: job.contactId, kind: 'use', guidance: meetingGuidance(meetings), ...(images.length > 0 ? { images } : {}), ...(tools ? { tools } : {}) });
      // Solo metadatos de lo que se leyó (nunca el contenido): cuenta para el tope diario
      await this.media.record(job.agentId, job.conversationId, settings.model, images, 'ok');
      const notes = turn.toolCalls.flatMap((c) => (c.summary ? [`El agente ${settings.name} ${c.summary}.`] : []));
      const extra = { notes, transfer: turn.transfer, photos };
      if (turn.replies.length === 0 && !turn.transfer && notes.length === 0) {
        this.log.warn({ org_id: TenantContext.current().organizationId, conversation_id: job.conversationId, agent_id: job.agentId, reason: 'empty_reply', grounded: turn.grounded }, 'agente de IA: el modelo no generó texto');
        // Sin texto no salen fotos (V26): queda registrado
        if (photos && (photos.pending.length > 0 || photos.problems.length > 0)) {
          await this.db.withTenant(async (tx) => {
            await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, job.conversationId)).for('update').limit(1);
            if (await this.stillCurrent(tx, job)) await this.share.cancel(tx, photos, 'el agente no escribió una respuesta', now);
          });
        }
        // Un modelo que no genera texto se reintenta UNA vez; si vuelve a pasar, lo ve una persona (nunca queda en silencio)
        if (job.emptyReplies < 1) {
          await this.db.withTenant((tx) => tx.update(aiConversationState).set({ emptyReplies: job.emptyReplies + 1, processingStartedAt: null, nextAttemptAt: new Date(now.getTime() + 15_000), updatedAt: now }).where(this.mine(job)));
          return 'retry';
        }
        return await this.handoff(job, settings.name, 'empty_reply', newest, false, now, route);
      }
      const replies = withMeetingLink(turn.replies, said, meetings);
      return await this.finish(job, newest, { replied: replies.length, grounded: turn.grounded || givesMeetingLink(replies, meetings), agendaTalk: (config.agenda?.types.length ?? 0) > 0 && (talksAboutAppointment(clientTexts) || turn.toolCalls.some((c) => AGENDA_TOOLS.has(c.tool))) }, now, replies, settings.name, route, extra);
    } catch (e) {
      return this.failed(job, e, now);
    }
  }

  /** La fila de estado, solo mientras la reserva siga siendo de este turno. */
  private mine(job: Claimed) {
    return and(eq(aiConversationState.conversationId, job.conversationId), eq(aiConversationState.processingStartedAt, job.claimedAt));
  }

  /**
   * ¿Sigue valiendo este turno? (V26 · 26.0). Entre tomar la conversación y escribir pasan segundos: alguien pudo pausar o reanudar al agente (eso suelta la reserva), otra pasada pudo retomarla
   * (reserva vencida) o pudieron apagar el agente, quitarle la conexión o desactivarla. Se llama con la conversación ya bloqueada; deja bloqueada también la fila de estado.
   */
  private async stillCurrent(tx: TenantTx, job: Claimed): Promise<boolean> {
    const [own] = await tx.select({ status: aiConversationState.status }).from(aiConversationState).where(this.mine(job)).for('update').limit(1);
    if (!own || own.status !== 'active') return false;
    // ADR-83: una persona está a punto de escribirle al cliente: el agente no se adelanta
    if (await hasHeldPending(tx, job.conversationId)) return false;
    const res = await tx.execute(sql`SELECT 1 FROM agent_channels ac JOIN agents a ON a.id = ac.agent_id AND a.organization_id = ac.organization_id AND a.active AND a.deleted_at IS NULL JOIN channel_accounts ch ON ch.id = ac.channel_id AND ch.organization_id = ac.organization_id AND ch.status = 'active' AND ch.deleted_at IS NULL WHERE ac.channel_id = ${job.channelAccountId} AND ac.agent_id = ${job.agentId} LIMIT 1`);
    return res.rows.length > 0;
  }

  /** El turno ya no vale: no se escribe nada. Solo se suelta la reserva si sigue siendo suya; lo pendiente se vuelve a mirar cuando el agente pueda atenderlo. */
  private async discard(tx: TenantTx, job: Claimed, now: Date): Promise<'skipped'> {
    await tx.update(aiConversationState).set({ processingStartedAt: null, updatedAt: now }).where(this.mine(job));
    return 'skipped';
  }

  /** Guarda las respuestas y deja el estado de la conversación al día. Si una persona escribió mientras el agente pensaba, NO envía nada y pausa. */
  private async finish(job: Claimed, newest: Date, r: { replied: number; grounded: boolean; agendaTalk?: boolean; outcome?: 'out_of_hours' }, now: Date, replies: string[] | null, agentName: string, route: Route, extra: { notes: string[]; transfer: boolean; photos?: PhotoTurn | null } = { notes: [], transfer: false }): Promise<AgentOutcome> {
    return this.db.withTenant(async (tx) => {
      const [c] = await tx.select({ status: conversations.status }).from(conversations).where(eq(conversations.id, job.conversationId)).for('update').limit(1);
      if (!c || c.status === 'closed') {
        if (extra.photos) await this.share.cancel(tx, extra.photos, 'la conversación está finalizada', now);
        await tx.update(aiConversationState).set({ processingStartedAt: null, handledUntil: newest, updatedAt: now }).where(eq(aiConversationState.conversationId, job.conversationId));
        return 'skipped' as const;
      }
      if (!(await this.stillCurrent(tx, job))) return this.discard(tx, job, now);
      if (replies && (await this.humanWroteSince(tx, job.conversationId, now))) {
        if (extra.photos) await this.share.cancel(tx, extra.photos, 'una persona escribió en la conversación', now);
        await this.setState(tx, job.conversationId, job.agentId, { status: 'paused', reason: 'human_message' }, now, 'automation', agentName || undefined);
        return 'paused' as const;
      }
      // Si el agente decidió pasar la conversación a una persona y no dijo nada, se le avisa al cliente con el texto fijo
      const toSend = replies && extra.transfer && replies.length === 0 ? [HANDOFF_MESSAGE] : replies;
      const text = toSend && toSend.length > 0 ? await this.sendReplies(tx, job, toSend, newest, now) : null;
      for (const n of extra.notes) await this.systemNote(tx, job, n, now);
      // Una respuesta que acompaña fotos del catálogo tiene respaldo, aunque no venga de un documento
      const grounded = r.grounded || (extra.photos?.pending.length ?? 0) > 0;
      // Preguntar el día o la hora de una cita no sale de un documento, pero tampoco es «no supo contestar»: no suma a la racha (ni la reinicia). El máximo de respuestas del agente sigue valiendo
      const streak = replies === null ? job.unsupportedStreak : grounded ? 0 : r.agendaTalk === true ? job.unsupportedStreak : job.unsupportedStreak + 1;
      // V26 · 26.3: las fotos salen después del texto, en esta misma transacción; si no hay texto o la conversación pasa a una persona, no salen
      let lastAt = text?.lastAt ?? null;
      if (extra.photos) {
        if (replies && (extra.transfer || streak >= MAX_UNSUPPORTED_STREAK)) await this.share.cancel(tx, extra.photos, 'la conversación pasa a una persona', now);
        else if (!text) await this.share.cancel(tx, extra.photos, 'el agente no escribió una respuesta', now);
        else lastAt = (await this.share.commit(tx, extra.photos, { textIds: text.ids, after: text.lastAt, now })) ?? lastAt;
      }
      await tx
        .update(aiConversationState)
        .set({ handledUntil: newest, turns: replies ? job.turns + 1 : job.turns, unsupportedStreak: streak, attempts: 0, emptyReplies: 0, lastOutcome: r.outcome ?? null, processingStartedAt: null, nextAttemptAt: now, updatedAt: now })
        .where(eq(aiConversationState.conversationId, job.conversationId));
      if (replies && extra.transfer) {
        await this.setState(tx, job.conversationId, job.agentId, { status: 'handed_off', reason: 'agent_decision' }, now, 'ai', agentName);
        await this.routeToQueue(tx, job, route, now);
        return 'handed_off' as const;
      }
      if (replies && streak >= MAX_UNSUPPORTED_STREAK) {
        await this.setState(tx, job.conversationId, job.agentId, { status: 'handed_off', reason: 'no_support' }, now, 'ai', agentName);
        await this.routeToQueue(tx, job, route, now);
        return 'handed_off' as const;
      }
      // v11 S5 (ADR-68): el agente respondió y sigue atendiendo: quien lo necesite (los seguimientos) arma lo suyo en esta misma transacción
      if (lastAt) await this.replyBus.publish(tx, { conversationId: job.conversationId, agentId: job.agentId, channelAccountId: job.channelAccountId, contactId: job.contactId, sentAt: lastAt });
      return replies ? ('replied' as const) : ('skipped' as const);
    });
  }

  /** Pasa la conversación a una persona: aviso al cliente (si fue él quien lo pidió), nota interna y estado. */
  private async handoff(job: Claimed, agentName: string, reason: HandoffReason, newest: Date, tellClient: boolean, now: Date, route: Route, audioFallback: string | null = null): Promise<AgentOutcome> {
    return this.db.withTenant(async (tx) => {
      await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, job.conversationId)).for('update').limit(1);
      if (!(await this.stillCurrent(tx, job))) return this.discard(tx, job, now);
      if (tellClient && !(await this.humanWroteSince(tx, job.conversationId, now))) await this.sendReplies(tx, job, [HANDOFF_MESSAGE], newest, now);
      // V23-D: si no se pudo escuchar un audio y el agente tiene un texto fijo, se envía UNA sola vez por conversación (sin créditos: no pasa por la IA) y nunca si una persona ya escribió
      if (audioFallback && CANT_HEAR.has(reason) && !(await this.humanWroteSince(tx, job.conversationId, now))) {
        const [sent] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, job.conversationId), eq(messages.senderType, 'ai'), eq(messages.body, audioFallback))).limit(1);
        if (!sent) await this.sendReplies(tx, job, [audioFallback], newest, now);
      }
      await tx.update(aiConversationState).set({ handledUntil: newest, processingStartedAt: null, updatedAt: now }).where(eq(aiConversationState.conversationId, job.conversationId));
      await this.setState(tx, job.conversationId, job.agentId, { status: 'handed_off', reason }, now, 'ai', agentName);
      await this.routeToQueue(tx, job, route, now);
      return 'handed_off' as const;
    });
  }

  /**
   * Al pasar a una persona, si la conversación sigue SIN asignar y el agente tiene una cola de transferencia, se pone en esa cola y se reparte con su regla (la misma de siempre: cartera primero,
   * rotación, tope diario, SLA). Si ya tiene responsable, no se toca: una persona ya la tiene.
   */
  private async routeToQueue(tx: TenantTx, job: Claimed, route: Route, now: Date): Promise<void> {
    if (route.queueId === null) return;
    const [c] = await tx.select({ status: conversations.status, queueId: conversations.queueId }).from(conversations).where(eq(conversations.id, job.conversationId)).for('update').limit(1);
    if (!c || c.status !== 'unassigned') return;
    if (c.queueId !== route.queueId) await tx.update(conversations).set({ queueId: route.queueId, updatedAt: now }).where(eq(conversations.id, job.conversationId));
    await this.assignment.assignConversation(tx, job.conversationId, route.ctx, { humansOnly: true }); // se pasa a una persona, nunca a otro agente
  }

  /** Lo que pasa cuando algo falla: sin créditos pausa; sin clave de IA espera; un fallo pasajero reintenta con espera creciente y, tras 5 intentos, pasa a una persona. */
  private async failed(job: Claimed, e: unknown, now: Date): Promise<AgentOutcome> {
    const code = (e as { code?: string } | null)?.code;
    const name = await this.agents.runtimeSettings(job.agentId).then((s) => s.name).catch(() => 'de IA');
    if (code === 'AI_NO_CREDITS') {
      return this.db.withTenant(async (tx) => {
        await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, job.conversationId)).for('update').limit(1);
        if (!(await this.stillCurrent(tx, job))) return this.discard(tx, job, now);
        await this.setState(tx, job.conversationId, job.agentId, { status: 'paused', reason: 'no_credits' }, now, 'ai', name);
        return 'paused' as const;
      });
    }
    if (code === 'AI_NOT_CONFIGURED') {
      await this.db.withTenant((tx) => tx.update(aiConversationState).set({ processingStartedAt: null, nextAttemptAt: new Date(now.getTime() + WAIT_FOR_AI_MS), updatedAt: now }).where(this.mine(job)));
      return 'retry';
    }
    const attempts = job.attempts + 1;
    if (code !== 'AI_BUSY' && code !== 'AI_UNAVAILABLE') this.log.error({ err: e, conversation_id: job.conversationId }, 'fallo inesperado del agente de IA'); // sin el contenido de la conversación
    if (attempts >= AGENT_MAX_ATTEMPTS) {
      const queueId = await this.agents.runtimeSettings(job.agentId).then((s) => s.transferQueueId).catch(() => null);
      const dir = await this.directory.current(); // identidad: antes de la transacción
      return this.db.withTenant(async (tx) => {
        await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, job.conversationId)).for('update').limit(1);
        if (!(await this.stillCurrent(tx, job))) return this.discard(tx, job, now);
        await this.setState(tx, job.conversationId, job.agentId, { status: 'handed_off', reason: 'ai_error' }, now, 'ai', name);
        await this.routeToQueue(tx, job, { queueId, ctx: { now, timeZone: dir.timeZone, assignable: dir.assignable } }, now);
        return 'handed_off' as const;
      });
    }
    await this.db.withTenant((tx) => tx.update(aiConversationState).set({ attempts, processingStartedAt: null, nextAttemptAt: new Date(now.getTime() + Math.min(2 ** attempts * 15_000, MAX_BACKOFF_MS)), updatedAt: now }).where(this.mine(job)));
    return 'retry';
  }

  // ------------------------------------------------------------------ control por una persona (pausar y reanudar)

  /** Qué hace el agente en esta conversación, para la bandeja. 404 si la persona no puede ver la conversación. */
  async status(access: InboxAccess, conversationId: string): Promise<AgentStatusView> {
    const scope = scopeOf(access);
    const view: AgentStatusView = await this.db.withTenant(async (tx): Promise<AgentStatusView> => {
      const { c } = await loadConversation(tx, scope, conversationId);
      const agentId = await this.channelAgent(tx, conversationId);
      const [state] = await tx.select({ status: aiConversationState.status, reason: aiConversationState.reason, outcome: aiConversationState.lastOutcome }).from(aiConversationState).where(eq(aiConversationState.conversationId, conversationId)).limit(1);
      const agent = agentId ? ((await tx.select({ id: agents.id, name: agents.name, suggestions_enabled: agents.suggestionsEnabled }).from(agents).where(eq(agents.id, agentId)).limit(1))[0] ?? null) : null;
      if (!agent) return { agent: null, state: 'idle', reason: null, outcome: null, resume_blocked: null, can_control: false };
      const open = c.status !== 'closed';
      const unattended = await this.unattended(tx, c, agent.id);
      // Sin fila de estado el agente aún no intervino. Si una persona ya escribió después de la última asignación, la tarea NO lo atenderá: se muestra igual que si estuviera pausado (el mismo criterio de `claim`)
      const blocked = !state && unattended && (await this.humanBlocks(tx, conversationId));
      const effective = (state ? state.status : blocked ? 'paused' : unattended ? 'active' : 'idle') as AgentStatusView['state'];
      return { agent, state: effective, reason: state ? state.reason : blocked ? 'human_message' : null, outcome: state?.status === 'active' && state.outcome === 'out_of_hours' ? 'out_of_hours' : null, resume_blocked: null, can_control: access.canReply && open };
    });
    // Pausado por falta de créditos: reanudar solo sirve si ya hay créditos disponibles (el saldo se lee aparte, fuera de la transacción de la conversación)
    if (view.reason === 'no_credits' && view.state === 'paused' && view.can_control) {
      const w = await this.credits.summary();
      if (w.balance - w.held <= 0) return { ...view, resume_blocked: 'no_credits' };
    }
    return view;
  }

  /** Una persona toma el control: el agente deja de contestar en esta conversación. */
  async pauseByPerson(access: InboxAccess, conversationId: string): Promise<AgentStatusView> {
    const scope = scopeOf(access);
    const dir = await this.directory.current(); // identidad: ANTES de la transacción de negocio
    await this.db.withTenant(async (tx) => {
      const { c } = await loadConversation(tx, scope, conversationId, true);
      if (c.status === 'closed') throw new ConflictError('CONVERSATION_CLOSED', 'La conversación está finalizada');
      await this.pause(tx, conversationId);
      // ADR-101: quien toma el control de un lead de la IA se queda con él
      await this.seats.release(tx, conversationId, new Date(), dir, scope.userId);
    });
    return this.status(access, conversationId);
  }

  /** Una persona reanuda al agente: desde ahora contesta lo que escriba el cliente. */
  async resumeByPerson(access: InboxAccess, conversationId: string): Promise<AgentStatusView> {
    const scope = scopeOf(access);
    await this.db.withTenant(async (tx) => {
      const { c } = await loadConversation(tx, scope, conversationId, true);
      if (c.status === 'closed') throw new ConflictError('CONVERSATION_CLOSED', 'La conversación está finalizada');
      await this.resume(tx, conversationId);
    });
    return this.status(access, conversationId);
  }

  /** Pausa a mano al agente en esta conversación (la crea si el agente aún no había intervenido). */
  async pause(tx: TenantTx, conversationId: string): Promise<void> {
    const agentId = await this.channelAgent(tx, conversationId);
    if (!agentId) throw new ConflictError('NO_AGENT', 'Esta conexión no tiene un agente de IA');
    await this.ensureState(tx, conversationId, agentId);
    await this.setState(tx, conversationId, agentId, { status: 'paused', reason: 'manual' }, new Date(), 'manual');
  }

  /** Reanuda al agente: desde ahora contesta lo que escriba el cliente (lo anterior no se contesta). Solo lo hace una persona. */
  async resume(tx: TenantTx, conversationId: string, source: 'manual' | 'automation' = 'manual'): Promise<void> {
    const agentId = await this.channelAgent(tx, conversationId);
    if (!agentId) throw new ConflictError('NO_AGENT', 'Esta conexión no tiene un agente de IA activo');
    const now = new Date();
    const [prior] = await tx.select({ status: aiConversationState.status }).from(aiConversationState).where(eq(aiConversationState.conversationId, conversationId)).limit(1);
    await this.ensureState(tx, conversationId, agentId);
    const [last] = await tx.select({ at: sql<Date | null>`max(${messages.sentAt})` }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.direction, 'in')));
    await tx.update(aiConversationState).set({ resumedAt: now, handledUntil: last?.at ? new Date(last.at) : now, turns: 0, unsupportedStreak: 0, attempts: 0, nextAttemptAt: now, processingStartedAt: null }).where(eq(aiConversationState.conversationId, conversationId));
    await this.setState(tx, conversationId, agentId, { status: 'active', reason: null }, now, source);
    // Si no estaba pausado, el estado no cambia y `setState` no deja rastro: una automatización sí debe dejarlo (nota para el equipo y auditoría), porque es quien tomó la decisión
    if (source === 'automation' && (!prior || prior.status === 'active')) {
      const [conv] = await tx.select({ channelAccountId: conversations.channelAccountId }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
      const name = (await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1))[0]?.name ?? 'de IA';
      if (conv) await tx.insert(messages).values({ conversationId, channelAccountId: conv.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: `Una automatización activó al agente ${name}.`.slice(0, 2000), status: 'internal', sentAt: now });
      await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'ai_agent', oldValue: prior ? { status: prior.status, reason: null } : null, newValue: { status: 'active', reason: null }, source: 'automation' });
      this.realtime.touchHere(conversationId, {});
    }
  }

  /**
   * A qué conversación y con qué agente iría una automatización que activa al agente (M9.5, ADR-54): la conversación NO finalizada más reciente del contacto, con el agente activo de su conexión.
   * Solo lee (lo usan la acción y la prueba en seco, para decir lo mismo). Si el agente ya está activo en ella no hay nada que hacer.
   */
  async startTarget(tx: TenantTx, contactId: string): Promise<{ ok: true; conversationId: string; agentId: string } | { ok: false; reason: 'no_conversation' | 'no_agent' | 'already_active' }> {
    const [conv] = await tx
      .select({ id: conversations.id, status: conversations.status, ownerId: conversations.ownerId, queueId: conversations.queueId })
      .from(conversations)
      .where(and(eq(conversations.contactId, contactId), sql`${conversations.status} <> 'closed'`))
      .orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt))
      .limit(1);
    if (!conv) return { ok: false, reason: 'no_conversation' };
    const agentId = await this.channelAgent(tx, conv.id);
    if (!agentId) return { ok: false, reason: 'no_agent' };
    const [st] = await tx.select({ status: aiConversationState.status, resumedAt: aiConversationState.resumedAt }).from(aiConversationState).where(eq(aiConversationState.conversationId, conv.id)).limit(1);
    // Ya atiende: está activo y una persona lo reanudó, o nadie trabaja la conversación (sin asignar / pendiente) y no está pausado
    const unattended = await this.unattended(tx, conv, agentId);
    if ((!st && unattended) || (st?.status === 'active' && (st.resumedAt !== null || unattended))) return { ok: false, reason: 'already_active' };
    return { ok: true, conversationId: conv.id, agentId };
  }

  /** El agente activo de la conexión de la conversación (null si no hay o está apagado). */
  async channelAgent(tx: TenantTx, conversationId: string): Promise<string | null> {
    const res = await tx.execute(sql`SELECT a.id FROM conversations c JOIN agent_channels ac ON ac.channel_id = c.channel_account_id AND ac.organization_id = c.organization_id JOIN agents a ON a.id = ac.agent_id AND a.organization_id = ac.organization_id AND a.active AND a.deleted_at IS NULL WHERE c.id = ${conversationId} LIMIT 1`);
    return (res.rows as Array<{ id: string }>)[0]?.id ?? null;
  }

  // ------------------------------------------------------------------ interno

  /** ¿El agente atendería esta conversación sin que nadie lo reanude? El mismo criterio de `claim`. */
  private async unattended(tx: TenantTx, c: { status: string; ownerId: string | null; queueId: string | null }, agentId: string): Promise<boolean> {
    if (c.ownerId === agentId) return true;
    if (c.status !== 'unassigned' && c.status !== 'pending') return false;
    return c.ownerId === null || (await isAgentSeat(tx, c.ownerId)) || !(await queueHasSeat(tx, c.queueId));
  }

  private async ensureState(tx: TenantTx, conversationId: string, agentId: string): Promise<void> {
    await tx.insert(aiConversationState).values({ conversationId, agentId, createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
  }

  /** ¿Hay un mensaje humano posterior a la última asignación (o a la vinculación del agente)? Es lo que impide que el agente atienda una conversación sin fila de estado. */
  private async humanBlocks(tx: TenantTx, conversationId: string): Promise<boolean> {
    const res = await tx.execute(sql`SELECT 1 FROM messages h JOIN conversations c ON c.id = h.conversation_id AND c.organization_id = h.organization_id JOIN agent_channels ac ON ac.channel_id = c.channel_account_id AND ac.organization_id = c.organization_id WHERE h.conversation_id = ${conversationId} AND h.direction = 'out' AND h.sender_type = 'human' AND h.status <> 'internal' AND h.sent_at > GREATEST(COALESCE(c.assigned_at, '-infinity'::timestamptz), ac.created_at) LIMIT 1`);
    return res.rows.length > 0;
  }

  private async humanWroteSince(tx: TenantTx, conversationId: string, since: Date): Promise<boolean> {
    const res = await tx.execute(sql`SELECT 1 FROM messages h JOIN ai_conversation_state s ON s.conversation_id = h.conversation_id AND s.organization_id = h.organization_id JOIN conversations c ON c.id = h.conversation_id AND c.organization_id = h.organization_id JOIN agent_channels ac ON ac.channel_id = c.channel_account_id AND ac.organization_id = c.organization_id WHERE h.conversation_id = ${conversationId} AND h.direction = 'out' AND h.sender_type = 'human' AND h.status <> 'internal' AND h.sent_at > GREATEST(COALESCE(s.resumed_at, '-infinity'::timestamptz), COALESCE(c.assigned_at, '-infinity'::timestamptz), ac.created_at) AND h.sent_at >= ${new Date(since.getTime() - AGENT_LEASE_MS)} LIMIT 1`);
    return res.rows.length > 0;
  }

  /** Una nota interna del sistema en la conversación (lo que hizo el agente: guardar un dato, crear una tarea). */
  private async systemNote(tx: TenantTx, job: Claimed, body: string, now: Date): Promise<void> {
    await tx.insert(messages).values({ conversationId: job.conversationId, channelAccountId: job.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: body.slice(0, 2000), status: 'internal', sentAt: now });
    this.realtime.touchHere(job.conversationId, {});
  }

  /** Cambia el estado del agente en la conversación, con su nota interna, su auditoría y el aviso en vivo. */
  private async setState(tx: TenantTx, conversationId: string, agentId: string, to: { status: 'active' | 'paused' | 'handed_off'; reason: HandoffReason | PauseReason | null }, now: Date, source: 'manual' | 'automation' | 'ai', agentName?: string, outside?: 'device' | 'external'): Promise<void> {
    const [cur] = await tx.select({ status: aiConversationState.status, reason: aiConversationState.reason, version: aiConversationState.version }).from(aiConversationState).where(eq(aiConversationState.conversationId, conversationId)).for('update').limit(1);
    if (!cur || (cur.status === to.status && cur.reason === to.reason)) return;
    // Resumen del pase (si el agente lo tiene activado): se pide aquí y lo escribe la tarea, fuera de esta transacción. Con la IA caída o al reanudar no hay nada que resumir
    const summary =
      to.status === 'handed_off' && to.reason !== 'ai_error'
        ? { summaryNextAt: sql`CASE WHEN (SELECT a.handoff_summary_enabled FROM agents a WHERE a.id = ${agentId}) THEN ${now.toISOString()}::timestamptz END`, summaryAttempts: 0 }
        : to.status === 'active' || to.status === 'handed_off'
          ? { summaryNextAt: null }
          : {};
    await tx.update(aiConversationState).set({ status: to.status, reason: to.reason, version: cur.version + 1, emptyReplies: 0, lastOutcome: null, processingStartedAt: null, updatedAt: now, ...summary }).where(eq(aiConversationState.conversationId, conversationId));
    const [conv] = await tx.select({ channelAccountId: conversations.channelAccountId }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
    const name = agentName ?? (await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1))[0]?.name ?? 'de IA';
    if (conv) {
      const body = to.status === 'active' ? (source === 'automation' ? `Una automatización activó al agente ${name}.` : `Una persona reanudó al agente ${name}.`) : to.reason ? handoffNote(name, to.reason, outside) : null;
      if (body) await tx.insert(messages).values({ conversationId, channelAccountId: conv.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: body.slice(0, 2000), status: 'internal', sentAt: now });
    }
    await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'ai_agent', oldValue: { status: cur.status, reason: cur.reason }, newValue: { status: to.status, reason: to.reason }, source });
    this.realtime.touchHere(conversationId, {});
  }

  /** Inserta las respuestas del agente como mensajes `ai` en cola, DESPUÉS del último mensaje del cliente, y mueve la última actividad de la conversación. */
  private async sendReplies(tx: TenantTx, job: Claimed, replies: readonly string[], newest: Date, now: Date): Promise<{ ids: string[]; lastAt: Date }> {
    const base = Math.max(now.getTime(), newest.getTime() + 1);
    let last = base;
    const ids: string[] = [];
    for (const [i, body] of replies.entries()) {
      last = base + i;
      const [m] = await tx
        .insert(messages)
        .values({ conversationId: job.conversationId, channelAccountId: job.channelAccountId, direction: 'out', senderType: 'ai', kind: 'text', body, status: 'queued', sentAt: new Date(last), attempts: 0, nextAttemptAt: now, meta: { agent_id: job.agentId } })
        .returning({ id: messages.id });
      ids.push(m!.id);
      this.realtime.touchHere(job.conversationId, { message: { id: m!.id, kind: 'created' } });
    }
    await tx.update(conversations).set({ lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${new Date(last)}::timestamptz), ${new Date(last)}::timestamptz)`, updatedAt: now }).where(eq(conversations.id, job.conversationId));
    return { ids, lastAt: new Date(last) };
  }
}

