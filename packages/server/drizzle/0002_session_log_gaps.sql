ALTER TABLE `log_segment` ADD `lost_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `log_segment` ADD `gap_us` integer;