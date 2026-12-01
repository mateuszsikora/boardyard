ALTER TABLE `board_health` ADD `flash_warnings` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `board_settings` ADD `led` text DEFAULT 'auto' NOT NULL;--> statement-breakpoint
ALTER TABLE `lease_item` ADD `flash_regions` text DEFAULT '[]' NOT NULL;