CREATE TABLE `board` (
	`id` text PRIMARY KEY NOT NULL,
	`family` text NOT NULL,
	`chip` text,
	`fingerprint_kind` text NOT NULL,
	`fingerprint_value` text NOT NULL,
	`status` text NOT NULL,
	`status_detail` text,
	`recoverable` integer DEFAULT false NOT NULL,
	`flash_size` integer,
	`last_slot_id` text,
	`needs_cleanup` integer DEFAULT false NOT NULL,
	`efuse_baseline` text,
	`efuse_baseline_at` integer,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`last_slot_id`) REFERENCES `slot`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `board_fingerprint` ON `board` (`fingerprint_kind`,`fingerprint_value`);--> statement-breakpoint
CREATE TABLE `board_health` (
	`board_id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`since` integer NOT NULL,
	`erase_regions` text DEFAULT '[]' NOT NULL,
	`flash_writes` integer DEFAULT 0 NOT NULL,
	`leases` integer DEFAULT 0 NOT NULL,
	`leased_seconds` integer DEFAULT 0 NOT NULL,
	`powered_seconds` integer DEFAULT 0 NOT NULL,
	`cleanups` integer DEFAULT 0 NOT NULL,
	`resets` integer DEFAULT 0 NOT NULL,
	`power_cycles` integer DEFAULT 0 NOT NULL,
	`failures` text DEFAULT '{}' NOT NULL,
	`last_verify_at` integer,
	`last_verify_ok` integer,
	`last_self_test_at` integer,
	`last_self_test_flash` text,
	`last_self_test_psram` text,
	`last_deep_test_at` integer,
	`last_deep_test_ok` integer,
	FOREIGN KEY (`board_id`) REFERENCES `board`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `board_interface` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`board_id` text NOT NULL,
	`type` text NOT NULL,
	`slot_id` text NOT NULL,
	`vid` text NOT NULL,
	`pid` text NOT NULL,
	`usb_serial` text,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`board_id`) REFERENCES `board`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`slot_id`) REFERENCES `slot`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `board_interface_board_type` ON `board_interface` (`board_id`,`type`);--> statement-breakpoint
CREATE INDEX `board_interface_slot` ON `board_interface` (`slot_id`);--> statement-breakpoint
CREATE TABLE `board_settings` (
	`board_id` text PRIMARY KEY NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`note` text,
	`efuse_protection` integer DEFAULT true NOT NULL,
	`keep_powered` integer DEFAULT false NOT NULL,
	`cleanup` text DEFAULT 'full' NOT NULL,
	`excluded` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`board_id`) REFERENCES `board`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`type` text NOT NULL,
	`level` text NOT NULL,
	`at` integer NOT NULL,
	`board_id` text,
	`lease_id` text,
	`ticket_id` text,
	`data` text NOT NULL,
	`notification` integer DEFAULT false NOT NULL,
	`read_at` integer
);
--> statement-breakpoint
CREATE INDEX `event_at` ON `event` (`at`);--> statement-breakpoint
CREATE INDEX `event_notification` ON `event` (`notification`,`read_at`);--> statement-breakpoint
CREATE TABLE `hub` (
	`path` text PRIMARY KEY NOT NULL,
	`vid` text NOT NULL,
	`pid` text NOT NULL,
	`first_seen_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `idempotency_key` (
	`owner_kind` text NOT NULL,
	`owner_name` text NOT NULL,
	`key` text NOT NULL,
	`request_hash` text NOT NULL,
	`lease_id` text,
	`ticket_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`owner_kind`, `owner_name`, `key`)
);
--> statement-breakpoint
CREATE INDEX `idempotency_key_created` ON `idempotency_key` (`created_at`);--> statement-breakpoint
CREATE TABLE `lease` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_name` text NOT NULL,
	`mode` text NOT NULL,
	`label` text,
	`note` text,
	`ticket_id` text,
	`idle_timeout` integer,
	`max_duration` integer,
	`created_at` integer NOT NULL,
	`claimed_at` integer,
	`last_activity_at` integer,
	`idle_expires_at` integer,
	`hard_expires_at` integer,
	`until` integer,
	`ended_at` integer,
	`end_reason` text,
	`end_detail` text,
	`end_board_id` text,
	CONSTRAINT "lease_end_reason_with_end" CHECK((ended_at IS NULL) = (end_reason IS NULL))
);
--> statement-breakpoint
CREATE INDEX `lease_active` ON `lease` (`ended_at`);--> statement-breakpoint
CREATE INDEX `lease_owner` ON `lease` (`owner_kind`,`owner_name`);--> statement-breakpoint
CREATE TABLE `lease_item` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lease_id` text NOT NULL,
	`position` integer NOT NULL,
	`kind` text NOT NULL,
	`board_id` text,
	`resource_id` text,
	`selector` text NOT NULL,
	`tunnel_flashed` integer DEFAULT false NOT NULL,
	`baud` integer,
	`dtr` integer,
	`rts` integer,
	`telnet_state` text,
	FOREIGN KEY (`lease_id`) REFERENCES `lease`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`board_id`) REFERENCES `board`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resource_id`) REFERENCES `resource`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "lease_item_target" CHECK((kind = 'board' AND board_id IS NOT NULL AND resource_id IS NULL) OR (kind <> 'board' AND board_id IS NULL AND resource_id IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lease_item_position` ON `lease_item` (`lease_id`,`position`);--> statement-breakpoint
CREATE INDEX `lease_item_board` ON `lease_item` (`board_id`);--> statement-breakpoint
CREATE TABLE `log_segment` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lease_id` text NOT NULL,
	`board_id` text NOT NULL,
	`seq` integer NOT NULL,
	`path` text NOT NULL,
	`boot_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`started_mono_us` integer NOT NULL,
	`ended_at` integer,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`lease_id`) REFERENCES `lease`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `log_segment_seq` ON `log_segment` (`lease_id`,`board_id`,`seq`);--> statement-breakpoint
CREATE TABLE `operation` (
	`id` text PRIMARY KEY NOT NULL,
	`lease_id` text NOT NULL,
	`board_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`error_code` text,
	FOREIGN KEY (`lease_id`) REFERENCES `lease`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`board_id`) REFERENCES `board`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `operation_state` ON `operation` (`state`);--> statement-breakpoint
CREATE INDEX `operation_lease` ON `operation` (`lease_id`);--> statement-breakpoint
CREATE TABLE `resource` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`interface` text,
	`settings` text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `setting` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `slot` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_path` text NOT NULL,
	`port` integer NOT NULL,
	`usb3_twin` text,
	`power_backend` text DEFAULT 'none' NOT NULL,
	`power_verdict` text DEFAULT 'unverified' NOT NULL,
	`power_verdict_at` integer,
	`power_state` text DEFAULT 'unknown' NOT NULL,
	`first_seen_at` integer NOT NULL,
	FOREIGN KEY (`hub_path`) REFERENCES `hub`(`path`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `slot_hub_port` ON `slot` (`hub_path`,`port`);--> statement-breakpoint
CREATE TABLE `ticket` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_name` text NOT NULL,
	`state` text NOT NULL,
	`queue_order` integer NOT NULL,
	`mode` text NOT NULL,
	`idle_timeout` integer NOT NULL,
	`until` integer,
	`label` text,
	`created_at` integer NOT NULL,
	`last_heartbeat_at` integer,
	`starving_since` integer,
	`lease_id` text,
	`ended_at` integer,
	`end_error_code` text,
	FOREIGN KEY (`lease_id`) REFERENCES `lease`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_queue_order` ON `ticket` (`queue_order`);--> statement-breakpoint
CREATE INDEX `ticket_state` ON `ticket` (`state`);--> statement-breakpoint
CREATE TABLE `ticket_item` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ticket_id` text NOT NULL,
	`position` integer NOT NULL,
	`kind` text NOT NULL,
	`selector` text NOT NULL,
	`reserved_board_id` text,
	`reserved_at` integer,
	FOREIGN KEY (`ticket_id`) REFERENCES `ticket`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`reserved_board_id`) REFERENCES `board`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_item_position` ON `ticket_item` (`ticket_id`,`position`);--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_item_reserved_board` ON `ticket_item` (`reserved_board_id`);