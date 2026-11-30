# Production audit protection repair

## Scope and limits

Run `db/production-objects.sql` manually in the **production SQL console**.
It is not a startup hook or a publishing migration. It changes only audit
functions, triggers, and chain metadata; it does not modify client records,
passwords, ownership, or the migration journal.

Read-only inspection before preparation found 139 audit records, all without
hashes, and no duplicate or null sequence values. The script checks the current
state again under a table lock rather than relying on those counts.

**Historical limitation:** hashing existing records establishes a baseline of
their current contents. It does not prove they were unaltered before this repair.
Database owners can still disable triggers; these controls are not a substitute
for an independently retained audit trail.

## Before publishing

1. Review the SQL file. Confirm you have selected **Production**, not Development,
   in the database SQL console.
2. Use a quiet period: the script briefly locks the audit table, so actions that
   write audit events can wait. It fails after 10 seconds waiting for that lock,
   rather than waiting indefinitely.
3. Enable editing and execute the **entire file together**. Do not run individual
   fragments. On any error, issue `ROLLBACK` in the same console session and stop;
   do not bypass the safeguards.
4. Save the returned baseline timestamp, record count, final sequence, and final
   hash in your controlled operational records. Do not put audit contents into
   chat or source control.
5. Confirm verification returns `ok = true` and these triggers are enabled
   (`tgenabled = O`):
   - `trg_audit_log_chain`
   - `trg_audit_log_no_rewrite`
   - `trg_audit_log_no_truncate`
6. Publish the prepared schema changes. Leave the overwrite-production-data
   option off. Run the two read-only verification queries at the bottom of the
   SQL file again after publishing.

The existing audit table is already present in production, so this repair can
run before publishing. Publishing does not install these functions or triggers.

## Safe reruns

All-unchained history receives a baseline. Fully chained history is verified
without rewriting hashes. Mixed, partial, or corrupt history causes the
transaction to fail. A rerun after a successful repair preserves the chain.
The sequence is kept above the current chain tip; harmless sequence gaps can
occur, including after failed transactions.

## Verification performed

Tested in an isolated PostgreSQL-compatible PGlite database using the project's
original migrations:

- Unchained records were baselined successfully.
- Running the repair twice preserved a valid chain.
- A subsequent insert extended the chain successfully.
- UPDATE, DELETE, and TRUNCATE were rejected.
- Deliberately corrupted history caused the repair to abort rather than rehash it.

The script has **not** been executed against production. Local tests do not
replace checking the production results above.

## Separate readiness warning

This repair deliberately does not mark SQL migrations as applied.
Production's empty Drizzle migration journal remains a separate issue:
Publish synchronizes supported schema objects, not migration-history rows.
Do not blindly insert journal entries or report full production readiness
based only on a successful audit verification.
