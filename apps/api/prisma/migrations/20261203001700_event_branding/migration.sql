-- An event's own branding and contact details (2026-12-01). Expand-only: null keeps the
-- platform's settings.
ALTER TABLE "event" ADD COLUMN "branding" JSONB;
