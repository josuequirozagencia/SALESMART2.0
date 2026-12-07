CREATE TABLE "agent_appointment_types" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"agent_id" uuid NOT NULL,
	"type_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_appointment_types_pk" PRIMARY KEY("organization_id","agent_id","type_id")
);
--> statement-breakpoint
ALTER TABLE "agent_appointment_types" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_tool_calls" DROP CONSTRAINT "ai_tool_calls_tool_valid";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "agenda_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "agenda_mode" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "agenda_id" uuid;--> statement-breakpoint
ALTER TABLE "ai_limits" ADD COLUMN "agenda_actions_per_conversation" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_appointment_types" ADD CONSTRAINT "agent_appointment_types_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "public"."agents"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_appointment_types" ADD CONSTRAINT "agent_appointment_types_type_fk" FOREIGN KEY ("organization_id","type_id") REFERENCES "public"."appointment_types"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_appointment_types_type_idx" ON "agent_appointment_types" USING btree ("organization_id","type_id");--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_agenda_fk" FOREIGN KEY ("organization_id","agenda_id") REFERENCES "public"."agendas"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_agenda_mode_valid" CHECK ("agents"."agenda_mode" IN ('owner', 'shared') AND (("agents"."agenda_mode" = 'shared') = ("agents"."agenda_id" IS NOT NULL)));--> statement-breakpoint
ALTER TABLE "ai_limits" ADD CONSTRAINT "ai_limits_agenda_actions_valid" CHECK ("ai_limits"."agenda_actions_per_conversation" >= 1 AND "ai_limits"."agenda_actions_per_conversation" <= 20);--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ADD CONSTRAINT "ai_tool_calls_tool_valid" CHECK ("ai_tool_calls"."tool" IN ('update_contact_fields', 'create_task', 'transfer_to_person', 'share_product_photos', 'check_availability', 'book_appointment', 'reschedule_appointment', 'cancel_appointment'));--> statement-breakpoint
CREATE POLICY "agent_appointment_types_tenant_isolation" ON "agent_appointment_types" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- V28 · PR 6 (ADR-79): la IA que agenda. Tabla de enlace de tipos permitidos por agente (RLS forzada; solo SELECT, INSERT y DELETE para app_rw, como agent_documents) y tope de acciones de agenda por conversación.
ALTER TABLE "agent_appointment_types" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "agent_appointment_types" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "agent_appointment_types" TO "app_rw";
