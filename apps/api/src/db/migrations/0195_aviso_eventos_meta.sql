CREATE TABLE "notification_preferences" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"meta_events_alert" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_preferences_org_id_uq" UNIQUE("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "notification_preferences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_type_valid";--> statement-breakpoint
ALTER TABLE "meta_events" ADD COLUMN "sent_dataset_id" text;--> statement-breakpoint
ALTER TABLE "meta_events" ADD COLUMN "sent_test_code" text;--> statement-breakpoint
ALTER TABLE "meta_events" ADD COLUMN "meta_events_received" integer;--> statement-breakpoint
ALTER TABLE "meta_events" ADD COLUMN "meta_trace_id" text;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_preferences_user_uq" ON "notification_preferences" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_meta_events_uq" ON "notifications" USING btree ("organization_id","user_id") WHERE "notifications"."type" = 'meta_events_stuck' AND "notifications"."read_at" IS NULL;--> statement-breakpoint
ALTER TABLE "meta_events" ADD CONSTRAINT "meta_events_sent_detail_len" CHECK (("meta_events"."sent_dataset_id" IS NULL OR length("meta_events"."sent_dataset_id") <= 30) AND ("meta_events"."sent_test_code" IS NULL OR length("meta_events"."sent_test_code") <= 40) AND ("meta_events"."meta_trace_id" IS NULL OR length("meta_events"."meta_trace_id") <= 100));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_meta_events_shape" CHECK ("notifications"."type" <> 'meta_events_stuck' OR ("notifications"."conversation_id" IS NULL AND "notifications"."message_id" IS NULL AND "notifications"."task_id" IS NULL AND "notifications"."sale_id" IS NULL AND "notifications"."appointment_id" IS NULL AND "notifications"."actor_id" IS NULL));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_type_valid" CHECK ("notifications"."type" IN ('mention', 'task_assigned', 'task_due', 'calendar_reconnect', 'sale_created', 'connection_health', 'appointment_unassigned', 'appointment_assigned', 'appointment_changed', 'appointment_clash', 'follow_up_replied', 'meta_events_stuck'));--> statement-breakpoint
CREATE POLICY "notification_preferences_tenant_isolation" ON "notification_preferences" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
ALTER TABLE "notification_preferences" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Detalle del envío a Meta en cada evento y aviso de eventos sin salir. La preferencia es una tabla de NEGOCIO: solo app_rw, sin DELETE ni TRUNCATE (se actualiza).
REVOKE ALL ON TABLE "notification_preferences" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "notification_preferences" TO "app_rw";
