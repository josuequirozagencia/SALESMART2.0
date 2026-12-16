ALTER TABLE "message_template_media" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "header_media_auto_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "message_template_media" ADD CONSTRAINT "message_template_media_source_valid" CHECK ("message_template_media"."source" IN ('manual', 'meta_sync'));