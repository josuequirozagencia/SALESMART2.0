-- ADR-82 (82.2): entrada de mensajes por Zernio. Un canal de la Bandeja por cuenta social (proveedor `zernio`) y el identificador de la persona en Messenger o Instagram Direct como identidad
-- del contacto. No crea tablas: los avisos se guardan en `webhook_events`. Las cuentas ya conectadas reciben su canal con el primer aviso o al refrescar.
ALTER TABLE "channel_accounts" DROP CONSTRAINT "channel_accounts_provider_valid";--> statement-breakpoint
ALTER TABLE "contact_identities" DROP CONSTRAINT "contact_identities_kind_valid";--> statement-breakpoint
ALTER TABLE "social_accounts" ADD COLUMN "channel_account_id" uuid;--> statement-breakpoint
ALTER TABLE "social_accounts" ADD CONSTRAINT "social_accounts_channel_fk" FOREIGN KEY ("organization_id","channel_account_id") REFERENCES "public"."channel_accounts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "social_accounts_channel_uq" ON "social_accounts" USING btree ("organization_id","channel_account_id") WHERE "social_accounts"."channel_account_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_provider_valid" CHECK ("channel_accounts"."provider" IN ('meta_cloud', 'evolution', 'ghl', 'zernio'));--> statement-breakpoint
ALTER TABLE "contact_identities" ADD CONSTRAINT "contact_identities_sender_shape" CHECK ("contact_identities"."kind" NOT IN ('fb_sender', 'ig_sender') OR "contact_identities"."value" ~ '^[A-Za-z0-9_.:-]{1,128}$');--> statement-breakpoint
ALTER TABLE "contact_identities" ADD CONSTRAINT "contact_identities_kind_valid" CHECK ("contact_identities"."kind" IN ('wa_lid', 'wa_bsuid', 'fb_sender', 'ig_sender'));
