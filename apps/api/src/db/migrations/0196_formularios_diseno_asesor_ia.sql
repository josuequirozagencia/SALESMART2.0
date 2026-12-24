ALTER TABLE "agent_follow_up_chains" DROP CONSTRAINT "agent_follow_up_chains_origin_valid";--> statement-breakpoint
ALTER TABLE "form_fields" DROP CONSTRAINT "form_fields_kind_valid";--> statement-breakpoint
ALTER TABLE "form_fields" DROP CONSTRAINT "form_fields_options_by_kind";--> statement-breakpoint
ALTER TABLE "form_submissions" DROP CONSTRAINT "form_submissions_follow_up_valid";--> statement-breakpoint
ALTER TABLE "forms" DROP CONSTRAINT "forms_follow_up_pair";--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "follow_up_text" text;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "follow_up_ai" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "button_color" text DEFAULT '#6a44f2' NOT NULL;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "button_shape" text DEFAULT 'rounded' NOT NULL;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "button_text" text DEFAULT 'Enviar' NOT NULL;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_follow_up_chains" ADD CONSTRAINT "agent_follow_up_chains_origin_valid" CHECK ("agent_follow_up_chains"."origin" IN ('auto', 'manual', 'form'));--> statement-breakpoint
ALTER TABLE "form_fields" ADD CONSTRAINT "form_fields_kind_valid" CHECK ("form_fields"."kind" IN ('text', 'long_text', 'email', 'phone', 'number', 'select', 'radio', 'checkbox', 'date'));--> statement-breakpoint
ALTER TABLE "form_fields" ADD CONSTRAINT "form_fields_options_by_kind" CHECK (("form_fields"."kind" IN ('select', 'radio')) = ("form_fields"."options" IS NOT NULL AND cardinality("form_fields"."options") BETWEEN 1 AND 30));--> statement-breakpoint
ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_follow_up_valid" CHECK ("form_submissions"."follow_up" IN ('none', 'task', 'template', 'template_task', 'text', 'text_task'));--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_follow_up_text_len" CHECK ("forms"."follow_up_text" IS NULL OR length(btrim("forms"."follow_up_text")) BETWEEN 1 AND 1000);--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_follow_up_ai_needs_channel" CHECK (NOT "forms"."follow_up_ai" OR "forms"."follow_up_channel_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_button_color_shape" CHECK ("forms"."button_color" ~ '^#[0-9a-f]{6}$');--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_button_shape_valid" CHECK ("forms"."button_shape" IN ('square', 'rounded', 'pill'));--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_button_text_len" CHECK (length(btrim("forms"."button_text")) BETWEEN 1 AND 40);--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_follow_up_pair" CHECK (num_nonnulls("forms"."follow_up_template_id", "forms"."follow_up_text") = (CASE WHEN "forms"."follow_up_channel_id" IS NULL THEN 0 ELSE 1 END));