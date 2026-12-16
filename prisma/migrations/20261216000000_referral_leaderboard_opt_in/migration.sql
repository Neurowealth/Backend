-- #908: the public referral leaderboard must not reveal display names without
-- consent. Opt-in defaults to false; existing users are not exposed.
ALTER TABLE "users" ADD COLUMN "showOnReferralLeaderboard" BOOLEAN NOT NULL DEFAULT false;
