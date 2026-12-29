import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { agents, aiConversationState, conversations, Database, messages } from '../../../db';
import type { AppLogger } from '../../../logger';
import { TenantContext } from '../../../tenant';
import { APP_LOGGER } from '../../../tokens';
import { AiPricingService } from '../../platform';
import { RealtimeService } from '../../realtime';
import { estimateInputTokens } from '../agents/agent-chat';
import { AiCreditsService } from '../ai-credits.service';
import { AiGateway } from '../ai-gateway.service';
import type { ChatMessage } from '../ai.ports';
import { creditsFor } from '../credits';
import { SUMMARY_MAX_TOKENS, SUMMARY_MESSAGES, SUMMARY_SYSTEM, SUMMARY_TEMPERATURE, summaryNote, summaryPrompt, transcriptOf } from './handoff-summary';

export const SUMMARY_BATCH = 3;
/** Un resumen «tomado» hace más que esto (el proceso murió) se retoma. */
const LEASE_MS = 3 * 60_000;
const MAX_ATTEMPTS = 3;
/** Sin créditos o sin clave no se insiste: el resumen solo sirve recién hecho el pase. */
const NO_RETRY = new Set(['AI_NO_CREDITS', 'not_configured', 'rejected']);

/**
 * Escribe el resumen de las conversaciones que el agente de IA acaba de pasar a una persona: una nota interna, nunca un mensaje al cliente. El pase ya ocurrió (no espera a esto); si la IA falla o no
 * hay créditos, simplemente no hay resumen. No entran las notas internas ni se añade el teléfono del cliente, y el texto no se registra en los registros del servidor.
 */
