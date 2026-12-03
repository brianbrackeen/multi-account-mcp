CREATE TABLE `activity_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`client_id` integer,
	`connection_id` integer,
	`account_alias` text,
	`action` text NOT NULL,
	`status` text NOT NULL,
	`result_count` integer,
	`duration_ms` integer,
	`error_category` text,
	`ip` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `activity_logs_created_idx` ON `activity_logs` (`created_at`);--> statement-breakpoint
CREATE TABLE `connections` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`uuid` text NOT NULL,
	`provider` text NOT NULL,
	`provider_account_id` text NOT NULL,
	`alias` text NOT NULL,
	`email_enc` text NOT NULL,
	`access_token_enc` text NOT NULL,
	`refresh_token_enc` text,
	`token_expires_at` integer,
	`granted_scopes` text DEFAULT '' NOT NULL,
	`services` text DEFAULT '["mail"]' NOT NULL,
	`mail_capabilities` text DEFAULT '["read"]' NOT NULL,
	`status` text DEFAULT 'connected' NOT NULL,
	`last_success_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connections_alias_idx` ON `connections` (`alias`);--> statement-breakpoint
CREATE UNIQUE INDEX `connections_provider_account_idx` ON `connections` (`provider`,`provider_account_id`);--> statement-breakpoint
CREATE TABLE `mcp_clients` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`permissions` text DEFAULT '[]' NOT NULL,
	`allowed_connection_ids` text,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE TABLE `provider_credentials` (
	`provider` text PRIMARY KEY NOT NULL,
	`client_id_enc` text NOT NULL,
	`client_secret_enc` text NOT NULL,
	`config` text,
	`updated_at` integer NOT NULL
);
