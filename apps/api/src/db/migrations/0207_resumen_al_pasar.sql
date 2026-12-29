ALTER TABLE "ai_conversation_state" DROP CONSTRAINT "ai_conversation_state_counts_valid";--> statement-breakpoint
ALTER TABLE "ai_holds" DROP CONSTRAINT "ai_holds_kind_valid";--> statement-breakpoint
ALTER TABLE "ai_ledger" DROP CONSTRAINT "ai_ledger_kind_valid";--> statement-breakpoint
ALTER TABLE "ai_ledger" DROP CONSTRAINT "ai_ledger_sign_by_kind";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "handoff_summary_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_conversation_state" ADD COLUMN "summary_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_conversation_state" ADD COLUMN "summary_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "ai_conversation_state_summary_idx" ON "ai_conversation_state" USING btree ("organization_id","summary_next_at") WHERE "ai_conversation_state"."summary_next_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_conversation_state" ADD CONSTRAINT "ai_conversation_state_counts_valid" CHECK ("ai_conversation_state"."version" >= 1 AND "ai_conversation_state"."turns" >= 0 AND "ai_conversation_state"."unsupported_streak" >= 0 AND "ai_conversation_state"."attempts" >= 0 AND "ai_conversation_state"."summary_attempts" >= 0);--> statement-breakpoint
ALTER TABLE "ai_holds" ADD CONSTRAINT "ai_holds_kind_valid" CHECK ("ai_holds"."kind" IN ('use', 'test', 'suggest', 'follow_up', 'variants', 'summary'));--> statement-breakpoint
ALTER TABLE "ai_ledger" ADD CONSTRAINT "ai_ledger_kind_valid" CHECK ("ai_ledger"."kind" IN ('welcome', 'grant', 'purchase', 'use', 'test', 'suggest', 'follow_up', 'variants', 'summary'));--> statement-breakpoint
ALTER TABLE "ai_ledger" ADD CONSTRAINT "ai_ledger_sign_by_kind" CHECK (("ai_ledger"."kind" IN ('welcome', 'grant', 'purchase') AND "ai_ledger"."credits" > 0) OR ("ai_ledger"."kind" IN ('use', 'test', 'suggest', 'follow_up', 'variants', 'summary') AND "ai_ledger"."credits" < 0));