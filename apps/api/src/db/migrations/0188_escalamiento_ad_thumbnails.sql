ALTER TABLE "ad_creatives" ADD COLUMN "thumbnail_pending_url" text;--> statement-breakpoint
ALTER TABLE "ad_creatives" ADD COLUMN "thumbnail_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_creatives" ADD COLUMN "next_thumbnail_attempt_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "ad_creatives_pending_thumb_idx" ON "ad_creatives" USING btree ("organization_id","next_thumbnail_attempt_at") WHERE "ad_creatives"."thumbnail_pending_url" IS NOT NULL AND "ad_creatives"."thumbnail_key" IS NULL;--> statement-breakpoint
ALTER TABLE "ad_creatives" ADD CONSTRAINT "ad_creatives_thumbnail_attempts_valid" CHECK ("ad_creatives"."thumbnail_attempts" BETWEEN 0 AND 20);--> statement-breakpoint
ALTER TABLE "ad_creatives" ADD CONSTRAINT "ad_creatives_pending_url_shape" CHECK ("ad_creatives"."thumbnail_pending_url" IS NULL OR length("ad_creatives"."thumbnail_pending_url") BETWEEN 1 AND 2000);