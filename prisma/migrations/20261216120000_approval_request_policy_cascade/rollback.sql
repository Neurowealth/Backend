-- Rollback for 20261216120000_approval_request_policy_cascade (#902).
-- Restores ON DELETE RESTRICT on approval_requests.policyId.
--
-- Irreversible consequence: Any approval_requests rows that were already
-- cascade-deleted when their parent approval_policy was removed cannot be
-- restored by this rollback.
ALTER TABLE "approval_requests" DROP CONSTRAINT "approval_requests_policyId_fkey";
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_policyId_fkey"
  FOREIGN KEY ("policyId") REFERENCES "approval_policies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
