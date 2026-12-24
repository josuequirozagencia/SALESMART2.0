-- ADR-99 «Seguimiento por etapa del pipeline»: el mismo motor gana una secuencia por agente y etapa (llave `stage:<id>` en `scenario`). Las cadenas guardan con qué secuencia corren. Compatible con el
-- código anterior (el índice único de las secuencias no cambia), así que puede aplicarse antes de desplegar. Las filas que existen son todas `stopped_replying` sin etapa.
ALTER TABLE "agent_follow_up_chains" DROP CONSTRAINT "agent_follow_up_chains_origin_valid";--> statement-breakpoint
ALTER TABLE "agent_follow_up_runs" DROP CONSTRAINT "agent_follow_up_runs_scenario_valid";--> statement-breakpoint
ALTER TABLE "agent_follow_ups" DROP CONSTRAINT "agent_follow_ups_scenario_valid";--> statement-breakpoint
DROP INDEX "agent_follow_up_runs_one_pending_uq";--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD COLUMN "follow_up_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_follow_ups" ADD COLUMN "stage_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_follow_ups" ADD COLUMN "include_attended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_follow_up_fk" FOREIGN KEY ("organization_id","follow_up_id") REFERENCES "public"."agent_follow_ups"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_follow_ups" ADD CONSTRAINT "agent_follow_ups_stage_fk" FOREIGN KEY ("organization_id","stage_id") REFERENCES "public"."pipeline_stages"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_follow_up_runs_one_pending_uq" ON "agent_follow_up_runs" USING btree ("organization_id","conversation_id") WHERE "agent_follow_up_runs"."status" = 'pending';--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_origin_valid" CHECK ("agent_follow_up_chains"."origin" IN ('auto', 'manual', 'form', 'stage'));--> statement-breakpoint
ALTER TABLE "agent_follow_up_runs" ADD CONSTRAINT "agent_follow_up_runs_scenario_valid" CHECK ("agent_follow_up_runs"."scenario" IN ('stopped_replying', 'stage'));--> statement-breakpoint
ALTER TABLE "agent_follow_ups" ADD CONSTRAINT "agent_follow_ups_scenario_valid" CHECK (("agent_follow_ups"."stage_id" IS NULL AND "agent_follow_ups"."scenario" = 'stopped_replying') OR ("agent_follow_ups"."stage_id" IS NOT NULL AND "agent_follow_ups"."scenario" = 'stage:' || "agent_follow_ups"."stage_id"::text));