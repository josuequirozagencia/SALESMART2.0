-- Precio negociable (2026-12-16, aprobado por el responsable): el administrador marca qué productos se pueden negociar al vender, y el permiso nuevo
-- `sales.negotiate_price` deja cambiar el total de la venta en esos productos. Sin el permiso, o en un producto no negociable, el total es precio × cantidad.
-- Los productos que ya existen empiezan NEGOCIABLES (decisión del responsable: nada cambia para los asesores hasta que se desmarquen); los nuevos, no.
ALTER TABLE "queue_products" ADD COLUMN "negotiable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "queue_products" ALTER COLUMN "negotiable" SET DEFAULT false;--> statement-breakpoint
-- Fuente en código: src/rbac/catalog.ts (vigilada por test). El administrador lo tiene; al asesor se lo concede el administrador por persona.
INSERT INTO "permissions" ("key", "scope", "description") VALUES
  ('sales.negotiate_price', 'tenant', 'sales.negotiate_price');--> statement-breakpoint
INSERT INTO "role_permissions" ("role_key", "permission_key") VALUES
  ('client_admin', 'sales.negotiate_price');
