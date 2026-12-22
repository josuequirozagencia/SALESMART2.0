-- Plantilla de respaldo en los pasos del seguimiento del agente (ADR-94). Tabla de NEGOCIO: RLS forzada y solo app_rw.
-- Lleva DELETE, como `agent_follow_up_steps`: es configuración que se reemplaza entera al guardar la secuencia, no historial.
CREATE TABLE "agent_follow_up_step_templates" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"follow_up_id" uuid NOT NULL,
	"step_position" smallint NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"template_id" uuid NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_follow_up_step_templates_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "agent_follow_up_step_templates_position_valid" CHECK ("agent_follow_up_step_templates"."step_position" BETWEEN 1 AND 5)
);
--> statement-breakpoint
ALTER TABLE "agent_follow_up_step_templates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_follow_up_step_templates" ADD CONSTRAINT "agent_follow_up_step_templates_follow_up_fk" FOREIGN KEY ("organization_id","follow_up_id") REFERENCES "public"."agent_follow_ups"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_follow_up_step_templates" ADD CONSTRAINT "agent_follow_up_step_templates_channel_fk" FOREIGN KEY ("organization_id","channel_account_id") REFERENCES "public"."channel_accounts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_follow_up_step_templates" ADD CONSTRAINT "agent_follow_up_step_templates_template_fk" FOREIGN KEY ("organization_id","template_id") REFERENCES "public"."message_templates"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_follow_up_step_templates_slot_uq" ON "agent_follow_up_step_templates" USING btree ("organization_id","follow_up_id","step_position","channel_account_id");--> statement-breakpoint
CREATE POLICY "agent_follow_up_step_templates_tenant_isolation" ON "agent_follow_up_step_templates" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- RLS FORZADA (ADR-24): ni el dueño de las tablas la elude fuera de las migraciones.
ALTER TABLE "agent_follow_up_step_templates" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "agent_follow_up_step_templates" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "agent_follow_up_step_templates" TO "app_rw";
