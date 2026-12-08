CREATE TABLE "held_messages" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"body" text NOT NULL,
	"reply_to_message_id" uuid,
	"delay_seconds" integer NOT NULL,
	"send_after" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"reason" text,
	"message_id" uuid,
	"edit_started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "held_messages_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "held_messages_status_valid" CHECK ("held_messages"."status" IN ('waiting', 'editing', 'unsent', 'sent', 'discarded')),
	CONSTRAINT "held_messages_body_shape" CHECK (length(btrim("held_messages"."body")) BETWEEN 1 AND 4096),
	CONSTRAINT "held_messages_delay_valid" CHECK ("held_messages"."delay_seconds" IN (10, 30, 60)),
	CONSTRAINT "held_messages_reason_len" CHECK ("held_messages"."reason" IS NULL OR length("held_messages"."reason") <= 60),
	CONSTRAINT "held_messages_resolved_consistent" CHECK (("held_messages"."status" IN ('sent', 'discarded')) = ("held_messages"."resolved_at" IS NOT NULL)),
	CONSTRAINT "held_messages_sent_has_message" CHECK (("held_messages"."status" = 'sent') = ("held_messages"."message_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "held_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "send_preferences" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"delay_seconds" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "send_preferences_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "send_preferences_delay_valid" CHECK ("send_preferences"."delay_seconds" IN (0, 10, 30, 60))
);
--> statement-breakpoint
ALTER TABLE "send_preferences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "held_messages" ADD CONSTRAINT "held_messages_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "held_messages" ADD CONSTRAINT "held_messages_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "public"."conversations"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "held_messages" ADD CONSTRAINT "held_messages_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "public"."messages"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "held_messages" ADD CONSTRAINT "held_messages_reply_to_fk" FOREIGN KEY ("organization_id","reply_to_message_id") REFERENCES "public"."messages"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "send_preferences" ADD CONSTRAINT "send_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "held_messages_due_idx" ON "held_messages" USING btree ("organization_id","send_after") WHERE "held_messages"."status" = 'waiting';--> statement-breakpoint
CREATE INDEX "held_messages_conversation_idx" ON "held_messages" USING btree ("organization_id","conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "send_preferences_user_uq" ON "send_preferences" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE POLICY "held_messages_tenant_isolation" ON "held_messages" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
CREATE POLICY "send_preferences_tenant_isolation" ON "send_preferences" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
ALTER TABLE "held_messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "send_preferences" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- ADR-83: ventana para editar antes de enviar. Tablas de NEGOCIO: solo app_rw, sin DELETE ni TRUNCATE (un mensaje en espera se resuelve y queda como historial; la preferencia se actualiza).
REVOKE ALL ON TABLE "held_messages" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "held_messages" TO "app_rw";--> statement-breakpoint
REVOKE ALL ON TABLE "send_preferences" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "send_preferences" TO "app_rw";
