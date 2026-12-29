ALTER TABLE "automations" DROP CONSTRAINT "automations_trigger_valid";--> statement-breakpoint
ALTER TABLE "meta_events" DROP CONSTRAINT "meta_events_status_valid";--> statement-breakpoint
ALTER TABLE "forms" ADD COLUMN "mark_lead" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- Los formularios que ya existen siguen marcando «Lead» como hasta hoy (reciben el valor al crear la columna, sin UPDATE bajo RLS); los nuevos nacen sin marcarlo
ALTER TABLE "forms" ALTER COLUMN "mark_lead" SET DEFAULT false;--> statement-breakpoint
ALTER TABLE "meta_settings" ADD COLUMN "lead_without_click" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_trigger_valid" CHECK ("automations"."trigger_type" IN ('contact_created', 'message_received', 'opportunity_created', 'stage_changed', 'field_changed', 'sale_created', 'appointment_scheduled', 'appointment_rescheduled', 'appointment_cancelled', 'appointment_completed', 'follow_up_activated', 'follow_up_step_sent', 'follow_up_finished_no_reply', 'follow_up_replied', 'contact_qualified', 'form_submitted'));--> statement-breakpoint
ALTER TABLE "meta_events" ADD CONSTRAINT "meta_events_status_valid" CHECK ("meta_events"."status" IN ('pending', 'sent', 'skipped', 'blocked', 'failed', 'expired', 'cancelled', 'held'));