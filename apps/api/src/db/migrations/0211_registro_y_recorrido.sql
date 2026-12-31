ALTER TABLE "meta_events" DROP CONSTRAINT "meta_events_type_valid";--> statement-breakpoint
ALTER TABLE "tags" DROP CONSTRAINT "tags_system_key_valid";--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "mark_registration" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "meta_events" ADD CONSTRAINT "meta_events_type_valid" CHECK ("meta_events"."type" IN ('Lead', 'CompleteRegistration', 'Schedule', 'Purchase', 'SaleCanceled', 'InitiateCheckout'));--> statement-breakpoint
ALTER TABLE "tags" ADD CONSTRAINT "tags_system_key_valid" CHECK ("tags"."system_key" IS NULL OR "tags"."system_key" IN ('lead', 'registration', 'appointment', 'sale', 'checkout'));