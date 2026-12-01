ALTER TABLE `lease_item` ADD `power_slot_id` text REFERENCES slot(id);--> statement-breakpoint
ALTER TABLE `lease_item` ADD `power_restore_pending` integer DEFAULT false NOT NULL;