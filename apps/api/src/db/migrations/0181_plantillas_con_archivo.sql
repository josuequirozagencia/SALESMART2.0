CREATE TABLE "message_template_media" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"template_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"format" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_template_media_pk" PRIMARY KEY("organization_id","template_id"),
	CONSTRAINT "message_template_media_format_valid" CHECK ("message_template_media"."format" IN ('image', 'video', 'document'))
);
--> statement-breakpoint
ALTER TABLE "message_template_media" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "message_template_media" ADD CONSTRAINT "message_template_media_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_template_media" ADD CONSTRAINT "message_template_media_template_fk" FOREIGN KEY ("organization_id","template_id") REFERENCES "public"."message_templates"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_template_media" ADD CONSTRAINT "message_template_media_asset_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."media_assets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "message_template_media_asset_idx" ON "message_template_media" USING btree ("organization_id","asset_id");--> statement-breakpoint
CREATE POLICY "message_template_media_tenant_isolation" ON "message_template_media" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- Tres mejoras · Parte 3 (ADR-86): el archivo por defecto de una plantilla con imagen, video o documento en el encabezado.
-- RLS FORZADA (ADR-24): ni el dueño de la tabla la elude fuera de las migraciones.
ALTER TABLE "message_template_media" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Tabla de enlace (cambiar o quitar el archivo borra y vuelve a escribir la fila, como `quick_reply_assets`): lleva DELETE; sin UPDATE ni TRUNCATE.
REVOKE ALL ON TABLE "message_template_media" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "message_template_media" TO "app_rw";
