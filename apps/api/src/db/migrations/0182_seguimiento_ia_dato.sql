-- ADR-87 «Seguimiento de la IA como dato»: una fila por CADENA de seguimiento de una conversación (la lista, los filtros, las reglas y los reportes la consultan), el interruptor «arrancar sola» del agente y el aviso «el cliente respondió a tu seguimiento».
-- Los pasos de siempre (`agent_follow_up_runs`) pasan a pertenecer a una cadena; las cadenas que ya existen se reconstruyen de sus pasos. Hacia adelante, sin DELETE.
--> statement-breakpoint
CREATE TABLE "agent_follow_up_chains" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"origin" text DEFAULT 'auto' NOT NULL,
	"activated_by" uuid,
	"status" text DEFAULT 'active' NOT NULL,
	"total_steps" smallint NOT NULL,
	"last_step_sent" smallint DEFAULT 0 NOT NULL,
	"next_send_at" timestamp with time zone,
	"silence_kind" text NOT NULL,
	"chain_inbound_at" timestamp with time zone NOT NULL,
	"ended_reason" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"replied_at" timestamp with time zone,
	"replied_step" smallint,
	"recovered" boolean DEFAULT false NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_by" uuid,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_follow_up_chains_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "agent_follow_up_chains_origin_valid" CHECK ("agent_follow_up_chains"."origin" IN ('auto', 'manual')),
	CONSTRAINT "agent_follow_up_chains_status_valid" CHECK ("agent_follow_up_chains"."status" IN ('active', 'paused', 'finished_no_reply', 'replied', 'cancelled')),
	CONSTRAINT "agent_follow_up_chains_silence_valid" CHECK ("agent_follow_up_chains"."silence_kind" IN ('never_replied', 'stopped_replying')),
	CONSTRAINT "agent_follow_up_chains_steps_valid" CHECK ("agent_follow_up_chains"."total_steps" BETWEEN 1 AND 5 AND "agent_follow_up_chains"."last_step_sent" BETWEEN 0 AND "agent_follow_up_chains"."total_steps"),
	CONSTRAINT "agent_follow_up_chains_reason_len" CHECK ("agent_follow_up_chains"."ended_reason" IS NULL OR length("agent_follow_up_chains"."ended_reason") <= 80),
	CONSTRAINT "agent_follow_up_chains_live_shape" CHECK (("agent_follow_up_chains"."status" IN ('active', 'paused')) = ("agent_follow_up_chains"."ended_at" IS NULL)),
	CONSTRAINT "agent_follow_up_chains_paused_shape" CHECK (("agent_follow_up_chains"."status" = 'paused') = ("agent_follow_up_chains"."paused_at" IS NOT NULL)),
	CONSTRAINT "agent_follow_up_chains_replied_shape" CHECK ("agent_follow_up_chains"."status" <> 'replied' OR ("agent_follow_up_chains"."replied_at" IS NOT NULL AND "agent_follow_up_chains"."replied_step" IS NOT NULL)),
	CONSTRAINT "agent_follow_up_chains_manual_shape" CHECK ("agent_follow_up_chains"."origin" <> 'manual' OR "agent_follow_up_chains"."activated_by" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "agent_follow_up_chains_tenant_isolation" ON "agent_follow_up_chains" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());
