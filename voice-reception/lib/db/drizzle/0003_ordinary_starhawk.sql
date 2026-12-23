CREATE TABLE IF NOT EXISTS "reception_staff_sessions" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"fingerprint" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reception_staff_sessions" ENABLE ROW LEVEL SECURITY;