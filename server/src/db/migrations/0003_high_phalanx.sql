CREATE INDEX IF NOT EXISTS "announcements_created_by_idx" ON "announcements" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "backup_snapshots_created_by_idx" ON "backup_snapshots" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "badges_event_idx" ON "badges" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "badges_created_by_idx" ON "badges" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "challenges_created_by_idx" ON "challenges" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "events_created_by_idx" ON "events" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hill_states_owner_idx" ON "hill_states" USING btree ("owner_team_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "instances_provider_ref_idx" ON "instances" USING btree ("provider_ref");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "instances_ref_idx" ON "instances" USING btree ("ref_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "instances_live_ref_uid" ON "instances" USING btree ("event_id","team_id","kind","ref_id") WHERE "instances"."status" <> 'destroyed';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phase_snapshots_team_idx" ON "phase_snapshots" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "range_templates_created_by_idx" ON "range_templates" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "score_snapshots_team_idx" ON "score_snapshots" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scoring_events_event_team_idx" ON "scoring_events" USING btree ("event_id","team_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scoring_events_event_created_idx" ON "scoring_events" USING btree ("event_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "submissions_event_idx" ON "submissions" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "teams_created_by_idx" ON "teams" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "training_progress_challenge_idx" ON "training_progress" USING btree ("challenge_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_badges_badge_idx" ON "user_badges" USING btree ("badge_id");