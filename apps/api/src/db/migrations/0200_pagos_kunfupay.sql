-- ADR-102 «Cobro en línea con Kunfu Pay detrás de PaymentProvider»: precio en los planes, paquetes de créditos (plataforma), órdenes de pago, suscripción y avisos aplicados de la pasarela (negocio), y el tipo «purchase» en el libro de créditos.
-- Compatible con el código anterior (solo añade y amplía), así que puede aplicarse antes de desplegar.
CREATE TABLE "billing_orders" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"plan_id" uuid,
	"credit_pack_id" uuid,
	"item_name" text NOT NULL,
	"credits" integer,
	"billing_period" text,
	"amount" numeric(14, 2) NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text,
	"checkout_url" text,
	"failure_reason" text,
	"idempotency_key" text NOT NULL,
	"created_by" uuid,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_orders_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "billing_orders_kind_valid" CHECK ("billing_orders"."kind" IN ('plan', 'credits')),
	CONSTRAINT "billing_orders_shape" CHECK (("billing_orders"."kind" = 'plan' AND "billing_orders"."plan_id" IS NOT NULL AND "billing_orders"."credit_pack_id" IS NULL AND "billing_orders"."credits" IS NULL AND "billing_orders"."billing_period" IN ('monthly', 'yearly')) OR ("billing_orders"."kind" = 'credits' AND "billing_orders"."credit_pack_id" IS NOT NULL AND "billing_orders"."plan_id" IS NULL AND "billing_orders"."credits" > 0 AND "billing_orders"."billing_period" IS NULL)),
	CONSTRAINT "billing_orders_status_valid" CHECK ("billing_orders"."status" IN ('pending', 'paid', 'failed', 'expired')),
	CONSTRAINT "billing_orders_paid_consistent" CHECK (("billing_orders"."status" = 'paid') = ("billing_orders"."paid_at" IS NOT NULL)),
	CONSTRAINT "billing_orders_amount_valid" CHECK ("billing_orders"."amount" > 0 AND "billing_orders"."amount" <= 1000000),
	CONSTRAINT "billing_orders_currency_valid" CHECK ("billing_orders"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "billing_orders_provider_valid" CHECK ("billing_orders"."provider" IN ('kunfupay', 'fake')),
	CONSTRAINT "billing_orders_text_len" CHECK (length(btrim("billing_orders"."item_name")) BETWEEN 1 AND 80 AND length("billing_orders"."idempotency_key") BETWEEN 8 AND 100 AND ("billing_orders"."provider_ref" IS NULL OR length("billing_orders"."provider_ref") <= 200) AND ("billing_orders"."checkout_url" IS NULL OR length("billing_orders"."checkout_url") <= 2000) AND ("billing_orders"."failure_reason" IS NULL OR length("billing_orders"."failure_reason") <= 200))
);
--> statement-breakpoint
ALTER TABLE "billing_orders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "credit_packs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"credits" integer NOT NULL,
	"price_amount" numeric(14, 2) NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_packs_name_len" CHECK (length(btrim("credit_packs"."name")) BETWEEN 1 AND 80),
	CONSTRAINT "credit_packs_credits_valid" CHECK ("credit_packs"."credits" BETWEEN 1 AND 10000000),
	CONSTRAINT "credit_packs_price_valid" CHECK ("credit_packs"."price_amount" > 0 AND "credit_packs"."price_amount" <= 1000000),
	CONSTRAINT "credit_packs_currency_valid" CHECK ("credit_packs"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE TABLE "payment_events" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"order_id" uuid,
	"outcome" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_events_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "payment_events_provider_valid" CHECK ("payment_events"."provider" IN ('kunfupay', 'fake')),
	CONSTRAINT "payment_events_outcome_valid" CHECK ("payment_events"."outcome" IN ('applied', 'ignored', 'mismatch')),
	CONSTRAINT "payment_events_text_len" CHECK (length("payment_events"."event_id") BETWEEN 1 AND 200 AND length("payment_events"."type") BETWEEN 1 AND 60)
);
--> statement-breakpoint
ALTER TABLE "payment_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"organization_id" uuid DEFAULT app_org() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"plan_id" uuid NOT NULL,
	"status" text NOT NULL,
	"current_period_end" timestamp with time zone NOT NULL,
	"provider" text NOT NULL,
	"provider_subscription_id" text,
	"last_order_id" uuid NOT NULL,
	"plan_applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "subscriptions_status_valid" CHECK ("subscriptions"."status" IN ('active', 'past_due', 'cancelled', 'expired')),
	CONSTRAINT "subscriptions_provider_valid" CHECK ("subscriptions"."provider" IN ('kunfupay', 'fake')),
	CONSTRAINT "subscriptions_ref_len" CHECK ("subscriptions"."provider_subscription_id" IS NULL OR length("subscriptions"."provider_subscription_id") <= 200)
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_ledger" DROP CONSTRAINT "ai_ledger_kind_valid";--> statement-breakpoint
ALTER TABLE "ai_ledger" DROP CONSTRAINT "ai_ledger_sign_by_kind";--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "price_amount" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "currency" text DEFAULT 'USD' NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "billing_period" text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD CONSTRAINT "billing_orders_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD CONSTRAINT "billing_orders_credit_pack_id_credit_packs_id_fk" FOREIGN KEY ("credit_pack_id") REFERENCES "public"."credit_packs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD CONSTRAINT "billing_orders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_order_fk" FOREIGN KEY ("organization_id","order_id") REFERENCES "public"."billing_orders"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_last_order_fk" FOREIGN KEY ("organization_id","last_order_id") REFERENCES "public"."billing_orders"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_orders_org_key_uq" ON "billing_orders" USING btree ("organization_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_orders_provider_ref_uq" ON "billing_orders" USING btree ("organization_id","provider","provider_ref") WHERE "billing_orders"."provider_ref" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "billing_orders_recent_idx" ON "billing_orders" USING btree ("organization_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_events_org_event_uq" ON "payment_events" USING btree ("organization_id","provider","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_org_uq" ON "subscriptions" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "ai_ledger" ADD CONSTRAINT "ai_ledger_kind_valid" CHECK ("ai_ledger"."kind" IN ('welcome', 'grant', 'purchase', 'use', 'test', 'suggest', 'follow_up', 'variants'));--> statement-breakpoint
ALTER TABLE "ai_ledger" ADD CONSTRAINT "ai_ledger_sign_by_kind" CHECK (("ai_ledger"."kind" IN ('welcome', 'grant', 'purchase') AND "ai_ledger"."credits" > 0) OR ("ai_ledger"."kind" IN ('use', 'test', 'suggest', 'follow_up', 'variants') AND "ai_ledger"."credits" < 0));--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_price_valid" CHECK ("plans"."price_amount" IS NULL OR ("plans"."price_amount" > 0 AND "plans"."price_amount" <= 1000000));--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_currency_valid" CHECK ("plans"."currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_billing_period_valid" CHECK ("plans"."billing_period" IN ('monthly', 'yearly'));--> statement-breakpoint
CREATE POLICY "billing_orders_tenant_isolation" ON "billing_orders" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
CREATE POLICY "payment_events_tenant_isolation" ON "payment_events" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
CREATE POLICY "subscriptions_tenant_isolation" ON "subscriptions" AS PERMISSIVE FOR ALL TO public USING (organization_id = app_org()) WITH CHECK (organization_id = app_org());--> statement-breakpoint
-- RLS FORZADA (ADR-24) y permisos de las tablas nuevas. Negocio: solo app_rw, sin DELETE (`payment_events` solo inserción). Plataforma: solo app_platform.
ALTER TABLE "billing_orders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscriptions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "billing_orders" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
REVOKE ALL ON TABLE "subscriptions" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
REVOKE ALL ON TABLE "payment_events" FROM PUBLIC, "app_platform", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "billing_orders" TO "app_rw";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "subscriptions" TO "app_rw";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "payment_events" TO "app_rw";--> statement-breakpoint
REVOKE ALL ON TABLE "credit_packs" FROM PUBLIC, "app_rw", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "credit_packs" TO "app_platform";