--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "agent_follow_up_chains" FROM PUBLIC, "app_platform", "app_identity";
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "agent_follow_up_chains" TO "app_rw";
--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_activated_by_users_id_fk" FOREIGN KEY ("activated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_paused_by_users_id_fk" FOREIGN KEY ("paused_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "public"."agents"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "public"."conversations"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "public"."contacts"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_follow_up_chains_current_uq" ON "agent_follow_up_chains" USING btree ("organization_id","conversation_id") WHERE "agent_follow_up_chains"."is_current";
--> statement-breakpoint
CREATE INDEX "agent_follow_up_chains_status_idx" ON "agent_follow_up_chains" USING btree ("organization_id","status") WHERE "agent_follow_up_chains"."is_current";
--> statement-breakpoint
CREATE INDEX "agent_follow_up_chains_contact_idx" ON "agent_follow_up_chains" USING btree ("organization_id","contact_id") WHERE "agent_follow_up_chains"."is_current";
--> statement-breakpoint
CREATE INDEX "agent_follow_up_chains_agent_idx" ON "agent_follow_up_chains" USING btree ("organization_id","agent_id","started_at");
--> statement-breakpoint
ALTER TABLE "agent_follow_up_runs" ADD COLUMN "chain_id" uuid;
--> statement-breakpoint
ALTER TABLE "agent_follow_ups" ADD COLUMN "auto_start" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
-- Cadenas históricas, empresa por empresa (con RLS forzada, una lectura sin app.org_id no ve filas). El id sale de la conversación y de la clave de la cadena: repetir la migración no duplica.
-- Estado: con un paso pendiente, «activa»; si el cliente respondió, «respondió»; si algo la cortó, «cancelada» con su motivo; si corrió completa sin respuesta, «terminó sin respuesta». Solo la última cadena de cada conversación es la vigente.
DO $$ DECLARE o RECORD; BEGIN
  FOR o IN SELECT "id" FROM "organizations" LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    INSERT INTO "agent_follow_up_chains" ("id", "conversation_id", "contact_id", "agent_id", "origin", "status", "total_steps", "last_step_sent", "next_send_at", "silence_kind", "chain_inbound_at", "ended_reason", "started_at", "ended_at", "replied_at", "replied_step", "recovered", "is_current", "created_at", "updated_at")
    SELECT
      md5(g."conversation_id"::text || '|' || g."chain_inbound_at"::text)::uuid,
      g."conversation_id", c."contact_id", g."agent_id", 'auto',
      g."status", g."total_steps", g."last_sent", g."next_at", 'stopped_replying', g."chain_inbound_at",
      g."ended_reason", g."started_at",
      CASE WHEN g."status" IN ('active', 'paused') THEN NULL ELSE g."last_at" END,
      CASE WHEN g."status" = 'replied' THEN g."last_at" ELSE NULL END,
      CASE WHEN g."status" = 'replied' THEN g."last_sent" ELSE NULL END,
      false,
      g."chain_inbound_at" = max(g."chain_inbound_at") OVER (PARTITION BY g."conversation_id"),
      g."started_at", g."last_at"
    FROM (
      SELECT
        r."conversation_id", r."chain_inbound_at",
        (array_agg(r."agent_id" ORDER BY r."step_position"))[1] AS "agent_id",
        CASE
          WHEN bool_or(r."status" = 'pending') THEN 'active'
          WHEN bool_or(r."status" = 'cancelled' AND r."reason" = 'client_replied') THEN 'replied'
          WHEN bool_or(r."status" = 'cancelled' OR (r."status" = 'skipped' AND r."reason" IN ('window_closed', 'no_credits', 'channel_unavailable', 'daily_limit', 'attachment_unavailable', 'attachment_infected'))) THEN 'cancelled'
          ELSE 'finished_no_reply'
        END AS "status",
        CASE
          WHEN bool_or(r."status" = 'pending') THEN NULL
          WHEN bool_or(r."status" = 'cancelled' AND r."reason" = 'client_replied') THEN 'client_replied'
          WHEN bool_or(r."status" = 'cancelled') THEN coalesce((array_agg(r."reason") FILTER (WHERE r."status" = 'cancelled'))[1], 'agent_unavailable')
          WHEN bool_or(r."status" = 'skipped' AND r."reason" IN ('window_closed', 'no_credits', 'channel_unavailable', 'daily_limit', 'attachment_unavailable', 'attachment_infected')) THEN (array_agg(r."reason") FILTER (WHERE r."status" = 'skipped' AND r."reason" IN ('window_closed', 'no_credits', 'channel_unavailable', 'daily_limit', 'attachment_unavailable', 'attachment_infected')))[1]
          ELSE 'sequence_finished'
        END AS "ended_reason",
        least(5, greatest(1, max(r."step_position"), coalesce((SELECT count(*) FROM "agent_follow_up_steps" s JOIN "agent_follow_ups" f ON f."id" = s."follow_up_id" AND f."organization_id" = s."organization_id" WHERE f."organization_id" = o."id" AND f."agent_id" = (array_agg(r."agent_id" ORDER BY r."step_position"))[1]), 0)))::smallint AS "total_steps",
        coalesce(max(r."step_position") FILTER (WHERE r."status" = 'sent'), 0)::smallint AS "last_sent",
        max(r."due_at") FILTER (WHERE r."status" = 'pending') AS "next_at",
        min(r."created_at") AS "started_at",
        coalesce(max(r."processed_at"), max(r."updated_at")) AS "last_at"
      FROM "agent_follow_up_runs" r
      WHERE r."organization_id" = o."id"
      GROUP BY r."conversation_id", r."chain_inbound_at"
    ) g
    JOIN "conversations" c ON c."organization_id" = o."id" AND c."id" = g."conversation_id"
    ON CONFLICT DO NOTHING;
    UPDATE "agent_follow_up_runs" r SET "chain_id" = md5(r."conversation_id"::text || '|' || r."chain_inbound_at"::text)::uuid
      WHERE r."organization_id" = o."id" AND r."chain_id" IS NULL;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
--> statement-breakpoint
ALTER TABLE "agent_follow_up_runs" ALTER COLUMN "chain_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_follow_up_runs" ADD CONSTRAINT "agent_follow_up_runs_chain_fk" FOREIGN KEY ("organization_id","chain_id") REFERENCES "public"."agent_follow_up_chains"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "agent_follow_up_runs_chain_idx" ON "agent_follow_up_runs" USING btree ("organization_id","chain_id");
--> statement-breakpoint
-- «El cliente respondió a tu seguimiento»: un aviso por persona y mensaje, con su conversación y su mensaje.
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_type_valid";
--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_follow_up_uq" ON "notifications" USING btree ("organization_id","user_id","message_id") WHERE "notifications"."type" = 'follow_up_replied';
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_follow_up_shape" CHECK ("notifications"."type" <> 'follow_up_replied' OR ("notifications"."conversation_id" IS NOT NULL AND "notifications"."message_id" IS NOT NULL AND "notifications"."task_id" IS NULL AND "notifications"."sale_id" IS NULL AND "notifications"."appointment_id" IS NULL));
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_type_valid" CHECK ("notifications"."type" IN ('mention', 'task_assigned', 'task_due', 'calendar_reconnect', 'sale_created', 'connection_health', 'appointment_unassigned', 'appointment_assigned', 'appointment_changed', 'appointment_clash', 'follow_up_replied'));
