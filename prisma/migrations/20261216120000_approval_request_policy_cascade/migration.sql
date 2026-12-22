-- #902: Allow deleting a parent user whose child-scoped ApprovalPolicy is
-- referenced by a child's ApprovalRequest.
--
-- ApprovalPolicy.principalUserId cascades from users, but
-- approval_requests.policyId defaulted to ON DELETE RESTRICT, causing parent
-- deletion (including GDPR privacy erasure) to fail whenever a child had an
-- approval request referencing the parent's policy.
ALTER TABLE "approval_requests" DROP CONSTRAINT "approval_requests_policyId_fkey";
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_policyId_fkey"
  FOREIGN KEY ("policyId") REFERENCES "approval_policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
