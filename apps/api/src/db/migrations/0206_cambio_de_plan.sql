ALTER TABLE "billing_orders" ADD COLUMN "discount" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD COLUMN "cancel_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD COLUMN "cancel_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD COLUMN "cancel_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "next_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_next_plan_id_plans_id_fk" FOREIGN KEY ("next_plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_orders_cancel_due_idx" ON "billing_orders" USING btree ("organization_id","cancel_next_at") WHERE "billing_orders"."cancel_requested_at" IS NOT NULL AND "billing_orders"."cancelled_at" IS NULL;--> statement-breakpoint
ALTER TABLE "billing_orders" ADD CONSTRAINT "billing_orders_discount_valid" CHECK ("billing_orders"."discount" >= 0 AND "billing_orders"."discount" <= 1000000 AND ("billing_orders"."discount" = 0 OR "billing_orders"."kind" = 'plan'));--> statement-breakpoint
ALTER TABLE "billing_orders" ADD CONSTRAINT "billing_orders_cancel_consistent" CHECK ("billing_orders"."cancel_attempts" >= 0 AND ("billing_orders"."cancel_requested_at" IS NOT NULL OR ("billing_orders"."cancel_next_at" IS NULL AND "billing_orders"."cancelled_at" IS NULL)));