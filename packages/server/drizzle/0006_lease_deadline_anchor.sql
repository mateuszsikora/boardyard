ALTER TABLE `lease` ADD `hard_expires_boot_id` text;--> statement-breakpoint
ALTER TABLE `lease` ADD `hard_expires_mono` integer;--> statement-breakpoint
ALTER TABLE `lease` ADD `hard_expires_synced` integer DEFAULT false NOT NULL;