CREATE TYPE "public"."phase_status" AS ENUM('upcoming', 'active', 'completed', 'skipped');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "phase_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phase_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"breakdown" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rank" integer,
	"advanced" boolean DEFAULT false NOT NULL,
	"phase_max" integer,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "phases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"mode" text NOT NULL,
	"order" integer DEFAULT 1 NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "phase_status" DEFAULT 'upcoming' NOT NULL,
	"scheduled_start_at" timestamp with time zone,
	"scheduled_end_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "phase_snapshots" ADD CONSTRAINT "phase_snapshots_phase_id_phases_id_fk" FOREIGN KEY ("phase_id") REFERENCES "public"."phases"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "phase_snapshots" ADD CONSTRAINT "phase_snapshots_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "phases" ADD CONSTRAINT "phases_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "phase_snapshots_phase_team_uid" ON "phase_snapshots" USING btree ("phase_id","team_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phase_snapshots_phase_idx" ON "phase_snapshots" USING btree ("phase_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "phases_event_slug_uid" ON "phases" USING btree ("event_id","slug");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phases_event_idx" ON "phases" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phases_schedule_idx" ON "phases" USING btree ("event_id","status","scheduled_start_at");