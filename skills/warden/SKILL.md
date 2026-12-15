---
name: warden
description: Audit Salesforce user access, preview provisioning or lifecycle changes, snapshot and restore assignments, and promote personas with the sf warden CLI.
---

# Warden

Use the installed command's `--help` for current flags and examples. Pass the
intended authorized Salesforce org explicitly with `--target-org <alias>`.
The examples use the alias `support-sandbox`. Confirm the alias and the users
or personas in scope before applying a change.

## Inspect access and drift

- Check who can access a field or inspect a specific user's access with
  `--user 'Username:alex@example.com'`.
- Compare live access with the intended user and persona definitions using
  `diff`. Use `--fail-on-drift` when differences should fail a CI step.
- Take a snapshot before changing access. `--out` accepts a JSON or CSV
  filename. Keep the snapshot for a possible restore.

```bash
sf warden access --target-org support-sandbox --type field --target Account.Support_Tier__c
sf warden diff --target-org support-sandbox --users-def ./users.csv --personas-def ./personas.json
sf warden snapshot --target-org support-sandbox --user 'Username:alex@example.com' --out ./pre-change.json
```

## Preview and apply lifecycle changes

Use `provision` with a JSON or CSV user definition and JSON persona definitions.
Use Salesforce User API field names in CSV headers. Separate multiple personas
with semicolons unless your command specifies a different delimiter. Use a
stable match field such as `FederationIdentifier` when the user definitions
and org share its values. For individual lifecycle commands, use an explicit
selector such as `Username:alex@example.com`.

```bash
sf warden provision --target-org support-sandbox --users-def ./users.csv --personas-def ./personas.json --external-id FederationIdentifier --dry-run
sf warden strip --target-org support-sandbox --user 'Username:alex@example.com' --snapshot ./pre-strip.json --dry-run
sf warden restore --target-org support-sandbox --snapshot ./pre-strip.json --dry-run
```

Review the plan, warnings, and license requirements before applying. Run the
approved command without `--dry-run` and use the confirmation prompt.
`--no-prompt` bypasses confirmation for approved automation. The default
`strip` plan freezes the user, removes access assignments, and deactivates the
user. Its `--snapshot` option writes the local file even on a dry run.

## Promote org personas

Org-backed persona commands need warden-base and the relevant permissions.
Use a reader permission set to inspect org personas and
`wdn_Persona_Publisher` to import. Export or compare first, then preview the
import. `--prune` removes components omitted from the listed personas. Review
its proposed removals before applying the import.

```bash
sf warden persona export --target-org support-sandbox --output ./exported-personas.json
sf warden persona diff --target-org support-sandbox --input ./personas.json
sf warden persona import --target-org support-sandbox --input ./personas.json --dry-run
```

## Read failures and retry

Use `--json` for the Salesforce CLI result envelope. Check both the process
exit code and per-user results. A batch can apply changes for some users and
still exit nonzero. Inspect successful actions and failures before retrying.
Check the org alias and authorization on connection failures, inspect matching
fields on lookup failures, and correct definition errors before rerunning a
dry run.

When using the warm `sfd` daemon, consult `sfd warden --help` for available
operations and review the `--plan` output before applying a write. The `sfd`
policy can allow or deny the operation or ask for approval. If the policy
returns `ask`, present the plan and confirmation hash to a human for review.
If they approve, the human must rerun the command with `--confirm <hash>`.
