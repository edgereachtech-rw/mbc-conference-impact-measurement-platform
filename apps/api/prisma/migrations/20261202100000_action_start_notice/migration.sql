-- The one email on an action's planned start day (2026-12-02): the start date it was sent for,
-- so it goes once per date. Expand-only.
ALTER TABLE "transfer_plan_action" ADD COLUMN "start_notice_for" DATE;
