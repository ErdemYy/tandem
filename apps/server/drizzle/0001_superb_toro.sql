ALTER TABLE "doc_replicas" ADD COLUMN "version_vector" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "doc_replicas" ADD COLUMN "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "doc_replicas_last_seen_idx" ON "doc_replicas" USING btree ("document_id","last_seen_at");