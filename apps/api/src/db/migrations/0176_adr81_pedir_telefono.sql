CREATE TABLE "contact_request_settings" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"auto_enabled" boolean DEFAULT true NOT NULL,
	"body" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_request_settings_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "contact_request_settings_body_len" CHECK ("contact_request_settings"."body" IS NULL OR length(btrim("contact_request_settings"."body")) BETWEEN 1 AND 500)
);
--> statement-breakpoint
ALTER TABLE "contact_request_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "phone_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "contact_request_settings" ADD CONSTRAINT "contact_request_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_request_settings_org_uq" ON "contact_request_settings" USING btree ("organization_id");--> statement-breakpoint
CREATE POLICY "contact_request_settings_tenant_isolation" ON "contact_request_settings" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());
--> statement-breakpoint
ALTER TABLE "contact_request_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- ADR-81 (81.2): contact_request_settings es una tabla de NEGOCIO, solo app_rw. Una fila por empresa (se crea al primer cambio y se actualiza); no se borra. Sin fila: el pedido automático está
-- encendido y con el texto por omisión.
REVOKE ALL ON TABLE "contact_request_settings" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "contact_request_settings" TO "app_rw";
