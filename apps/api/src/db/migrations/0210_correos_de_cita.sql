-- ADR-106 «Correos de la cita al cliente»: tabla `appointment_emails` (confirmación, cambio de hora y recordatorios), el correo que dejó el cliente y sus recordatorios en la cita, y el interruptor por tipo de cita.
-- Las citas que ya existen quedan sin correos (`email_reminder_offsets` nulo). Compatible con el código anterior (solo añade), así que se aplica antes de desplegar.
CREATE TABLE "appointment_emails" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"appointment_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"offset_minutes" integer,
	"send_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "appointment_emails_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "appointment_emails_kind_valid" CHECK ("appointment_emails"."kind" IN ('confirmation', 'rescheduled', 'reminder')),
	CONSTRAINT "appointment_emails_offset_valid" CHECK (("appointment_emails"."kind" = 'reminder') = ("appointment_emails"."offset_minutes" IS NOT NULL) AND ("appointment_emails"."offset_minutes" IS NULL OR "appointment_emails"."offset_minutes" BETWEEN 1 AND 43200)),
	CONSTRAINT "appointment_emails_status_valid" CHECK ("appointment_emails"."status" IN ('scheduled', 'sent', 'skipped', 'failed', 'cancelled')),
	CONSTRAINT "appointment_emails_attempts_valid" CHECK ("appointment_emails"."attempts" BETWEEN 0 AND 10),
	CONSTRAINT "appointment_emails_reason_len" CHECK ("appointment_emails"."reason" IS NULL OR length("appointment_emails"."reason") <= 60),
	CONSTRAINT "appointment_emails_resolved_consistent" CHECK (("appointment_emails"."status" = 'scheduled') = ("appointment_emails"."resolved_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "appointment_emails" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "appointment_types" ADD COLUMN "email_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "client_email" text;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "email_reminder_offsets" jsonb;--> statement-breakpoint
ALTER TABLE "appointment_emails" ADD CONSTRAINT "appointment_emails_appointment_fk" FOREIGN KEY ("organization_id","appointment_id") REFERENCES "public"."appointments"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "appointment_emails_due_idx" ON "appointment_emails" USING btree ("organization_id","next_attempt_at") WHERE "appointment_emails"."status" = 'scheduled';--> statement-breakpoint
CREATE INDEX "appointment_emails_appointment_idx" ON "appointment_emails" USING btree ("organization_id","appointment_id","send_at");--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_client_email_shape" CHECK ("appointments"."client_email" IS NULL OR length("appointments"."client_email") BETWEEN 3 AND 254);--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_email_offsets_shape" CHECK ("appointments"."email_reminder_offsets" IS NULL OR (jsonb_typeof("appointments"."email_reminder_offsets") = 'array' AND jsonb_array_length("appointments"."email_reminder_offsets") <= 5));--> statement-breakpoint
CREATE POLICY "appointment_emails_tenant_isolation" ON "appointment_emails" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- RLS FORZADA (ADR-24) y permisos de la tabla nueva (de NEGOCIO, solo app_rw, sin DELETE).
ALTER TABLE "appointment_emails" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "appointment_emails" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "appointment_emails" TO "app_rw";
