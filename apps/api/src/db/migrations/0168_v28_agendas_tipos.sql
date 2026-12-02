CREATE TABLE "agendas" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"capacity" integer DEFAULT 1 NOT NULL,
	"buffer_minutes" integer DEFAULT 0 NOT NULL,
	"days" jsonb,
	"inherit_queue_id" uuid,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agendas_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "agendas_name_len" CHECK (length(btrim("agendas"."name")) BETWEEN 1 AND 80),
	CONSTRAINT "agendas_capacity_valid" CHECK ("agendas"."capacity" BETWEEN 1 AND 20),
	CONSTRAINT "agendas_buffer_valid" CHECK ("agendas"."buffer_minutes" BETWEEN 0 AND 60),
	CONSTRAINT "agendas_days_shape" CHECK ("agendas"."days" IS NULL OR (jsonb_typeof("agendas"."days") = 'array' AND jsonb_array_length("agendas"."days") = 7)),
	CONSTRAINT "agendas_inherit_consistent" CHECK ("agendas"."inherit_queue_id" IS NULL OR "agendas"."days" IS NULL)
);
--> statement-breakpoint
ALTER TABLE "agendas" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "appointment_types" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"fact_name" text,
	"modality" text DEFAULT 'in_person' NOT NULL,
	"location" text,
	"default_agenda_id" uuid,
	"duration_minutes" integer DEFAULT 30 NOT NULL,
	"duration_min_minutes" integer DEFAULT 15 NOT NULL,
	"duration_max_minutes" integer DEFAULT 120 NOT NULL,
	"min_notice_minutes" integer DEFAULT 60 NOT NULL,
	"horizon_days" integer DEFAULT 14 NOT NULL,
	"max_active_per_contact" integer DEFAULT 1 NOT NULL,
	"confirmation_enabled" boolean DEFAULT true NOT NULL,
	"confirmation_text" text,
	"reminder_text" text,
	"reminder_offsets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ai_can_book" boolean DEFAULT false NOT NULL,
	"ai_can_reschedule" boolean DEFAULT false NOT NULL,
	"ai_can_cancel" boolean DEFAULT false NOT NULL,
	"ai_min_notice_minutes" integer DEFAULT 120 NOT NULL,
	"ai_max_reschedules" integer DEFAULT 2 NOT NULL,
	"ai_cancel_requires_reason" boolean DEFAULT true NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appointment_types_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "appointment_types_name_len" CHECK (length(btrim("appointment_types"."name")) BETWEEN 1 AND 60),
	CONSTRAINT "appointment_types_fact_len" CHECK ("appointment_types"."fact_name" IS NULL OR length(btrim("appointment_types"."fact_name")) BETWEEN 1 AND 40),
	CONSTRAINT "appointment_types_modality_valid" CHECK ("appointment_types"."modality" IN ('in_person', 'video', 'phone', 'link')),
	CONSTRAINT "appointment_types_location_len" CHECK ("appointment_types"."location" IS NULL OR length(btrim("appointment_types"."location")) BETWEEN 1 AND 300),
	CONSTRAINT "appointment_types_duration_valid" CHECK ("appointment_types"."duration_min_minutes" BETWEEN 5 AND 1440 AND "appointment_types"."duration_max_minutes" BETWEEN "appointment_types"."duration_min_minutes" AND 1440 AND "appointment_types"."duration_minutes" BETWEEN "appointment_types"."duration_min_minutes" AND "appointment_types"."duration_max_minutes"),
	CONSTRAINT "appointment_types_notice_valid" CHECK ("appointment_types"."min_notice_minutes" BETWEEN 0 AND 43200 AND "appointment_types"."horizon_days" BETWEEN 1 AND 365),
	CONSTRAINT "appointment_types_active_valid" CHECK ("appointment_types"."max_active_per_contact" BETWEEN 1 AND 20),
	CONSTRAINT "appointment_types_texts_len" CHECK (("appointment_types"."confirmation_text" IS NULL OR length(btrim("appointment_types"."confirmation_text")) BETWEEN 1 AND 1000) AND ("appointment_types"."reminder_text" IS NULL OR length(btrim("appointment_types"."reminder_text")) BETWEEN 1 AND 1000)),
	CONSTRAINT "appointment_types_offsets_shape" CHECK (jsonb_typeof("appointment_types"."reminder_offsets") = 'array' AND jsonb_array_length("appointment_types"."reminder_offsets") <= 5),
	CONSTRAINT "appointment_types_ai_valid" CHECK ("appointment_types"."ai_min_notice_minutes" BETWEEN 0 AND 43200 AND "appointment_types"."ai_max_reschedules" BETWEEN 0 AND 10)
);
--> statement-breakpoint
ALTER TABLE "appointment_types" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "appointments" DROP CONSTRAINT "appointments_cancel_consistent";--> statement-breakpoint
ALTER TABLE "appointments" ALTER COLUMN "owner_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "agenda_id" uuid;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "type_id" uuid;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "created_via" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reschedule_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reminder_text" text;--> statement-breakpoint
ALTER TABLE "agendas" ADD CONSTRAINT "agendas_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agendas" ADD CONSTRAINT "agendas_inherit_queue_fk" FOREIGN KEY ("organization_id","inherit_queue_id") REFERENCES "public"."queues"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointment_types" ADD CONSTRAINT "appointment_types_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointment_types" ADD CONSTRAINT "appointment_types_agenda_fk" FOREIGN KEY ("organization_id","default_agenda_id") REFERENCES "public"."agendas"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agendas_org_name_uq" ON "agendas" USING btree ("organization_id",lower("name")) WHERE "agendas"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agendas_org_idx" ON "agendas" USING btree ("organization_id","archived_at");--> statement-breakpoint
CREATE UNIQUE INDEX "appointment_types_org_name_uq" ON "appointment_types" USING btree ("organization_id",lower("name")) WHERE "appointment_types"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "appointment_types_org_idx" ON "appointment_types" USING btree ("organization_id","archived_at");--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_agenda_fk" FOREIGN KEY ("organization_id","agenda_id") REFERENCES "public"."agendas"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_type_fk" FOREIGN KEY ("organization_id","type_id") REFERENCES "public"."appointment_types"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "appointments_agenda_idx" ON "appointments" USING btree ("organization_id","agenda_id","starts_at") WHERE "appointments"."agenda_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_created_via_valid" CHECK ("appointments"."created_via" IN ('manual', 'ai', 'automation', 'form'));--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_reschedule_count_valid" CHECK ("appointments"."reschedule_count" >= 0);--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_reminder_text_len" CHECK ("appointments"."reminder_text" IS NULL OR length(btrim("appointments"."reminder_text")) BETWEEN 1 AND 1000);--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_cancel_consistent" CHECK (("appointments"."status" = 'cancelled') = ("appointments"."cancelled_at" IS NOT NULL AND "appointments"."cancel_reason" IS NOT NULL));--> statement-breakpoint
CREATE POLICY "agendas_tenant_isolation" ON "agendas" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
CREATE POLICY "appointment_types_tenant_isolation" ON "appointment_types" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());
--> statement-breakpoint
ALTER TABLE "agendas" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "appointment_types" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- V28 (ADR-79): agendas y tipos de cita son tablas de NEGOCIO, solo app_rw, sin DELETE (se archivan).
REVOKE ALL ON TABLE "agendas", "appointment_types" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "agendas", "appointment_types" TO "app_rw";--> statement-breakpoint
-- Permiso nuevo (fuente en código: src/rbac/catalog.ts, vigilada por test): crear y editar agendas y tipos de cita. Solo el administrador; ver las agendas y los tipos al agendar basta con appointments.read.
INSERT INTO "permissions" ("key", "scope", "description") VALUES
  ('agendas.manage', 'tenant', 'agendas.manage');--> statement-breakpoint
INSERT INTO "role_permissions" ("role_key", "permission_key") VALUES
  ('client_admin', 'agendas.manage')
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Un tipo de cita por cada texto distinto de «kind» que ya exista en las citas de cada empresa (sin distinguir mayúsculas), con las reglas por omisión y SIN permisos para la IA;
-- cada cita conserva su texto y gana su tipo. Empresa por empresa: con RLS forzada, un INSERT o UPDATE sin app.org_id no tocaría ninguna fila.
DO $$ DECLARE o RECORD; BEGIN
  FOR o IN SELECT DISTINCT "organization_id" AS "id" FROM "appointments" LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    INSERT INTO "appointment_types" ("organization_id", "id", "name")
      SELECT o."id", gen_random_uuid(), x."name"
      FROM (SELECT lower(btrim("kind")) AS "k", min(btrim("kind")) AS "name" FROM "appointments" WHERE "organization_id" = o."id" GROUP BY lower(btrim("kind"))) x;
    UPDATE "appointments" a SET "type_id" = t."id"
      FROM "appointment_types" t
      WHERE a."organization_id" = o."id" AND t."organization_id" = o."id" AND lower(t."name") = lower(btrim(a."kind"));
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
