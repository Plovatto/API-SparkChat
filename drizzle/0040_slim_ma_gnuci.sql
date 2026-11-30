CREATE TABLE `group_call_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`call_id` text NOT NULL,
	`inviter_id` text NOT NULL,
	`invitee_id` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`state` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `group_call_invites_call_invitee_ringing_idx` ON `group_call_invites` (`call_id`,`invitee_id`) WHERE "group_call_invites"."state" = 'ringing';--> statement-breakpoint
CREATE INDEX `group_call_invites_invitee_id_idx` ON `group_call_invites` (`invitee_id`);--> statement-breakpoint
CREATE TABLE `group_call_participants` (
	`id` text PRIMARY KEY NOT NULL,
	`call_id` text NOT NULL,
	`user_id` text NOT NULL,
	`device_token` text NOT NULL,
	`auth_session_id` text NOT NULL,
	`joined_at` text NOT NULL,
	`left_at` text,
	`leave_reason` text,
	`last_heartbeat_at` text NOT NULL,
	`lease_expires_at` integer,
	`lease_audio` integer DEFAULT 0 NOT NULL,
	`lease_video` integer DEFAULT 0 NOT NULL,
	`lease_covered_until` integer,
	`turn_username` text,
	`turn_revoked_at` text,
	`relay_ms` integer DEFAULT 0 NOT NULL,
	`relay_since` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `group_call_participants_user_live_idx` ON `group_call_participants` (`user_id`) WHERE "group_call_participants"."left_at" IS NULL;--> statement-breakpoint
CREATE INDEX `group_call_participants_call_id_idx` ON `group_call_participants` (`call_id`);--> statement-breakpoint
CREATE TABLE `group_call_sfu_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`call_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`close_requested_at` integer,
	`closed_at` integer,
	`overrun_until` integer
);
--> statement-breakpoint
CREATE INDEX `group_call_sfu_sessions_call_id_idx` ON `group_call_sfu_sessions` (`call_id`);--> statement-breakpoint
CREATE INDEX `group_call_sfu_sessions_user_id_idx` ON `group_call_sfu_sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `group_call_tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`call_id` text NOT NULL,
	`direction` text NOT NULL,
	`kind` text NOT NULL,
	`mid` text NOT NULL,
	`track_name` text NOT NULL,
	`source_track_id` text,
	`rid` text,
	`created_at` integer NOT NULL,
	`close_requested_at` integer,
	`closed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `group_call_tracks_session_mid_open_idx` ON `group_call_tracks` (`session_id`,`mid`) WHERE "group_call_tracks"."closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX `group_call_tracks_source_track_id_idx` ON `group_call_tracks` (`source_track_id`);--> statement-breakpoint
CREATE INDEX `group_call_tracks_close_requested_idx` ON `group_call_tracks` (`close_requested_at`) WHERE "group_call_tracks"."closed_at" IS NULL;--> statement-breakpoint
CREATE TABLE `group_calls` (
	`id` text PRIMARY KEY NOT NULL,
	`origin` text NOT NULL,
	`room_id` text,
	`source_call_id` text,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`topology` text NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`ended_at` text,
	`end_reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `group_calls_room_live_idx` ON `group_calls` (`room_id`) WHERE "group_calls"."state" != 'ended' AND "group_calls"."room_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `group_calls_source_live_idx` ON `group_calls` (`source_call_id`) WHERE "group_calls"."state" != 'ended' AND "group_calls"."source_call_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `group_calls_state_idx` ON `group_calls` (`state`);--> statement-breakpoint
ALTER TABLE `realtime_commitments` ADD `kind` text DEFAULT 'turn' NOT NULL;