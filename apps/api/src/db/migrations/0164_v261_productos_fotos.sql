-- V26 · 26.1 (ADR-78): descripción y fotos de los productos del catálogo, y de qué archivo de la biblioteca salió cada adjunto.
CREATE TABLE "product_assets" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"product_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_assets_pk" PRIMARY KEY("organization_id","product_id","position"),
	CONSTRAINT "product_assets_asset_uq" UNIQUE("organization_id","product_id","asset_id"),
	CONSTRAINT "product_assets_position_valid" CHECK ("product_assets"."position" BETWEEN 1 AND 5)
);
--> statement-breakpoint
ALTER TABLE "product_assets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "message_attachments" ADD COLUMN "source_asset_id" uuid;--> statement-breakpoint
ALTER TABLE "queue_products" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "product_assets" ADD CONSTRAINT "product_assets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_assets" ADD CONSTRAINT "product_assets_product_fk" FOREIGN KEY ("organization_id","product_id") REFERENCES "public"."queue_products"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_assets" ADD CONSTRAINT "product_assets_asset_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."media_assets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_assets_asset_idx" ON "product_assets" USING btree ("organization_id","asset_id");--> statement-breakpoint
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_source_asset_fk" FOREIGN KEY ("organization_id","source_asset_id") REFERENCES "public"."media_assets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queue_products" ADD CONSTRAINT "queue_products_description_len" CHECK ("queue_products"."description" IS NULL OR length("queue_products"."description") BETWEEN 1 AND 500);--> statement-breakpoint
CREATE POLICY "product_assets_tenant_isolation" ON "product_assets" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- RLS FORZADA (ADR-24): ni el dueño de las tablas la elude fuera de las migraciones.
ALTER TABLE "product_assets" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- `product_assets` es una tabla de enlace (guardar reemplaza el conjunto): lleva DELETE, como `contact_tags`; sin UPDATE ni TRUNCATE.
REVOKE ALL ON TABLE "product_assets" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "product_assets" TO "app_rw";
