# Rollback procedure: SLIOps 2.3 isolated staging

Rollback only ever affects the **staging** service. The live SLIOps deployment is not part of this release and is never touched, so "rolling back" staging can't affect production users.

## 1. Before every deployment or upgrade (mandatory)

| Step | Command / action | Evidence to keep |
|---|---|---|
| Database backup | `pg_dump -Fc -d sliops_v2_staging -f sliops_v2_staging_<date>_pre-2.3.dump` (schema owner) | Dump file + checksum |
| Restore test | Restore that dump into a scratch database, then run `python -m app.manage verify` against it | "0 integrity problem(s)" output |
| Object storage | Versioning on the staging bucket/prefix; note the current timestamp | Bucket versioning status |
| Environment | `cp /etc/sliops-v2-staging.env /etc/sliops-v2-staging.env.<date>` (mode 0600) | File path |
| Previous release | Keep `/opt/sliops-v2-staging/releases/<previous>` and its `.venv` intact | `readlink current` output |

## 2. When to roll back

Roll back if any of these happens:
- `manage verify` or `preflight` reports a blocking failure after deployment
- an acceptance-checklist item marked **Stop** fails
- the security reviewer requests it
- data integrity is in doubt

Record the reason in the change request before acting.

## 3. Application-only rollback (no database change since the switch)

Use this when 2.3 was deployed onto a database already at migration 3 (2.2 or Unified Operational) **and** nobody has created records with 2.3-only meaning. That means no mandatory notices published with an audience and no workflow steps using `designated` or `all_approvers`.

```bash
sudo systemctl stop sliops-v2-staging sliops-v2-notify
sudo -u sliops ln -sfn /opt/sliops-v2-staging/releases/<previous> /opt/sliops-v2-staging/current
sudo cp /etc/sliops-v2-staging.env.<date> /etc/sliops-v2-staging.env
sudo systemctl start sliops-v2-staging sliops-v2-notify
curl --fail http://127.0.0.1:3012/health
```

If 2.3-only records exist, use §4 instead. Older code would treat explicit-audience notices and the new workflow policies differently from how they were published.

## 4. Full rollback (database restore)

Use this when migrations ran during the deployment, when 2.3-only records exist, or when integrity is in doubt.

1. Stop both staging services.
2. Preserve the current state for reconciliation: `pg_dump -Fc -d sliops_v2_staging -f sliops_v2_staging_<date>_failed-2.3.dump`. **Never drop either database** as part of a rollback.
3. Restore the pre-deployment dump into a **new** database, for example `sliops_v2_staging_restored`, with `pg_restore`. Repoint `DATABASE_URL` in the restored env file.
4. Switch the `current` symlink to the previous release (as in §3) and restore the previous env file.
5. Start the services. Run `health`, `manage verify` and `manage preflight` from the previous release.
6. S3 objects written after the backup timestamp stay in the bucket, because objects are content-addressed and nothing is overwritten. List them for reconciliation; do not delete them.

## 5. After a rollback

- Reconcile any records created between the switch and the rollback. Compare the failed-state dump with the restored database by record id and revision. Re-enter confirmed business actions manually and log each one in the audit trail.
- Keep both dumps under the organization's retention rules.
- Write a short incident note covering the cause, the data affected and the corrective action, and attach it to the change request.

## 6. What rollback never does

- It never touches the live SLIOps EC2 deployment, its database, PM2 processes or Nginx virtual host.
- It never drops a database or deletes S3 objects.
- It never re-runs migrations "down". Migrations are forward-only; rollback means restoring a backup.

## First installation (no previous clean release)

If first-install acceptance fails, stop and disable the two **staging** systemd units. Have IT remove only the staging Nginx route/DNS exposure through the approved change process (validate configuration before reload). Preserve the staging database, object versions, release directory and logs; do not delete records, secrets or the existing production service. There is no previous application symlink to switch to. After any full restore, restore the saved environment file **before** changing `DATABASE_URL` to the new restored database, then verify the final DSN before restarting. This correction supersedes the ordering in §4.
