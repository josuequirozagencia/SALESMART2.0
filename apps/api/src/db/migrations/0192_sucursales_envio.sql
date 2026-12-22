-- Pixel y mensajería por sucursal · Fases 2 y 3 (ADR-90). Sin tablas nuevas.
-- 1) Una conexión de WAHA también puede tener su cuenta de WhatsApp Business escrita a mano (WAHA llegó después de la 0190).
-- 2) Se vuelve a rellenar por qué conexión entró cada clic guardado desde la Fase 1: hasta ahora nada lo anotaba. Mismo criterio que la 0190 (solo cuando se sabe sin adivinar).
ALTER TABLE "channel_accounts" DROP CONSTRAINT "channel_accounts_meta_waba_provider";--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_meta_waba_provider" CHECK ("channel_accounts"."meta_waba_id" IS NULL OR "channel_accounts"."provider" IN ('evolution', 'waha', 'zernio'));--> statement-breakpoint
-- Datos, empresa por empresa (RLS forzada también para el dueño de las tablas)
DO $$ DECLARE o RECORD; BEGIN
  FOR o IN SELECT "id" FROM "organizations" LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    -- 1. Por qué conexión entró cada clic o primer mensaje ya guardado: el mensaje entrante del mismo contacto en el mismo instante, si hay uno solo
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
    -- 2. La conexión del ÚLTIMO clic de cada contacto (el que manda los eventos): la del toque con ese mismo ctwa_clid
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
