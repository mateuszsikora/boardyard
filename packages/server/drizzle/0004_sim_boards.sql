CREATE TABLE `sim_board` (
	`id` text PRIMARY KEY NOT NULL,
	`chip` text NOT NULL,
	`mac` text NOT NULL,
	`image` text NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `board`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sim_board_mac_unique` ON `sim_board` (`mac`);