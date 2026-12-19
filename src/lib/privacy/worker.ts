import { processExport } from './export';
import { processDeletion } from './deletion';
import { checkpoint, type Operation, type PrivacyAdmin } from './operations';
import { PrivacyError } from './auth';

export async function runPrivacyWorker(admin: PrivacyAdmin) {
  // Leave headroom below the 60-second route limit for durable release/response.
  const deadline = Date.now() + 50_000;
  const cleanup = await admin.rpc('cleanup_account_privacy_retention');
  if (cleanup.error) throw new PrivacyError('retention_cleanup_failed');
  const claimed = await admin.rpc('claim_account_privacy_operations', { p_limit: 2 });
  if (claimed.error || !Array.isArray(claimed.data)) throw new PrivacyError('claim_failed');
  const result = { processed: 0, deferred: 0 };
  // The claim RPC already grants independent, exclusive operation leases.
  // One slow export must not consume the other claimed operation's turn.
  const outcomes = await Promise.allSettled((claimed.data as Operation[]).map(async o => {
    try {
      if (o.kind === 'export') await processExport(admin, o, deadline); else await processDeletion(admin, o);
      result.processed++;
    } catch (error) {
      const reason = error instanceof PrivacyError ? error.code : 'processing_failed';
      // Bounded recovery, with a visible failed state requiring operator action.
      // No private error bodies, identifiers, tokens or payloads enter logs.
      await checkpoint(admin, o, { state: o.attempts >= 8 ? 'failed' : o.account_removed_at ? 'cleanup_pending' : 'queued',
        failure_code: reason, lease_token: null, lease_until: null,
        ...(o.kind === 'export' && o.attempts >= 8 ? { completed_at: new Date().toISOString() } : {}),
        next_attempt_at: new Date(Date.now() + Math.min(3600, 30 * 2 ** o.attempts) * 1000).toISOString() });
      result.deferred++;
    }
  }));
  // Wait for every operation, including when one lease checkpoint fails.
  const failed = outcomes.find(outcome => outcome.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return result;
}
