ALTER TABLE "ai_tool_calls" DROP CONSTRAINT "ai_tool_calls_tool_valid";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "pipeline_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "pipeline_rules" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "pipeline_create" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_pipeline_rules_valid" CHECK (jsonb_typeof("agents"."pipeline_rules") = 'array' AND jsonb_array_length("agents"."pipeline_rules") <= 20);--> statement-breakpoint
ALTER TABLE "ai_tool_calls" ADD CONSTRAINT "ai_tool_calls_tool_valid" CHECK ("ai_tool_calls"."tool" IN ('update_contact_fields', 'create_task', 'transfer_to_person', 'share_product_photos', 'check_availability', 'book_appointment', 'reschedule_appointment', 'cancel_appointment', 'update_contact_name', 'move_opportunity_stage'));