-- ADR-102 «Calificación de prospectos»: tabla `contact_qualifications` (una calificación vigente por contacto), opciones del agente y la herramienta `qualify_prospect`.
-- Compatible con el código anterior (solo añade y amplía), así que puede aplicarse antes de desplegar.
CREATE TABLE "contact_qualifications" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"contact_id" uuid NOT NULL,
	"interest" text NOT NULL,
	"wants_schedule" boolean DEFAULT false NOT NULL,
	"wants_price" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"marked_by" uuid,
	"agent_id" uuid,
	"conversation_id" uuid,
	"message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "contact_qualifications_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "contact_qualifications_interest_len" CHECK (length(btrim("contact_qualifications"."interest")) BETWEEN 1 AND 120),
	CONSTRAINT "contact_qualifications_wants_something" CHECK ("contact_qualifications"."wants_schedule" OR "contact_qualifications"."wants_price"),
	CONSTRAINT "contact_qualifications_source_valid" CHECK ("contact_qualifications"."source" IN ('ai', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "contact_qualifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_tool_calls" DROP CONSTRAINT "ai_tool_calls_tool_valid";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "qualify_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "qualify_notes" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "contact_qualifications" ADD CONSTRAINT "contact_qualifications_marked_by_users_id_fk" FOREIGN KEY ("marked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_qualifications" ADD CONSTRAINT "contact_qualifications_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_qualifications" ADD CONSTRAINT "contact_qualifications_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "public"."contacts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_qualifications" ADD CONSTRAINT "contact_qualifications_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "public"."agents"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_qualifications" ADD CONSTRAINT "contact_qualifications_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "public"."conversations"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_qualifications" ADD CONSTRAINT "contact_qualifications_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "public"."messages"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_qualifications_live_uq" ON "contact_qualifications" USING btree ("organization_id","contact_id") WHERE "contact_qualifications"."removed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "contact_qualifications_recent_idx" ON "contact_qualifications" USING btree ("organization_id","created_at");--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_qualify_notes_len" CHECK (length("agents"."qualify_notes") <= 300);--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ADD CONSTRAINT "ai_tool_calls_tool_valid" CHECK ("ai_tool_calls"."tool" IN ('update_contact_fields', 'create_task', 'transfer_to_person', 'share_product_photos', 'check_availability', 'book_appointment', 'reschedule_appointment', 'cancel_appointment', 'update_contact_name', 'move_opportunity_stage', 'qualify_prospect'));--> statement-breakpoint
CREATE POLICY "contact_qualifications_tenant_isolation" ON "contact_qualifications" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- RLS FORZADA (ADR-24) y permisos de la tabla nueva (de NEGOCIO, solo app_rw, sin DELETE).
ALTER TABLE "contact_qualifications" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "contact_qualifications" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "contact_qualifications" TO "app_rw";
