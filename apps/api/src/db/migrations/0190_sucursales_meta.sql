-- Pixel y mensajería de Meta por sucursal · Fase 1: modelo de datos (2026-12-17, aprobado por el responsable; se aplica a mano y solo con su OK).
-- `meta_branches`: cada sucursal con su pixel (dataset) y su token, cifrado por separado. Exactamente una «Por omisión» por empresa.
-- El departamento elige la sucursal de su PIXEL (`queues.meta_branch_id`) y la conexión la de su MENSAJERÍA (`channel_accounts.meta_branch_id`, WABA y dataset de
-- mensajería); null en ambos = la sucursal por omisión, es decir, lo de hoy. El token de la WABA oficial sigue solo en `whatsapp_accounts`.
-- Datos: cada empresa con `meta_settings` recibe su sucursal «Por omisión» con el MISMO pixel y el MISMO token cifrado (marcado `legacy_aad`: se abre con la
-- llave de la empresa). No se asigna ninguna conexión ni departamento: todo sigue mandando igual. Se rellena por dónde entró cada clic que ya existe cuando se puede
-- saber sin adivinar. Este cambio no modifica el envío: el motor sigue leyendo `meta_settings` hasta la Fase 2.
CREATE TABLE "meta_branches" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"dataset_id" text,
	"credentials_sealed" text,
	"key_version" integer,
	"token_last4" text,
	"legacy_aad" boolean DEFAULT false NOT NULL,
	"test_event_code" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"last_check_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meta_branches_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "meta_branches_name_shape" CHECK (length(btrim("meta_branches"."name")) BETWEEN 1 AND 60),
	CONSTRAINT "meta_branches_dataset_shape" CHECK ("meta_branches"."dataset_id" IS NULL OR "meta_branches"."dataset_id" ~ '^[0-9]{5,30}$'),
	CONSTRAINT "meta_branches_credentials_pair" CHECK (("meta_branches"."credentials_sealed" IS NULL) = ("meta_branches"."key_version" IS NULL) AND ("meta_branches"."credentials_sealed" IS NULL) = ("meta_branches"."token_last4" IS NULL)),
	CONSTRAINT "meta_branches_legacy_needs_sealed" CHECK (NOT "meta_branches"."legacy_aad" OR "meta_branches"."credentials_sealed" IS NOT NULL),
	CONSTRAINT "meta_branches_last4_shape" CHECK ("meta_branches"."token_last4" IS NULL OR length("meta_branches"."token_last4") BETWEEN 1 AND 4),
	CONSTRAINT "meta_branches_test_code_shape" CHECK ("meta_branches"."test_event_code" IS NULL OR "meta_branches"."test_event_code" ~ '^[A-Za-z0-9_-]{1,40}$'),
	CONSTRAINT "meta_branches_status_valid" CHECK ("meta_branches"."status" IN ('active', 'inactive')),
	CONSTRAINT "meta_branches_default_active" CHECK (NOT "meta_branches"."is_default" OR "meta_branches"."status" = 'active'),
	CONSTRAINT "meta_branches_error_len" CHECK ("meta_branches"."last_error" IS NULL OR length("meta_branches"."last_error") <= 300)
);
--> statement-breakpoint
ALTER TABLE "meta_branches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "meta_branches" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Sin DELETE: una sucursal se desactiva, no se borra (sus eventos la siguen nombrando)
REVOKE ALL ON TABLE "meta_branches" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "meta_branches" TO "app_rw";--> statement-breakpoint
ALTER TABLE "meta_events" DROP CONSTRAINT "meta_events_type_valid";--> statement-breakpoint
ALTER TABLE "tags" DROP CONSTRAINT "tags_system_key_valid";--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD COLUMN "meta_branch_id" uuid;--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD COLUMN "meta_waba_id" text;--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD COLUMN "meta_messaging_dataset_id" text;--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD COLUMN "meta_messaging_error" text;--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD COLUMN "meta_messaging_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "contact_touch_events" ADD COLUMN "channel_account_id" uuid;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "ctwa_channel_account_id" uuid;--> statement-breakpoint
ALTER TABLE "meta_events" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
ALTER TABLE "meta_events" ADD COLUMN "channel_account_id" uuid;--> statement-breakpoint
ALTER TABLE "meta_events" ADD COLUMN "queue_id" uuid;--> statement-breakpoint
ALTER TABLE "queues" ADD COLUMN "meta_branch_id" uuid;--> statement-breakpoint
ALTER TABLE "meta_branches" ADD CONSTRAINT "meta_branches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meta_branches_one_default_uq" ON "meta_branches" USING btree ("organization_id") WHERE "meta_branches"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "meta_branches_org_name_uq" ON "meta_branches" USING btree ("organization_id",lower("name"));--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_meta_branch_fk" FOREIGN KEY ("organization_id","meta_branch_id") REFERENCES "public"."meta_branches"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_touch_events" ADD CONSTRAINT "contact_touch_events_channel_fk" FOREIGN KEY ("organization_id","channel_account_id") REFERENCES "public"."channel_accounts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_ctwa_channel_fk" FOREIGN KEY ("organization_id","ctwa_channel_account_id") REFERENCES "public"."channel_accounts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meta_events" ADD CONSTRAINT "meta_events_branch_fk" FOREIGN KEY ("organization_id","branch_id") REFERENCES "public"."meta_branches"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meta_events" ADD CONSTRAINT "meta_events_channel_fk" FOREIGN KEY ("organization_id","channel_account_id") REFERENCES "public"."channel_accounts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meta_events" ADD CONSTRAINT "meta_events_queue_fk" FOREIGN KEY ("organization_id","queue_id") REFERENCES "public"."queues"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queues" ADD CONSTRAINT "queues_meta_branch_fk" FOREIGN KEY ("organization_id","meta_branch_id") REFERENCES "public"."meta_branches"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_meta_waba_shape" CHECK ("channel_accounts"."meta_waba_id" IS NULL OR "channel_accounts"."meta_waba_id" ~ '^[0-9]{5,30}$');--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_meta_waba_provider" CHECK ("channel_accounts"."meta_waba_id" IS NULL OR "channel_accounts"."provider" IN ('evolution', 'zernio'));--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_meta_messaging_shape" CHECK ("channel_accounts"."meta_messaging_dataset_id" IS NULL OR "channel_accounts"."meta_messaging_dataset_id" ~ '^[0-9]{5,30}$');--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_meta_error_len" CHECK ("channel_accounts"."meta_messaging_error" IS NULL OR length("channel_accounts"."meta_messaging_error") <= 300);--> statement-breakpoint
ALTER TABLE "meta_events" ADD CONSTRAINT "meta_events_type_valid" CHECK ("meta_events"."type" IN ('Lead', 'Schedule', 'Purchase', 'SaleCanceled', 'InitiateCheckout'));--> statement-breakpoint
ALTER TABLE "tags" ADD CONSTRAINT "tags_system_key_valid" CHECK ("tags"."system_key" IS NULL OR "tags"."system_key" IN ('lead', 'appointment', 'sale', 'checkout'));--> statement-breakpoint
CREATE POLICY "meta_branches_tenant_isolation" ON "meta_branches" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- Datos, empresa por empresa (RLS forzada también para el dueño de las tablas)
DO $$ DECLARE o RECORD; BEGIN
  FOR o IN SELECT "id" FROM "organizations" LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    -- 1. La sucursal «Por omisión» con el pixel y el token de hoy (mismo cifrado; la Fase 3 lo vuelve a cifrar con la llave de la sucursal al guardarlo de nuevo)
    INSERT INTO "meta_branches" ("organization_id", "id", "name", "dataset_id", "credentials_sealed", "key_version", "token_last4", "legacy_aad", "test_event_code", "is_default", "status", "last_error", "last_check_at", "created_by", "created_at", "updated_at")
      SELECT s."organization_id", gen_random_uuid(), 'Por omisión', s."dataset_id", s."credentials_sealed", s."key_version", s."token_last4", true, s."test_event_code", true, 'active', s."last_error", s."last_check_at", s."created_by", now(), now()
      FROM "meta_settings" s
      WHERE s."organization_id" = o."id"
        AND NOT EXISTS (SELECT 1 FROM "meta_branches" b WHERE b."organization_id" = o."id" AND b."is_default");
    -- 2. Por qué conexión entró cada clic o primer mensaje ya guardado: el mensaje entrante del mismo contacto en el mismo instante, si hay uno solo
    UPDATE "contact_touch_events" te SET "channel_account_id" = x."ch"
      FROM (
        SELECT t2."id", (array_agg(DISTINCT m."channel_account_id"))[1] AS "ch", count(DISTINCT m."channel_account_id") AS "n"
        FROM "contact_touch_events" t2
        JOIN "conversations" c ON c."organization_id" = t2."organization_id" AND c."contact_id" = t2."contact_id"
        JOIN "messages" m ON m."organization_id" = c."organization_id" AND m."conversation_id" = c."id" AND m."direction" = 'in' AND m."sent_at" = t2."occurred_at"
        WHERE t2."organization_id" = o."id" AND t2."kind" IN ('ad_click', 'message_in') AND t2."channel_account_id" IS NULL
        GROUP BY t2."id"
      ) x
      WHERE te."organization_id" = o."id" AND te."id" = x."id" AND x."n" = 1;
    --    …y si no se encontró ese mensaje pero el contacto solo ha escrito por una conexión, es esa
    UPDATE "contact_touch_events" te SET "channel_account_id" = x."ch"
      FROM (
        SELECT c."contact_id", (array_agg(DISTINCT c."channel_account_id"))[1] AS "ch"
        FROM "conversations" c
        WHERE c."organization_id" = o."id"
        GROUP BY c."contact_id"
        HAVING count(DISTINCT c."channel_account_id") = 1
      ) x
      WHERE te."organization_id" = o."id" AND te."contact_id" = x."contact_id" AND te."kind" IN ('ad_click', 'message_in') AND te."channel_account_id" IS NULL;
    -- 3. La conexión del ÚLTIMO clic de cada contacto (el que manda los eventos): la del toque con ese mismo ctwa_clid
    UPDATE "contacts" ct SET "ctwa_channel_account_id" = x."ch"
      FROM (
        SELECT DISTINCT ON (t3."contact_id") t3."contact_id", t3."channel_account_id" AS "ch"
        FROM "contact_touch_events" t3
        JOIN "contacts" c3 ON c3."organization_id" = t3."organization_id" AND c3."id" = t3."contact_id"
        WHERE t3."organization_id" = o."id" AND t3."kind" = 'ad_click' AND t3."ctwa_clid" = c3."ctwa_cl_id" AND t3."channel_account_id" IS NOT NULL
        ORDER BY t3."contact_id", t3."occurred_at" DESC, t3."id" DESC
      ) x
      WHERE ct."organization_id" = o."id" AND ct."id" = x."contact_id" AND ct."ctwa_channel_account_id" IS NULL;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
