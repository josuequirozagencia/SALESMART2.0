CREATE TABLE "qr_connection_events" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"from_state" text NOT NULL,
	"to_state" text NOT NULL,
	"reason" integer,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qr_connection_events_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "qr_connection_events_state_valid" CHECK ("qr_connection_events"."from_state" IN ('created', 'connecting', 'open', 'logged_out', 'closed') AND "qr_connection_events"."to_state" IN ('created', 'connecting', 'open', 'logged_out', 'closed'))
);
--> statement-breakpoint
ALTER TABLE "qr_connection_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "qr_connection_events" ADD CONSTRAINT "qr_connection_events_channel_fk" FOREIGN KEY ("organization_id","channel_account_id") REFERENCES "public"."channel_accounts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "qr_connection_events_recent_idx" ON "qr_connection_events" USING btree ("organization_id","channel_account_id","at");--> statement-breakpoint
CREATE POLICY "qr_connection_events_tenant_isolation" ON "qr_connection_events" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- RLS FORZADA (ADR-24) y permisos de la tabla nueva (de NEGOCIO, solo app_rw, solo lectura e inserción).
ALTER TABLE "qr_connection_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "qr_connection_events" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "qr_connection_events" TO "app_rw";
