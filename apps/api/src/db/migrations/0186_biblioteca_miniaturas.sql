ALTER TABLE "media_assets" ADD COLUMN "thumbnail_state" text DEFAULT 'not_applicable' NOT NULL;--> statement-breakpoint
ALTER TABLE "media_assets" ADD COLUMN "thumbnail_key" text;--> statement-breakpoint
ALTER TABLE "media_assets" ADD COLUMN "thumbnail_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "media_assets" ADD COLUMN "thumbnail_next_at" timestamp with time zone;--> statement-breakpoint
-- Los videos y PDF que ya existen pasan a «pendiente»: la tarea los recorre de a poco cuando haya herramienta instalada (sin herramienta no pasa nada y se ve el rótulo de siempre)
DO $$ DECLARE o RECORD; BEGIN
  FOR o IN SELECT "id" FROM "organizations" LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    UPDATE "media_assets" SET "thumbnail_state" = 'pending' WHERE "organization_id" = o."id" AND ("kind" = 'video' OR ("kind" = 'document' AND "mime_type" = 'application/pdf'));
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_thumbnail_valid" CHECK ("media_assets"."thumbnail_state" IN ('not_applicable', 'pending', 'ready', 'failed') AND ("media_assets"."thumbnail_state" = 'ready') = ("media_assets"."thumbnail_key" IS NOT NULL) AND "media_assets"."thumbnail_attempts" >= 0);--> statement-breakpoint
CREATE INDEX "media_assets_thumbnail_pending_idx" ON "media_assets" USING btree ("organization_id","thumbnail_next_at") WHERE "media_assets"."thumbnail_state" = 'pending';
