-- ADR-100 «Tope de mensajes automáticos por contacto y plantilla alternativa»: tabla `send_limits` (vacía = sin tope), motivo `frequency_cap` en campañas y plantilla alternativa por paso de seguimiento.
-- Compatible con el código anterior (solo añade y amplía), así que puede aplicarse antes de desplegar.
CREATE TABLE "send_limits" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"per_day" integer,
	"per_week" integer,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "send_limits_pk" PRIMARY KEY("organization_id"),
	CONSTRAINT "send_limits_per_day_valid" CHECK ("send_limits"."per_day" IS NULL OR "send_limits"."per_day" BETWEEN 1 AND 20),
	CONSTRAINT "send_limits_per_week_valid" CHECK ("send_limits"."per_week" IS NULL OR "send_limits"."per_week" BETWEEN 1 AND 50)
);
--> statement-breakpoint
ALTER TABLE "send_limits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "campaign_recipients" DROP CONSTRAINT "campaign_recipients_skip_valid";--> statement-breakpoint
ALTER TABLE "agent_follow_up_step_templates" ADD COLUMN "backup_template_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_follow_up_step_templates" ADD COLUMN "backup_params" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "send_limits" ADD CONSTRAINT "send_limits_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_follow_up_step_templates" ADD CONSTRAINT "agent_follow_up_step_templates_backup_fk" FOREIGN KEY ("organization_id","backup_template_id") REFERENCES "public"."message_templates"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_skip_valid" CHECK (("campaign_recipients"."status" = 'skipped') = ("campaign_recipients"."skip_reason" IS NOT NULL) AND ("campaign_recipients"."skip_reason" IS NULL OR "campaign_recipients"."skip_reason" IN ('revoked', 'no_consent', 'no_phone', 'duplicate', 'out_of_scope', 'excluded', 'missing_variable', 'cancelled', 'frequency_cap')));--> statement-breakpoint
CREATE POLICY "send_limits_tenant_isolation" ON "send_limits" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- RLS FORZADA (ADR-24) y permisos de la tabla nueva (de NEGOCIO, solo app_rw, sin DELETE).
ALTER TABLE "send_limits" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "send_limits" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "send_limits" TO "app_rw";
