CREATE TABLE `realtime_commitments` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bytes` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `realtime_commitments_expires_at_idx` ON `realtime_commitments` (`expires_at`);