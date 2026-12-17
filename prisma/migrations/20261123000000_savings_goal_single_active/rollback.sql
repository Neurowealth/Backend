-- Rollback for 20261123000000_savings_goal_single_active (#790, #893).
--
-- Drops the partial unique index enforcing at most one ACTIVE savings goal
-- per user.
--
-- Irreversible consequence: Once dropped, concurrent createGoal requests can
-- again insert multiple ACTIVE savings goals for the same user. Re-applying
-- the forward migration later will fail if duplicate ACTIVE rows are created
-- while the index is absent; any duplicates must be resolved before re-running.
DROP INDEX IF EXISTS "savings_goals_userId_active_key";
