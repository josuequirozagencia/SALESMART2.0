-- V27 (ADR-69): volumen base del sonido de notificación de la plataforma (50 a 200 %). La tabla ya es de plataforma; no cambian permisos.
ALTER TABLE "platform_branding" ADD COLUMN "sound_gain" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_branding" ADD CONSTRAINT "platform_branding_sound_gain" CHECK ("platform_branding"."sound_gain" BETWEEN 50 AND 200);
