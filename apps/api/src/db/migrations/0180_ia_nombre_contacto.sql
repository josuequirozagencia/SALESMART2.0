ALTER TABLE "ai_tool_calls" DROP CONSTRAINT "ai_tool_calls_tool_valid";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "update_name_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "name_source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ADD CONSTRAINT "ai_tool_calls_tool_valid" CHECK ("ai_tool_calls"."tool" IN ('update_contact_fields', 'create_task', 'transfer_to_person', 'share_product_photos', 'check_availability', 'book_appointment', 'reschedule_appointment', 'cancel_appointment', 'update_contact_name'));--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_name_source_valid" CHECK ("contacts"."name_source" IN ('profile', 'manual', 'ai', 'import', 'form'));--> statement-breakpoint
-- Relleno PRUDENTE de `name_source` para los contactos que ya existen: por omisión `manual` (la IA no los toca). Pasan a `profile` solo los creados por un canal (createdBy nulo, origen WhatsApp,
-- Messenger, Instagram o GoHighLevel) cuyo nombre NINGUNA persona editó (la auditoría, de solo inserción, no tiene un cambio de `name` hecho por una persona); a `import` y `form`, los que vienen de una
-- importación o un formulario con la misma condición. Idempotente. Empresa por empresa: con RLS forzada, un UPDATE sin app.org_id no tocaría ninguna fila.
DO $$ DECLARE o RECORD; BEGIN
  FOR o IN SELECT "id" FROM "organizations" LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    UPDATE "contacts" c SET "name_source" = CASE
        WHEN c."source" = 'import' THEN 'import'
        WHEN c."source" = 'form' THEN 'form'
        ELSE 'profile' END
      WHERE c."organization_id" = o."id"
        AND c."name_source" = 'manual'
        AND (c."source" IN ('import', 'form') OR (c."created_by" IS NULL AND c."source" IN ('whatsapp', 'messenger', 'instagram', 'ghl')))
        AND NOT EXISTS (SELECT 1 FROM "audit_logs" a WHERE a."organization_id" = c."organization_id" AND a."entity_type" = 'contact' AND a."entity_id" = c."id" AND a."field" = 'name' AND a."source" = 'manual');
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