@Injectable()
export class HandoffSummaryService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AiGateway) private readonly gateway: AiGateway,
    @Inject(AiCreditsService) private readonly credits: AiCreditsService,
    @Inject(AiPricingService) private readonly pricing: AiPricingService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /** Procesa los resúmenes pendientes de la empresa del contexto. Devuelve cuántos tomó. */
  async runDue(now: Date, batch = SUMMARY_BATCH): Promise<number> {
    let touched = 0;
    for (let i = 0; i < batch; i++) {
      const job = await this.claim(now);
      if (!job) break;
      touched += 1;
      try {
        await this.write(job, now);
      } catch (e) {
        await this.failed(job, e, now);
      }
    }
    return touched;
  }

  private claim(now: Date): Promise<{ conversationId: string; agentId: string; attempts: number; until: Date } | null> {
    return this.db.withTenant(async (tx) => {
      const [r] = await tx
        .select({ conversationId: aiConversationState.conversationId, agentId: aiConversationState.agentId, attempts: aiConversationState.summaryAttempts })
        .from(aiConversationState)
        .where(sql`${aiConversationState.summaryNextAt} <= ${now.toISOString()}::timestamptz`)
        .orderBy(aiConversationState.summaryNextAt)
        .limit(1)
        .for('update', { skipLocked: true });
      if (!r) return null;
      const until = new Date(now.getTime() + LEASE_MS);
      await tx.update(aiConversationState).set({ summaryNextAt: until }).where(eq(aiConversationState.conversationId, r.conversationId));
      return { ...r, until };
    });
  }

  private async write(job: { conversationId: string; agentId: string }, now: Date): Promise<void> {
    const ctx = await this.db.withTenant(async (tx) => {
      const [c] = await tx.select({ status: conversations.status, deletedAt: conversations.deletedAt }).from(conversations).where(eq(conversations.id, job.conversationId)).limit(1);
      const [agent] = await tx.select({ name: agents.name, model: agents.model }).from(agents).where(eq(agents.id, job.agentId)).limit(1);
      if (!c || c.deletedAt || c.status === 'closed' || !agent) return null;
      const recent = await tx
        .select({ direction: messages.direction, kind: messages.kind, body: messages.body, transcript: sql<string | null>`${messages.meta}->'transcript'->>'text'`, status: messages.status })
        .from(messages)
        .where(and(eq(messages.conversationId, job.conversationId), sql`${messages.status} <> 'internal'`, sql`${messages.kind} <> 'note'`, sql`${messages.meta}->'deleted' IS NULL`))
        .orderBy(desc(messages.sentAt), desc(messages.id))
        .limit(SUMMARY_MESSAGES);
      return { agent, transcript: transcriptOf([...recent].reverse()) };
    });
    if (!ctx || ctx.transcript === '') return this.done(job.conversationId);

    const price = await this.gateway.chatPrice(ctx.agent.model);
    if (!price) return this.done(job.conversationId);
    const rate = await this.pricing.resolve(TenantContext.current().organizationId);
    const prompt: ChatMessage[] = [
      { role: 'system', content: SUMMARY_SYSTEM },
      { role: 'user', content: summaryPrompt(ctx.transcript) },
    ];
    const worstUsd = (estimateInputTokens(prompt) * price.usdPer1mInput + SUMMARY_MAX_TOKENS * price.usdPer1mOutput) / 1_000_000;
    const ref = `Resumen de ${ctx.agent.name}`.slice(0, 200);
    const { holdId } = await this.credits.reserve({ credits: Math.max(1, creditsFor(worstUsd, rate.marginPct, rate.usdPerCredit)), kind: 'summary', ref });
    let out;
    try {
      out = await this.gateway.chat({ model: ctx.agent.model, messages: prompt, temperature: SUMMARY_TEMPERATURE, maxTokens: SUMMARY_MAX_TOKENS });
    } catch (e) {
      await this.credits.release(holdId);
      throw e;
    }
    await this.credits.settle(holdId, { costUsd: out.costUsd, ref });

    await this.db.withTenant(async (tx) => {
      const [c] = await tx.select({ channelAccountId: conversations.channelAccountId, status: conversations.status, deletedAt: conversations.deletedAt }).from(conversations).where(eq(conversations.id, job.conversationId)).for('update').limit(1);
      const [state] = await tx.select({ pending: aiConversationState.summaryNextAt }).from(aiConversationState).where(eq(aiConversationState.conversationId, job.conversationId)).for('update').limit(1);
      // Mientras el modelo pensaba pudieron reanudar al agente (ya no hay pase que resumir) o finalizar el chat
      if (!state?.pending || !c || c.deletedAt || c.status === 'closed') return;
      if (out.text.trim() !== '') {
        await tx.insert(messages).values({ conversationId: job.conversationId, channelAccountId: c.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: summaryNote(ctx.agent.name, out.text), status: 'internal', sentAt: now, meta: { handoff_summary: true, agent_id: job.agentId } });
        this.realtime.touchHere(job.conversationId, {});
      }
      await tx.update(aiConversationState).set({ summaryNextAt: null }).where(eq(aiConversationState.conversationId, job.conversationId));
    });
  }

  private async done(conversationId: string): Promise<void> {
    await this.db.withTenant((tx) => tx.update(aiConversationState).set({ summaryNextAt: null }).where(eq(aiConversationState.conversationId, conversationId)));
  }

  private async failed(job: { conversationId: string; agentId: string; attempts: number }, e: unknown, now: Date): Promise<void> {
    const code = (e as { code?: string } | null)?.code ?? '';
    const attempts = job.attempts + 1;
    const giveUp = NO_RETRY.has(code) || attempts >= MAX_ATTEMPTS;
    if (giveUp) this.log.warn({ org_id: TenantContext.current().organizationId, conversation_id: job.conversationId, agent_id: job.agentId, reason: code || 'error' }, 'agente de IA: no se escribió el resumen del pase');
    await this.db.withTenant((tx) =>
      tx.update(aiConversationState).set({ summaryAttempts: attempts, summaryNextAt: giveUp ? null : new Date(now.getTime() + attempts * 30_000) }).where(and(eq(aiConversationState.conversationId, job.conversationId), sql`${aiConversationState.summaryNextAt} IS NOT NULL`)),
    );
  }
}
