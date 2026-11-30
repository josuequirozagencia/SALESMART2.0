-- V26 · 26.3 (ADR-78): el agente de IA envía las fotos de los productos. Opciones del agente (apagadas), tope diario de la plataforma, el nombre de la herramienta en el registro y el índice para contar las fotos enviadas.
ALTER TABLE "ai_tool_calls" DROP CONSTRAINT "ai_tool_calls_tool_valid";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "share_products_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "share_prices" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_limits" ADD COLUMN "shares_per_day" integer DEFAULT 300 NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_ai_images_idx" ON "messages" USING btree ("organization_id","sent_at") WHERE "messages"."sender_type" = 'ai' AND "messages"."kind" = 'image';--> statement-breakpoint
ALTER TABLE "ai_limits" ADD CONSTRAINT "ai_limits_shares_valid" CHECK ("ai_limits"."shares_per_day" >= 1 AND "ai_limits"."shares_per_day" <= 10000);--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ADD CONSTRAINT "ai_tool_calls_tool_valid" CHECK ("ai_tool_calls"."tool" IN ('update_contact_fields', 'create_task', 'transfer_to_person', 'share_product_photos'));
