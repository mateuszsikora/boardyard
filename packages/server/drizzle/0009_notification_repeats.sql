ALTER TABLE `event` ADD `notification_key` text;--> statement-breakpoint
ALTER TABLE `event` ADD `notification_count` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `event` ADD `notification_last_at` integer;--> statement-breakpoint
CREATE INDEX `event_notification_key` ON `event` (`notification_key`);