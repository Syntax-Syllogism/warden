---
title: CLI/core architecture
description: Understand Warden's command layer, core use cases, and compatibility boundaries.
---

# CLI/core architecture

This page is for contributors and integrators, not for people who only run Warden. It describes how the plugin is split from the shared [`@syntax-syllogism/warden-core`](https://github.com/Syntax-Syllogism/warden-core) library, which source modules own what, and how the CLI keeps its output stable. To contribute, start with [CONTRIBUTING](https://github.com/Syntax-Syllogism/warden/blob/release/CONTRIBUTING.md).

Warden declares `@syntax-syllogism/warden-core` in `package.json` as a caret
range and locks the resolved version in `yarn.lock`. Core owns access
resolution, provisioning rules, lifecycle operations, user matching,
related-record synchronization, and definition parsing.
The plugin owns oclif commands and flags, Salesforce CLI messages, prompts,
file destinations, connected-org audit writes, and Salesforce CLI JSON envelopes.

## Current command paths

| Commands                                           | Execution path                                                                                                                                                                                                                                           |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `freeze`, `unfreeze`                               | Validate the CLI target, parse core options, call core `plan()`, confirm pending writes, then call `apply()`. Dry runs summarize the planned users without applying.                                                                                     |
| `strip`                                            | Call core `strip.plan()`, confirm pending writes, optionally save the pre-strip snapshot, then call `strip.apply()`. Persona mode adds CLI-side reads and revocation writes (below). Dry runs return `plan.preview` and still save a requested snapshot. |
| `provision`                                        | Read definitions and the selected persona source, call core `provision.plan()`, acknowledge reference warnings, then apply through the CLI compatibility adapter. Dry runs return `plan.preview`.                                                        |
| `restore`                                          | Read the snapshot, call core `restore.plan()`, confirm pending writes, then call `restore.apply()`. Dry runs return `plan.preview`.                                                                                                                      |
| `access`                                           | Keep CLI scope/target/user validation and stable output ordering; call core `access.run()` for forward and reverse audits.                                                                                                                               |
| `diff`                                             | Read persona definitions with CLI error mapping; call core `diff.run()` for user/persona comparisons and verification. Keep exit policies in the CLI.                                                                                                    |
| `snapshot`                                         | Resolve the selection and retain failed rows; call core `snapshot.run()` with successful targets and write the returned file.                                                                                                                            |
| `persona export`, `persona import`, `persona diff` | Retain the plugin's org-package integration.                                                                                                                                                                                                             |

The lifecycle and audit commands in the table use core's public use-case facade. Access and
provision human output uses core renderers; provision supplies the CLI message
lookup, while access uses core's English empty-state text.

`strip` persona mode (`--persona` or `--all-personas`) keeps core's planner and
adds CLI-owned I/O around it. With `--persona-source org`, the command reads the
org's active personas and their `Active` assignments, then passes core in-memory
user and persona documents, because core rejects the `org` source itself. After a
live apply, it writes the revocation records described in
[Connected org writes](../connected-org-writes.md#persona-revocation-writes).

## Shared request modules and sfd

`access`, `diff`, `snapshot`, `provision`, `restore`, `freeze`, `unfreeze`, and
`persona import` run their non-interactive work through
`src/userShared/accessRequest.ts`, `diffRequest.ts`, `snapshotRequest.ts`,
`provisionRequest.ts`, `lifecycleRequest.ts` (freeze, unfreeze, and restore), `stripRequest.ts`,
and `personaImportRequest.ts`. The oclif commands and the sfd operations in
`src/sfd/operations.ts` both call these modules. The modules own validation,
error codes, result ordering, the plan/apply split, and the file-writing
callback (snapshot). They do not prompt or print: the oclif commands keep flag
parsing, prompts, and rendering, and `src/sfd/errors.ts` maps request errors to
sfd's `code`/`actions` shape. `src/userShared/provisionLedger.ts` is the
exception: its `applyProvisionWithAudit` wraps apply for both the oclif
`provision` command and the sfd apply, and writes the grant ledger. Only the
oclif command passes a Run, so it alone writes Run and Item records. See
[sfd operations](../sfd.md).

## Connected org write helpers

The optional warden-base writes and the reads they share are split across these modules:

- `src/userShared/orgWrites.ts` runs the `describe` checks (`detectConnectedPackage`,
  `describeObjectFields`), builds ledger, Run, and Item rows, and holds the Run
  save and update helpers.
- `src/userShared/sobjectBatch.ts` holds the helpers every org write and read
  shares: `asArray`, `soqlLiteral`, `chunk` (200 records per batch), paginated
  `queryRecords` and `queryRecordsInBatches` (following `nextRecordsUrl` via
  `connection.queryMore` with cursor guards), and `saveBatches`.
  `saveBatches` sends sequential `allOrNone: false` batches and warns on
  failed records. The lower-level `saveCollectionBatches` also has a `'throw'`
  mode, which persona writes in `personas.ts` use. That mode throws
  `SaveBatchError`, which carries each failed record with its per-record
  errors, so `personas.ts` can name a duplicate component.
- `src/userShared/orgObjects.ts` is the leaf module holding the warden-base
  object and persona field API name constants imported by `orgContract.ts`,
  `orgWrites.ts`, `personas.ts`, and `sharingPreflight.ts` without cycles.
- `src/userShared/coreActions.ts` centralises mapping and removal detection
  for `@syntax-syllogism/warden-core` action labels (`reconciliationCategory`,
  `isAppliedRemovalAction`, `isRemovalAction`). `test/userShared/coreActions.test.ts`
  pins the mapping against every label core emits.
- `src/userShared/provisionLedger.ts`, described above, wraps provision apply.
- `src/userShared/sharingPreflight.ts` holds the Private sharing check and
  derives `WARDEN_OBJECTS` directly from `Object.keys(CLI_CONTRACT_USAGE)`.
  `checkWriteAccessPreflight` is the read-only check behind `warden doctor`.
  `createWriteAccessPreflight` wraps it in a lazy, memoized callback that the
  write paths (`orgWrites.ts`, `personas.ts`, `stripRequest.ts`, and
  `provisionLedger.ts`) pass in, so it runs only after a sharing-related write
  error. `isSharingRelatedError` and `sharingHintForErrors` decide when that
  happens and which hint to add. Group, role, and organization membership
  resolution lives in `src/userShared/sharingMembership.ts`. Its queries are
  read-only, and the Tooling API is used only for
  `EntityDefinition.InternalSharingModel`.

Grant types come from observation, not from core's API. `captureProvisioningWrites`
wraps the connection in a Proxy and records successful assignment inserts.
`rememberQueryRecords` in `orgWrites.ts` infers each group's type by matching
`FROM <Object>` and `Type = 'Queue'|'Regular'` in core's SOQL. A query change in
core can therefore mislabel grants. `test/userShared/provisionCaptureContract.test.ts`
runs core's real provision plan and apply against a stub connection. It asserts
only the captured grant types, including Queue, and includes a case where the
Group query omits `Type`. A `GroupMember` whose group type was not captured is
recorded as Public Group, and the ledger write warns once. Replacing this
inference with a core API that returns applied grants is a planned follow-up.

## CLI compatibility adapters

`src/userShared/useCaseOptions.ts` maps hyphenated target flags to core options.
It also validates single-user match fields before planning so an unknown field
keeps the existing Salesforce CLI error envelope.

Its `applyProvisionWithLegacyOutput` adapter preserves the CLI's live JSON/CSV
contract: related-record failures also
mark the user failed and populate user errors, cross-reference failures retain
candidate diagnostics, and live summary warning counts exclude license
shortfalls. Dry-run license reporting remains in the core preview; see
[Provisioning](../provisioning.md#license-headroom).
The provision command reparses user definitions to preserve the legacy CSV
error format without source-row prefixes, and retains the missing-persona-file
validation error.

Snapshot retains CLI selection/error assembly because core rejects partial
selections. It passes successful match expressions as an in-memory user
definition to `snapshot.run()`, which resolves them again and captures the file.
Its separate assignment-state read preserves omitted `isFrozen`
when no UserLogin exists; the core snapshot file defaults that state to false.
Access retains prevalidation to preserve error precedence and resolved user
labels even for empty grant sets. These adapters add org reads.
Restore translates core's missing-reference warnings back to the CLI message
lookup for machine-output parity. Core's failed-row ordering already matches
the legacy command, so no reorder is needed.

`src/userShared/prompting.ts` owns `confirmWithTimeout` (10 seconds by default)
and the shared lifecycle write confirmation. Core plans do not prompt.
Interactive summary confirmations replace the later write confirmation;
global `--json` and `--no-prompt` bypass it. See
[Interactive mode](../interactive-mode.md#confirmation).

`src/wardenCommand.ts` translates core errors into the existing Salesforce CLI
error names and keeps a successful JSON envelope's status independent of a
partial-failure process exit code. Output formats and destinations are described
in the [Output contract](../output-contract.md).

Before removing an adapter or changing execution paths, compare against
`test/commands/warden/fixtures/core-0.2-output.json` and
`test/commands/warden/fixtures/remaining-command-output.json` using the parity assertions
in `test/commands/warden/outputParity.ts`. The lifecycle, provision, access, and
diff tests compare serialized JSON (including key order) and CSV against those
fixtures; process tests check Salesforce CLI envelopes.
`test/commands/warden/planApply.test.ts` covers
confirmation ordering, bypasses, timeout cleanup, and partial strip snapshots.

## Package contract pin

The org-side objects come from the [warden-base](https://github.com/Syntax-Syllogism/warden-base)
Salesforce package. Each release publishes `@syntax-syllogism/warden-base-contract`
to npm at the corresponding version. Warden declares a caret dependency and
its lockfile selects the exact contract used in CI. Dependabot resolves updates
through public npm. `@syntax-syllogism/docs-theme` is also on public npm, so
installs need no registry token or scope mapping.

`test/userShared/orgContract.test.ts` checks the `wdn_` names against the
packaged contract without an org.

- The packaged contract version must satisfy `SUPPORTED_WARDEN_BASE_RANGE`
  in `src/userShared/basePackageVersion.ts`.
- Every `wdn_…__c` and `wdn_…__r` token in `src/` must exist in the contract.
- Each entry in `CLI_CONTRACT_USAGE` (`src/userShared/orgContract.ts`) must be a
  field or relationship of its named object in the contract.
- Every token in `src/` must appear in `CLI_CONTRACT_USAGE`. When you add a
  package name to the CLI, add it to that map under its object.
- Each value in `CLI_PICKLIST_USAGE` (same file) must appear in the contract's
  `values` for that field. The picklist constants live in
  `src/userShared/orgPicklists.ts` (`RUN_MODE`, `ASSIGNMENT_STATUS`,
  `GRANT_TYPE`, `ITEM_CATEGORY`, `ITEM_STATUS`). Use them instead of string
  literals for picklist values the CLI writes or filters on, and add any new
  picklist field to `CLI_PICKLIST_USAGE`.

Review the runtime range and CLI contract usage together when adopting a new
contract release. Tests surface removed tokens and picklist values.

Before the live warden-base audit writes (provision's ledger and Run writes,
and persona-mode strip's revocation writes), Warden checks the installed
version with a Tooling API query on `InstalledSubscriberPackage`. The check
compares major, minor, and patch, ignoring the Salesforce build number.
`provision` runs the check once per apply and shares the result with its
ledger write. Strip runs it once per apply when the revocation objects are
present. Neither command runs the check in `--dry-run`. If the version is
outside the range, cannot be determined, or the query fails, Warden warns and
continues. An org with no installed warden-base version, such as one with
source-deployed metadata, gets the "unknown" warning. Object and field
describes still determine which optional writes are available.

## Agent guidance install

The Warden plugin ships `sf warden agents install`
(`src/commands/warden/agents/install.ts`) for both `sf warden` and `sfd warden`
users. The companion CLI ships its own installer and skill. See
[sfd setup](../sfd.md#install-agent-guidance). Warden setup needs no org:

1. Resolves `--directory` (default: the current directory) with `realpath` and
   checks that it is a directory. It reads the project's `AGENTS.md` and
   prepares the new text in memory, so malformed input fails before any process
   starts. Implementation: `prepareInstructions` in `src/agents/instructions.ts`.
2. Runs the skills installer through `installSkill` in `src/agents/skills.ts`.
3. Writes the prepared `AGENTS.md`. If step 2 fails, the file is untouched. If
   step 3 fails after the skill is installed, the error says so, and a rerun
   finishes the job.

Managed block details (`src/agents/instructions.ts`):

- The block runs from `<!-- warden:agents:start -->` to
  `<!-- warden:agents:end -->`. It is appended when absent and only its
  contents are replaced when present. Surrounding text, line endings (LF or
  CRLF), a leading BOM, and file mode are preserved.
- Setup rejects an unpaired, duplicate, or misordered marker pair, and a file
  that is not valid UTF-8, with an error that says how to repair it. It also
  rejects a path that is not a regular file, so a symlinked `AGENTS.md` is
  rejected rather than followed. The read uses `O_NOFOLLOW` where the platform
  supports it.
- The write goes to a temporary file in the same directory and is renamed into
  place. Before the rename, setup re-reads the file. If an edit made during the
  skill install changed it, setup re-renders the block against the current text.
  If the file changes again during that step, setup fails and asks for a retry.
- The block's text is the `instructions` array in `src/agents/instructions.ts`.
  Keep it short. Detailed workflows belong in the skill.

Skill installer details (`src/agents/skills.ts`):

- The skill source is the package's `skills/` directory, resolved from
  `import.meta.url`. `package.json` lists `/skills` in `files`, so the
  installed plugin ships it.
- Setup runs `npx --yes skills@<skillsVersion> add <skill source> --skill warden --project --copy --no-lockfile --no-gitignore --no-config --no-telemetry`
  with the project directory as its working directory. It adds `--agent` and
  `--yes` when given. `--copy` keeps the skill working after the plugin moves
  or is uninstalled. `--no-lockfile` and `--no-gitignore` keep the install's
  machine-specific paths out of project lockfiles and `.gitignore`.
- `--agent` is checked for shape only (`[a-z0-9][a-z0-9-]*` or `*`). The pinned
  skills CLI decides which agent IDs exist.
- For non-interactive installs (`--yes`), setup also passes `--json` to the
  skills CLI. `skills@1.11.0` sends human progress banners to stderr and
  emits a JSON result array on stdout, parsed by `parseSkillsJsonResult` in
  `src/agents/skills.ts` (`status: "installed"`, `"cancelled"`, `"failed"`, or
  unconfirmed/malformed JSON). Because `skills@1.11.0` rejects `--json` unless
  `--yes` is passed, interactive installs omit `--json` and fall back to
  `parseInteractiveOutput` (which checks the `Installed 1 skill` and
  `Installation cancelled` summary lines). Interrupts and a missing `npx`
  produce their own errors.
- On Windows, setup starts npm's `npx-cli.js` directly, found next to `npx.cmd`
  on `PATH`, so arguments avoid `cmd.exe` parsing.

Pinning and updating the skills CLI:

- The version is `skillsVersion` in `src/agents/skills.ts`, and the last
  smoke-verified version is recorded in
  `test/commands/warden/fixtures/skills-cli-verified.json`. Unit tests fail if
  those two versions differ.
- To update it, bump `skillsVersion`, run the real-CLI smoke check in
  candidate mode (`yarn test:skills-cli-smoke --candidate` or
  `node scripts/skills-cli-smoke.mjs --candidate`), verify interactive
  cancellation in a terminal (since the smoke check runs non-interactively with
  `--yes --json`), and update `skills-cli-verified.json` only after it passes.
  Ordinary runs (`yarn test:skills-cli-smoke`, also scheduled in
  `.github/workflows/skills-cli-smoke.yml`) fail before invoking `npx` when
  `skillsVersion` differs from `verifiedVersion`.
- `skills/warden/SKILL.md` gives agents task examples. When a command's flags
  change, update its examples in the same change. No automated test compares
  the skill with the CLI reference, so its examples are checked by hand only.

Tests: `test/commands/warden/agents-install.test.ts` stubs `npx` and covers help
without org access, the verified-version guard, JSON and interactive result
parsing, fresh and repeat installs with spaces in the path, CRLF and edits made
during install, invalid input and malformed markers, cancellation, malformed or
incomplete JSON, failure, and a write failure after the skill install.
