# Shared calendar retirement rollback

Status: Pending local verification.
Production execution requires explicit approval.

## Restore only the retirement changes

- Remove the six calendar_retired policies introduced by
  20261220120000_retire_shared_calendar.sql.
- Restore notify_co_parent_event_on_insert to its original enabled state.
- Restore the original notification_inbox_retry_sources definition
  from 20261117090000_notification_inbox.sql.

## Preserve

- Existing ownership and privacy policies.
- Function ownership and execution permissions.
- Calendar actor tracking and privacy write triggers.
- Foreign-key constraints.
- Historical calendar records.
- Scoring, account export and account deletion functions.

## Verification

- Compare current definitions against the approved migration.
- Test rollback in the isolated database.
- Confirm community notification processing remains unchanged.
- Confirm historical records remain unchanged.
- Require explicit approval before production execution.

Database rollback alone does not restore retired application features.
