-- ADR-102 (Kunfu Pay real): el producto de suscripción que la pasarela necesita para cobrar cada plan, uno por pasarela, plan y precio. TABLA DE PLATAFORMA (solo app_platform; sin DELETE).
-- Solo añade, así que puede aplicarse antes de desplegar el código que la usa.
CREATE TABLE "payment_products" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"plan_id" uuid NOT NULL,
	"price_key" text NOT NULL,
	"provider_product_id" text NOT NULL,
	"provider_plan_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_products_provider_valid" CHECK ("payment_products"."provider" IN ('kunfupay', 'fake')),
	CONSTRAINT "payment_products_text_len" CHECK (length("payment_products"."price_key") BETWEEN 8 AND 64 AND length("payment_products"."provider_product_id") BETWEEN 1 AND 200 AND ("payment_products"."provider_plan_id" IS NULL OR length("payment_products"."provider_plan_id") BETWEEN 1 AND 200))
);
--> statement-breakpoint
ALTER TABLE "payment_products" ADD CONSTRAINT "payment_products_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_products_uq" ON "payment_products" USING btree ("provider","plan_id","price_key");;--> statement-breakpoint
REVOKE ALL ON TABLE "payment_products" FROM PUBLIC, "app_rw", "app_identity";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "payment_products" TO "app_platform";
