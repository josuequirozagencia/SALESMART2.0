-- Formularios con agenda (ADR-104): el formulario puede reservar una cita, filtrar por respuestas y confirmar por WhatsApp. Solo columnas nuevas en tablas que ya tienen RLS forzada.
ALTER TABLE "appointments" ADD COLUMN "confirmation_template_id" uuid;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "confirmation_params" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "form_fields" ADD COLUMN "disqualify" text[];--> statement-breakpoint
ALTER TABLE "form_submissions" ADD COLUMN "disqualified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "booking_type_id" uuid;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "booking_agenda_id" uuid;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "booking_order" text DEFAULT 'form_first' NOT NULL;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "booking_channel_id" uuid;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "booking_template_id" uuid;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "booking_params" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "disqualified_message" text DEFAULT '¡Gracias! Recibimos tus respuestas. Las revisaremos y te escribiremos si podemos ayudarte.' NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_confirmation_template_fk" FOREIGN KEY ("organization_id","confirmation_template_id") REFERENCES "public"."message_templates"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_type_fk" FOREIGN KEY ("organization_id","booking_type_id") REFERENCES "public"."appointment_types"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_agenda_fk" FOREIGN KEY ("organization_id","booking_agenda_id") REFERENCES "public"."agendas"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_channel_fk" FOREIGN KEY ("organization_id","booking_channel_id") REFERENCES "public"."channel_accounts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_template_fk" FOREIGN KEY ("organization_id","booking_template_id") REFERENCES "public"."message_templates"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_fields" ADD CONSTRAINT "form_fields_disqualify_subset" CHECK ("form_fields"."disqualify" IS NULL OR ("form_fields"."options" IS NOT NULL AND cardinality("form_fields"."disqualify") >= 1 AND "form_fields"."disqualify" <@ "form_fields"."options"));--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_order_valid" CHECK ("forms"."booking_order" IN ('form_first', 'calendar_first'));--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_consistent" CHECK (("forms"."booking_type_id" IS NOT NULL OR num_nonnulls("forms"."booking_agenda_id", "forms"."booking_channel_id") = 0) AND ("forms"."booking_channel_id" IS NOT NULL OR "forms"."booking_template_id" IS NULL));--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_params_shape" CHECK (jsonb_typeof("forms"."booking_params") = 'object' AND length("forms"."booking_params"::text) <= 4000);--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_disqualified_len" CHECK (length(btrim("forms"."disqualified_message")) BETWEEN 1 AND 300);