import { Inject, Injectable } from '@nestjs/common';
import { gt, sql } from 'drizzle-orm';
import { agentTestRuns, Database } from '../../../db';
import { ConflictError } from '../../../errors';
import { TenantContext } from '../../../tenant';
import { AiLimitsService } from '../../platform';
import { AgentTurnService, FRAGMENTS_PER_TURN } from './agent-turn.service';
import { AgentToolsService } from '../tools/agent-tools.service';
import { ProductShareService } from '../tools/product-share.service';
import { hasTools, withClientDay } from '../tools/tool-defs';
import { AgentsService } from './agents.service';
import type { TestTurnDto } from './agents.dto';

export { FRAGMENTS_PER_TURN };

export interface TurnView {
  /** Lo que respondería el agente: uno o varios mensajes (según «dividir respuestas»). */
  replies: string[];
  /** «Qué hizo el agente» para este turno. */
  trace: {
    search: { query: string; grounded: boolean; results: Array<{ document: string; score: number }> };
    missing_variables: string[];
    model: { name: string; tokens_in: number; tokens_out: number };
    split: boolean;
    trimmed: boolean;
    /** Lo que el agente HABRÍA hecho con sus herramientas (en la prueba no se escribe nada). */
    tool_calls: Array<{ tool: string; outcome: string; detail: string }>;
    /** Productos con fotos que se le ofrecieron en este turno (V26): 0 si no se eligió departamento o no hay qué ofrecer. */
    catalog_products: number;
  };
  /** Las fotos que HABRÍA enviado después de la respuesta, en orden (V26). La miniatura se pide a la biblioteca. */
  photos: Array<{ asset_id: string; product: string; caption: string }>;
  /** Por qué en vivo no habrían salido las fotos que pidió (pase a una persona o sin texto); null si no aplica. */
  photos_blocked: string | null;
  /** Créditos que costó el turno (búsqueda y respuesta). */
  credits_used: number;
  /** Mensajes de prueba que le quedan hoy a la empresa. */
  remaining_today: number;
  contact: { id: string; name: string } | null;
}

/**
 * Simulador de prueba de un agente (M8.4, ADR-20/53): un turno de conversación con el modelo y las instrucciones GUARDADAS del agente, para ver cómo respondería antes de activarlo. **No envía mensajes ni
 * crea contactos ni conversaciones**: el contacto de «probar como» solo se lee para llenar las variables. El turno lo ejecuta el motor común (`AgentTurnService`, el mismo del agente en vivo); aquí se agrega
 * el tope diario y el registro de metadatos (nunca el texto). La conversación la lleva la pantalla (se manda el historial reciente).
 */
@Injectable()
export class AgentTestService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AgentsService) private readonly agents: AgentsService,
    @Inject(AgentTurnService) private readonly turns: AgentTurnService,
    @Inject(AgentToolsService) private readonly tools: AgentToolsService,
    @Inject(AiLimitsService) private readonly limits: AiLimitsService,
    @Inject(ProductShareService) private readonly share: ProductShareService,
  ) {}

  async turn(agentId: string, input: TestTurnDto): Promise<TurnView> {
    const settings = await this.agents.runtimeSettings(agentId); // 404 antes de gastar nada
    const max = (await this.limits.resolve()).testsPerDay; // ADR-53, decisión 11: evita abuso y gasto sin control; el tope lo fija el Súper Admin
    const used = await this.usedToday();
    if (used >= max) throw new ConflictError('AGENT_TEST_LIMIT', `Llegaste al máximo de ${max} mensajes de prueba en 24 horas: inténtalo más tarde`);
    const userId = TenantContext.current().userId ?? null;
    // V26 · 26.4: «como cliente del departamento…»: el catálogo que vería en vivo (404 antes de gastar si el departamento no existe)
    const preview = input.queue_id ? await this.share.preview({ queueId: input.queue_id, contactId: input.contact_id ?? null, enabled: settings.shareProductsEnabled, sharePrices: settings.sharePrices, clientText: [...(input.history ?? []).filter((h) => h.role === 'user').map((h) => h.text), input.message].join('\n') }) : null;
    // Las herramientas se ofrecen igual que en vivo, pero en la prueba solo se VALIDAN: no se escribe nada (dryRun)
    const base = await this.tools.qualifyFor(await this.tools.stageFor(await this.tools.nameFor(await this.tools.configFor(agentId), input.contact_id ?? null), input.contact_id ?? null), input.contact_id ?? null);
    const dated = withClientDay(base, input.message, new Date());
    const config = preview ? { ...dated, photos: { catalog: preview.catalog, currency: preview.currency } } : dated;
    const tools = hasTools(config) ? { config, execute: (call: Parameters<AgentToolsService['execute']>[2]) => this.tools.execute(config, { agentId, agentName: settings.name, conversationId: null, contactId: input.contact_id ?? null, dryRun: true, now: new Date(), preview, queueId: input.queue_id ?? null }, call) } : undefined;
    const r = await this.turns.run({ agentId, message: input.message, history: input.history ?? [], contactId: input.contact_id ?? null, kind: 'test', ...(tools ? { tools } : {}) });
    await this.db.withTenant((tx) => tx.insert(agentTestRuns).values({ agentId, userId, grounded: r.grounded, hits: r.hits, tokensIn: r.model.tokensIn, tokensOut: r.model.tokensOut, credits: r.creditsUsed, createdAt: new Date() }));
    // Las mismas reglas que en vivo: nunca fotos sin texto ni con pase a una persona
    const asked = preview?.chosen ?? [];
    const blocked = asked.length === 0 ? null : r.transfer ? 'la conversación pasaría a una persona' : r.replies.length === 0 ? 'el agente no escribió una respuesta' : null;
    return {
      photos: blocked ? [] : asked.map((p) => ({ asset_id: p.assetId, product: p.productName, caption: p.caption })),
      photos_blocked: blocked,
      replies: r.replies,
      trace: { search: { query: r.search.query, grounded: r.grounded, results: r.search.results }, missing_variables: r.missingVariables, model: { name: r.model.name, tokens_in: r.model.tokensIn, tokens_out: r.model.tokensOut }, split: r.replies.length > 1, trimmed: r.trimmed, tool_calls: r.toolCalls.map((c) => ({ tool: c.tool, outcome: c.outcome, detail: c.detail })), catalog_products: preview?.catalog.length ?? 0 },
      credits_used: r.creditsUsed,
      remaining_today: Math.max(max - used - 1, 0),
      contact: r.contact,
    };
  }

  private async usedToday(): Promise<number> {
    return this.db.withTenant(async (tx) => {
      const [r] = await tx.select({ n: sql<number>`count(*)::int` }).from(agentTestRuns).where(gt(agentTestRuns.createdAt, new Date(Date.now() - 24 * 3_600_000)));
      return r?.n ?? 0;
    });
  }
}
