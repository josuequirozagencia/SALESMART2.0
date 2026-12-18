-- WAHA se incorpora como segundo adaptador QR. El proveedor queda por conexión para migrar empresas gradualmente (ADR-91).
ALTER TABLE "channel_accounts" DROP CONSTRAINT "channel_accounts_provider_valid";--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_provider_valid" CHECK ("channel_accounts"."provider" IN ('meta_cloud', 'evolution', 'waha', 'ghl', 'zernio'));
