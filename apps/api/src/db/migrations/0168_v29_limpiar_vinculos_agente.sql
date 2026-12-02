-- V29: quita los vínculos agente↔conexión cuya conexión ya está eliminada (borrado lógico). Eliminar una conexión dejaba el vínculo, y el agente no podía volver a guardar sus conexiones.
-- Idempotente: una segunda pasada no encuentra nada que borrar. No toca vínculos con conexiones vivas ni apagadas. Empresa por empresa: con RLS forzada, un DELETE sin app.org_id no tocaría ninguna fila.
DO $$ DECLARE o RECORD; BEGIN
  FOR o IN SELECT "id" FROM "organizations" LOOP
    PERFORM set_config('app.org_id', o."id"::text, true);
    DELETE FROM "agent_channels" ac USING "channel_accounts" ca
      WHERE ac."organization_id" = o."id" AND ca."organization_id" = ac."organization_id" AND ca."id" = ac."channel_id" AND ca."deleted_at" IS NOT NULL;
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END $$;
