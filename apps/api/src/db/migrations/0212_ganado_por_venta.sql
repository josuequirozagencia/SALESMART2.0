-- ADR-108: los contactos que YA tienen una venta vigente o la etiqueta «Venta» quedan en la etapa ganada. Solo datos, una vez; lo nuevo lo hace la aplicación (`OpportunitiesService.markWon`, mismas reglas).
-- No avisa a las automatizaciones ni manda nada a nadie. Quien solo tiene ventas anuladas no se toca, ni quien ya tiene (o tuvo y se borró) una oportunidad ganada.
-- Con RLS forzada se trabaja empresa por empresa. La fecha de cierre es la de la venta (nunca anterior a la oportunidad), para que la analítica de hoy no se infle.
DO $$
DECLARE
  o RECORD;
  c RECORD;
  opp RECORD;
  pipe uuid;
  won uuid;
  opp_id uuid;
  closed timestamptz;
BEGIN
  FOR o IN SELECT "id" FROM "organizations" WHERE "deleted_at" IS NULL LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    FOR c IN
      SELECT ct."id", ct."owner_id", s."amount", s."currency", s."seller_id", s."created_at" AS sold_at
      FROM "contacts" ct
      LEFT JOIN LATERAL (
        SELECT * FROM "sales" x WHERE x."organization_id" = o."id" AND x."contact_id" = ct."id" AND x."status" = 'active' ORDER BY x."created_at" DESC LIMIT 1
      ) s ON true
      WHERE ct."organization_id" = o."id" AND ct."deleted_at" IS NULL
        AND (
          s."id" IS NOT NULL
          OR (
            EXISTS (
              SELECT 1 FROM "contact_tags" l JOIN "tags" t ON t."organization_id" = l."organization_id" AND t."id" = l."tag_id"
              WHERE l."organization_id" = o."id" AND l."contact_id" = ct."id" AND t."deleted_at" IS NULL
                AND (t."system_key" = 'sale' OR (NOT t."is_system" AND lower(btrim(t."name")) = 'venta'))
            )
            AND NOT EXISTS (SELECT 1 FROM "sales" y WHERE y."organization_id" = o."id" AND y."contact_id" = ct."id")
          )
        )
        AND NOT EXISTS (SELECT 1 FROM "opportunities" w WHERE w."organization_id" = o."id" AND w."contact_id" = ct."id" AND w."status" = 'won')
      ORDER BY ct."id"
    LOOP
      SELECT * INTO opp FROM "opportunities" q
        WHERE q."organization_id" = o."id" AND q."contact_id" = c."id" AND q."deleted_at" IS NULL
        ORDER BY (q."status" = 'open') DESC, q."created_at" DESC, q."id" DESC LIMIT 1;
      IF FOUND THEN
        SELECT g."id" INTO won FROM "pipeline_stages" g WHERE g."organization_id" = o."id" AND g."pipeline_id" = opp."pipeline_id" AND g."kind" = 'won' AND g."deleted_at" IS NULL;
        CONTINUE WHEN won IS NULL;
        closed := greatest(coalesce(c.sold_at, now()), opp."created_at");
        UPDATE "opportunities" SET "stage_id" = won, "status" = 'won', "lost_reason" = NULL, "closed_at" = closed, "stage_entered_at" = closed, "updated_at" = now()
          WHERE "organization_id" = o."id" AND "id" = opp."id";
        INSERT INTO "stage_history" ("id", "organization_id", "opportunity_id", "from_stage_id", "to_stage_id", "origin") VALUES (gen_random_uuid(), o."id", opp."id", opp."stage_id", won, 'system');
      ELSE
        SELECT p."id" INTO pipe FROM "pipelines" p WHERE p."organization_id" = o."id" AND p."deleted_at" IS NULL ORDER BY p."position", p."id" LIMIT 1;
        IF pipe IS NULL THEN
          -- La empresa nunca abrió «Oportunidades»: el mismo pipeline por omisión que crea la aplicación
          pipe := gen_random_uuid();
          INSERT INTO "pipelines" ("id", "organization_id", "name", "position") VALUES (pipe, o."id", 'Ventas', 0);
          INSERT INTO "pipeline_stages" ("id", "organization_id", "pipeline_id", "name", "position", "kind", "color") VALUES
            (gen_random_uuid(), o."id", pipe, 'Nuevo', 0, 'open', 'blue'),
            (gen_random_uuid(), o."id", pipe, 'Contactado', 1, 'open', 'teal'),
            (gen_random_uuid(), o."id", pipe, 'Calificado', 2, 'open', 'violet'),
            (gen_random_uuid(), o."id", pipe, 'Propuesta', 3, 'open', 'amber'),
            (gen_random_uuid(), o."id", pipe, 'Ganado', 4, 'won', 'green');
        END IF;
        SELECT g."id" INTO won FROM "pipeline_stages" g WHERE g."organization_id" = o."id" AND g."pipeline_id" = pipe AND g."kind" = 'won' AND g."deleted_at" IS NULL;
        CONTINUE WHEN won IS NULL;
        opp_id := gen_random_uuid();
        closed := coalesce(c.sold_at, now());
        INSERT INTO "opportunities" ("id", "organization_id", "pipeline_id", "stage_id", "contact_id", "amount", "currency", "owner_id", "status", "closed_at", "stage_entered_at", "created_at")
          VALUES (opp_id, o."id", pipe, won, c."id", coalesce(c."amount", 0), coalesce(c."currency", 'USD'), coalesce(c."seller_id", c."owner_id"), 'won', closed, closed, closed);
        INSERT INTO "stage_history" ("id", "organization_id", "opportunity_id", "from_stage_id", "to_stage_id", "origin") VALUES (gen_random_uuid(), o."id", opp_id, NULL, won, 'system');
      END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
