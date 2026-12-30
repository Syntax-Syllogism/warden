---
title: Connected org writes
description: Provisioning ledger, reconciliation logging, persona revocation records, and Private sharing write access for orgs with warden-base.
---

# Connected org writes

This page is for admins who want Warden to leave an audit trail in the org. `sf warden provision` can record its successful work in the [warden-base](https://github.com/Syntax-Syllogism/warden-base) package installed in the target org. This is optional. If the package isn't there, provisioning works as usual. Persona-mode `sf warden strip` records its revocations there too; see [Persona revocation writes](#persona-revocation-writes). If you run Warden through the `sfd` daemon, it writes ledger rows but not Run and Item records; only `sf warden provision` writes those. See [sfd operations](sfd.md).

## What gets written

On a live run, Warden checks for the ledger and Run objects with separate `describe` calls. The package has no namespace and uses the `wdn_` prefix.

- **`wdn_Provisioned_Grant__c`** (the ledger). If the object exists, Warden writes one row for each permission set, permission set group, public group, or queue assignment the run created. If several personas asked for the same grant, you get one row per persona. When the ledger exposes `wdn_Persona__c` and Warden can resolve the persona in the org, the row stores its Id. Warden uses the applied grants returned by warden-core. Each row uses the grant's display label in `wdn_Target_Label__c` (falling back to the target Id) and, when the org's `warden-base` exposes `wdn_Target_Api_Name__c`, writes the target's `Name` or `DeveloperName` there. To backfill existing rows whose `wdn_Target_Api_Name__c` is blank (including revoked rows), run `sf warden ledger backfill --target-org myOrg [--dry-run]` with the `wdn_Ledger_Maintenance` permission set; deleted targets are left blank and reported.
- **`wdn_Reconciliation_Run__c`**. With `--log-to-org`, Warden creates a Run record after planning and any required warning confirmation, before applying provisioning changes, and updates its counts afterward. Declining the warnings creates no Run, ledger, or Item records. The Run records the CLI version, the invoking OS user, the CI job, the definition path, and the definition repository SHA when known.
- **`wdn_Reconciliation_Item__c`**. With `--log-to-org --log-detail full`, Warden tries to write one Item for each provision action, related-record result, and error, plus one for each user with no reported item. Warden finds out whether the Item object exists by attempting the write, not by a separate `describe`. The default `summary` detail writes the Run header and counts, and no Items.

Item Category is one of six values: `Permission Set`, `Permission Set Group`, `Public Group`, `Queue`, `User`, or `Related`. Related-record Items use `Related`. Their Detail starts with the SObject API name, followed by the relationship, phase, and action, for example `Contact contact before created`, and is capped at 32,768 characters. Update reports that filtered Category by SObject to filter by `Related` and the SObject prefix in Detail. Released warden-base 0.1.4 stores Category as Text and accepts these values. Warden checks the picklist vocabulary against a pinned contract in its tests.

The ledger and the Run log are independent. `--log-to-org` needs the Run object; the ledger doesn't need that flag. If `describe` can't confirm an object, that part is skipped and provisioning carries on. If an Item can't be saved, Warden warns and continues.

If apply returns a partial result, Warden records its completed grants, including grants for users whose provisioning failed. If apply throws before returning a result, Warden warns and skips the ledger. If the CLI created a Run, it records the planned user count, an applied count of zero, and an error count of one before reporting the original error.

## Flags and safety rules

These flags apply only to `provision`:

```bash
sf warden provision --target-org myOrg \
  --users-def ./users.json --personas-def ./personas.json \
  --log-to-org --log-detail full --no-prompt
```

- `--log-to-org` is off by default. `--log-detail` is `summary` by default and also accepts `full`.
- `--dry-run` writes nothing. It doesn't check for the connected objects, create audit records, or write ledger rows.
- Audit records are best effort. A failed create, update, or partial batch produces a warning. It never changes provisioning's result or exit code. Ledger and Item creates go out in sequential batches of at most 200 records, so a large run keeps the batches that succeed if another fails.
- Apart from looking up persona Ids for ledger provenance (only when the ledger has a `wdn_Persona__c` field), Warden doesn't read personas or other configuration from the org for this feature, and it doesn't run remote Apex. User and assignment changes are still made by the normal provisioning path.

## Permissions

| warden-base permission set | Use                                                           |
| -------------------------- | ------------------------------------------------------------- |
| `wdn_Integration`          | Provisioning audit writes and persona-mode strip bookkeeping. |
| `wdn_Persona_Publisher`    | `persona import`, including `--prune`.                        |
| `wdn_Ledger_Maintenance`   | Reserved for maintainers. Never assign it to the CLI user.    |

Full-detail provisioning logs also require the Item object. If objects or permissions are missing, provisioning still runs. Check the warnings to see which audit records weren't saved.

## Persona revocation writes

A live `sf warden strip` with `--persona` or `--all-personas` writes revocation records when the package exposes the fields. This doesn't use `--log-to-org`, and `--dry-run` writes nothing. The writes happen after strip applies its access removal:

- **`wdn_Persona_Assignment__c`**: for each user the run didn't fail on, the removed personas' assignments get `wdn_Status__c` = `Revoked`, `wdn_Revoked_On__c` set to the run time, and `wdn_Revoked_By__c` set to the running user's Id when the connection reports one. Warden reads only `Active` assignments as held personas, so a revoked assignment doesn't count in later runs.
- **`wdn_Provisioned_Grant__c`** (the ledger): rows for the removed persona, user, and target get both `wdn_Revoked_On__c` and `wdn_Revoked_By_Run__c`. If the Revoke run can't be saved, or its Run object or fields are missing, Warden issues one warning and skips the ledger update. Persona-assignment revocation still proceeds. Targets kept by another persona, and targets whose removal failed, are left alone. Warden reads ledger rows only when the ledger object is available.
- **`wdn_Reconciliation_Run__c`**: one Run per live persona strip, with `wdn_Mode__c` = `Revoke` and `wdn_Source_System__c` = `warden-cli`. It's created after the access removal, carries no counts or Items, and is skipped unless both fields exist.

Warden checks each object with `describe` before writing. If a persona-assignment or ledger field is missing, as on an older package, Warden warns and skips only that write. If the Revoke run's fields are missing, no run is created and the ledger update is skipped with the single warning above. Failed or partial batches also warn. None of these writes changes strip's result or exit code.

## Private sharing and write access

When the Warden objects use Private sharing, a write to a record owned by someone else needs the connected user to be an effective member of the `wdn_ReadWrite` public group, or to have Modify All Data. Membership counts when it's direct, or reached through nested public groups, roles, or role-and-subordinates groups. Modify All Data is checked first, so a user with it passes whatever the group says.

Warden doesn't check this before it writes. The check runs only after a write on a Warden object fails with a sharing error (`INSUFFICIENT_ACCESS_OR_READONLY` or `INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY`, or a duplicate `wdn_Api_Name__c` on a persona upsert). If the check finds the membership or the group missing, it adds a hint to the warning, or to the error message for `persona import`. Otherwise the original error stands. The hint only adds text; it doesn't change the write's result or exit code.

To check a user before you run anything, use `sf warden doctor`. It runs the same read-only check and writes nothing:

```bash
sf warden doctor --target-org myOrg
```

It prints one line, `[OK]`, `[N/A]`, `[UNAVAILABLE]`, or `[ERROR]`, plus a hint when one applies. Global `--json` returns the result object instead. The statuses are:

- `ok`: the user is a direct or effective member of `wdn_ReadWrite`, or has Modify All Data.
- `not-applicable`: warden-base isn't installed (`wdn_Persona__c` isn't found), or the object doesn't use Private sharing. Membership isn't needed.
- `missing-membership`: the user isn't a member and doesn't have Modify All Data. The command exits 1.
- `missing-group`: the `wdn_ReadWrite` public group doesn't exist in the org. The command exits 1.
- `unavailable`: Warden couldn't finish the check, for example because a query failed, the user's identity couldn't be read, nesting exceeded 10 group levels or 25 role levels, or a group includes bosses through the role hierarchy. The result is unknown, not missing. The command exits 0.

## Installed warden-base version

Warden supports warden-base `0.3.x` and `0.4.x`. Before a live audit write, it reads the installed warden-base version from the org and prints a warning if that version is outside the supported range. It also warns when the version can't be read, the lookup fails, or the org has no installed warden-base version (for example, one deployed from source). In each case Warden continues. The warning doesn't change the result or exit code. The check doesn't run in `--dry-run`.

## Known limits

On older packages without `wdn_Provisioned_Grant__c.wdn_Persona__c`, Warden can read ledger rows but cannot attribute them to personas. Strip reports the count of unscoped rows in one warning and leaves those rows alone. This also protects rows with an empty persona lookup in newer orgs.
