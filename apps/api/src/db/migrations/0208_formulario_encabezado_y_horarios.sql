-- Formularios (ADR-104): encabezado, texto y horario propio para agendar. Solo columnas nuevas y opcionales en una tabla que ya tiene RLS forzada.
ALTER TABLE "forms" ADD COLUMN "heading" text;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "intro" text;--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "booking_days" jsonb;--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_booking_days_shape" CHECK ("forms"."booking_days" IS NULL OR ("forms"."booking_type_id" IS NOT NULL AND jsonb_typeof("forms"."booking_days") = 'array' AND jsonb_array_length("forms"."booking_days") = 7));--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_heading_len" CHECK ("forms"."heading" IS NULL OR length(btrim("forms"."heading")) BETWEEN 1 AND 120);--> statement-breakpoint
ALTER TABLE "forms" ADD CONSTRAINT "forms_intro_len" CHECK ("forms"."intro" IS NULL OR length(btrim("forms"."intro")) BETWEEN 1 AND 2000);