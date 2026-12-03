CREATE TABLE "social_accounts" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"profile_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"external_account_id" text NOT NULL,
	"platform_user_id" text,
	"username" text,
	"display_name" text,
	"status" text DEFAULT 'connected' NOT NULL,
	"connected_by" uuid,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disconnected_at" timestamp with time zone,
	"last_check_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "social_accounts_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "social_accounts_platform_valid" CHECK ("social_accounts"."platform" IN ('facebook', 'instagram', 'whatsapp')),
	CONSTRAINT "social_accounts_status_valid" CHECK ("social_accounts"."status" IN ('connected', 'needs_reconnect', 'disconnected')),
	CONSTRAINT "social_accounts_disconnected_consistent" CHECK (("social_accounts"."status" = 'disconnected') = ("social_accounts"."disconnected_at" IS NOT NULL)),
	CONSTRAINT "social_accounts_external_shape" CHECK ("social_accounts"."external_account_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "social_accounts_text_len" CHECK (coalesce(length("social_accounts"."platform_user_id"), 0) <= 128 AND coalesce(length("social_accounts"."username"), 0) <= 200 AND coalesce(length("social_accounts"."display_name"), 0) <= 200)
);
--> statement-breakpoint
ALTER TABLE "social_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "social_profiles" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"zernio_profile_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "social_profiles_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "social_profiles_zernio_shape" CHECK ("social_profiles"."zernio_profile_id" ~ '^[A-Za-z0-9_-]{1,64}$')
);
--> statement-breakpoint
ALTER TABLE "social_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "social_routes" (
	"external_account_id" text PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"social_account_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"platform_user_id" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "social_routes_platform_valid" CHECK ("social_routes"."platform" IN ('facebook', 'instagram', 'whatsapp'))
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "social_account_limit" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "social_accounts" ADD CONSTRAINT "social_accounts_connected_by_users_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "social_accounts" ADD CONSTRAINT "social_accounts_profile_fk" FOREIGN KEY ("organization_id","profile_id") REFERENCES "public"."social_profiles"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "social_routes" ADD CONSTRAINT "social_routes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "social_accounts_external_uq" ON "social_accounts" USING btree ("organization_id","external_account_id");--> statement-breakpoint
CREATE INDEX "social_accounts_profile_idx" ON "social_accounts" USING btree ("organization_id","profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "social_profiles_zernio_uq" ON "social_profiles" USING btree ("organization_id","zernio_profile_id");--> statement-breakpoint
CREATE INDEX "social_routes_org_idx" ON "social_routes" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "social_routes_page_uq" ON "social_routes" USING btree ("platform","platform_user_id") WHERE "social_routes"."active" AND "social_routes"."platform" <> 'whatsapp' AND "social_routes"."platform_user_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_social_limit_valid" CHECK ("organizations"."social_account_limit" BETWEEN 0 AND 50);--> statement-breakpoint
CREATE POLICY "social_accounts_tenant_isolation" ON "social_accounts" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
CREATE POLICY "social_profiles_tenant_isolation" ON "social_profiles" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());
--> statement-breakpoint
ALTER TABLE "social_accounts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "social_profiles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- ADR-82: social_profiles y social_accounts son tablas de NEGOCIO (solo app_rw; desconectar marca la fila, no se borra). social_routes es de IDENTIDAD (Zernio avisa sin sesión):
-- solo app_identity, sin DELETE.
REVOKE ALL ON TABLE "social_profiles" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "social_profiles" TO "app_rw";--> statement-breakpoint
REVOKE ALL ON TABLE "social_accounts" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "social_accounts" TO "app_rw";--> statement-breakpoint
REVOKE ALL ON TABLE "social_routes" FROM PUBLIC, "app_rw", "app_platform";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "social_routes" TO "app_identity";--> statement-breakpoint
-- Borrado definitivo de una empresa (ADR-59 #10): las rutas de Zernio son de identidad y la función no las descubre sola. Es la función de la migración 0171 con esas líneas añadidas
-- (CREATE OR REPLACE conserva dueño y permisos). social_profiles y social_accounts, de negocio, ya las cubre purge_company_step.
CREATE OR REPLACE FUNCTION "public"."purge_company_identity"(p_org uuid)
RETURNS TABLE (table_name text, deleted bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_kind text;
  v_status text;
  v_del uuid;
  v_state text;
  v_due timestamptz;
  v_users uuid[];
  t record;
  u uuid;
  r bigint;
  n bigint;
  v_anon bigint := 0;
BEGIN
  SELECT o.kind, o.status INTO v_kind, v_status FROM public.organizations o WHERE o.id = p_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'purge_company_identity: la empresa no existe' USING ERRCODE = '42501';
  END IF;
  SELECT d.id, d.state, d.purge_after INTO v_del, v_state, v_due
    FROM public.organization_deletions d
   WHERE d.organization_id = p_org AND d.state IN ('scheduled', 'purging', 'purge_failed')
   ORDER BY d.requested_at DESC LIMIT 1;
  -- Aquí además el borrado de negocio ya debe estar en marcha (`purging`): esta parte solo se llama al final
  IF v_kind NOT IN ('client', 'agency') OR v_status NOT IN ('deleted', 'purged') OR v_del IS NULL OR v_state <> 'purging' OR v_due > now() THEN
    RAISE EXCEPTION 'purge_company_identity: la empresa no está en borrado definitivo o su plazo no venció' USING ERRCODE = '42501';
  END IF;

  -- No se toca la identidad (membresías, rutas, personas) mientras quede un solo dato de negocio: se dejarían datos huérfanos
  PERFORM set_config('app.org_id', p_org::text, true);
  FOR t IN
    SELECT c.relname::text AS name
      FROM pg_class c
      JOIN pg_namespace ns ON ns.oid = c.relnamespace AND ns.nspname = 'public'
     WHERE c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped)
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', t.name) INTO r;
    IF r > 0 THEN
      RAISE EXCEPTION 'purge_company_identity: aún quedan datos de negocio en %', t.name USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- Las personas que SOLO pertenecían a esta empresa (las que están también en otra empresa o agencia —y los Súper Admin, que son de la plataforma— se conservan)
  SELECT COALESCE(array_agg(DISTINCT m.user_id), ARRAY[]::uuid[]) INTO v_users
    FROM public.organization_members m
   WHERE m.organization_id = p_org
     AND NOT EXISTS (SELECT 1 FROM public.organization_members o WHERE o.user_id = m.user_id AND o.organization_id <> p_org);

  WITH d AS (DELETE FROM public.member_permissions WHERE membership_id IN (SELECT id FROM public.organization_members WHERE organization_id = p_org) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'member_permissions'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.access_sessions WHERE organization_id = p_org OR actor_user_id = ANY(v_users) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'access_sessions'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.sessions WHERE active_org_id = p_org OR home_org_id = p_org OR user_id = ANY(v_users) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'sessions'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.view_as_log WHERE organization_id = p_org OR actor_user_id = ANY(v_users) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'view_as_log'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.invitations WHERE organization_id = p_org OR invited_by = ANY(v_users) OR accepted_user_id = ANY(v_users) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'invitations'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.member_history WHERE organization_id = p_org OR user_id = ANY(v_users) OR changed_by = ANY(v_users) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'member_history'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.organization_members WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'organization_members'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.trials WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'trials'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.channel_routes WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'channel_routes'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.meta_app_routes WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'meta_app_routes'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.social_routes WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'social_routes'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.qr_routes WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'qr_routes'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.form_routes WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'form_routes'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.ghl_routes WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'ghl_routes'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.attribution_endpoints WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'attribution_endpoints'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.company_exports WHERE organization_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'company_exports'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.ai_org_pricing WHERE target_org_id = p_org RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'ai_org_pricing'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.email_verifications WHERE user_id = ANY(v_users) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'email_verifications'; deleted := n; RETURN NEXT;
  WITH d AS (DELETE FROM public.password_resets WHERE user_id = ANY(v_users) RETURNING 1) SELECT count(*) INTO n FROM d;
  table_name := 'password_resets'; deleted := n; RETURN NEXT;

  -- La fila de la empresa queda como LÁPIDA mínima: la auditoría de plataforma, las claves foráneas y los identificadores no quedan colgando y no se reutilizan
  UPDATE public.organizations
     SET name = '[empresa eliminada]', status = 'purged', owner_user_id = NULL, plan_id = NULL, updated_at = now()
   WHERE id = p_org;
  table_name := 'organizations_tombstone'; deleted := 1; RETURN NEXT;

  -- Las personas exclusivas se borran; si alguna sigue referenciada por algo que se conserva, se ANONIMIZA (no se puede volver a entrar con esa cuenta ni se reutiliza su correo)
  n := 0;
  FOREACH u IN ARRAY v_users LOOP
    BEGIN
      DELETE FROM public.users WHERE id = u;
      n := n + 1;
    EXCEPTION WHEN foreign_key_violation THEN
      UPDATE public.users
         SET email = 'purged-' || id::text || '@purged.invalid', full_name = NULL, phone = NULL, password_hash = '$argon2id$purged', status = 'disabled',
             session_version = session_version + 1, deleted_at = now(), updated_at = now()
       WHERE id = u;
      v_anon := v_anon + 1;
    END;
  END LOOP;
  table_name := 'users'; deleted := n; RETURN NEXT;
  table_name := 'users_anonymized'; deleted := v_anon; RETURN NEXT;

  UPDATE public.organization_deletions SET export_token_hash = NULL WHERE id = v_del;
END
$$;
