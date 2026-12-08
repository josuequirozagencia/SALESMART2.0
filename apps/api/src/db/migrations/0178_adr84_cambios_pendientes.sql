CREATE TABLE "message_changes" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"action" text NOT NULL,
	"body" text,
	"requested_by" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"in_flight_until" timestamp with time zone,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "message_changes_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "message_changes_action_valid" CHECK ("message_changes"."action" IN ('edit', 'delete')),
	CONSTRAINT "message_changes_status_valid" CHECK ("message_changes"."status" IN ('pending', 'done', 'failed', 'cancelled')),
	CONSTRAINT "message_changes_body_shape" CHECK (("message_changes"."action" = 'edit') = ("message_changes"."body" IS NOT NULL) AND ("message_changes"."body" IS NULL OR length(btrim("message_changes"."body")) BETWEEN 1 AND 4096)),
	CONSTRAINT "message_changes_reason_len" CHECK ("message_changes"."reason" IS NULL OR length("message_changes"."reason") <= 60),
	CONSTRAINT "message_changes_resolved_consistent" CHECK (("message_changes"."status" = 'pending') = ("message_changes"."resolved_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "message_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "message_changes" ADD CONSTRAINT "message_changes_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_changes" ADD CONSTRAINT "message_changes_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "public"."conversations"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_changes" ADD CONSTRAINT "message_changes_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "public"."messages"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "message_changes_pending_uq" ON "message_changes" USING btree ("organization_id","message_id") WHERE "message_changes"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "message_changes_due_idx" ON "message_changes" USING btree ("organization_id","next_attempt_at") WHERE "message_changes"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "message_changes_message_idx" ON "message_changes" USING btree ("organization_id","message_id","created_at");--> statement-breakpoint
CREATE POLICY "message_changes_tenant_isolation" ON "message_changes" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
ALTER TABLE "message_changes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- ADR-84: cambios pendientes de WhatsApp por QR. Tabla de NEGOCIO: solo app_rw, sin DELETE ni TRUNCATE (un cambio se resuelve y queda como historial).
REVOKE ALL ON TABLE "message_changes" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "message_changes" TO "app_rw";
