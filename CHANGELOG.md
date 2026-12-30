# Changelog

## [Unreleased]

## [0.14.0] - 2026-12-30

### Added

- Write `wdn_Target_Api_Name__c` on provisioned grant ledger rows when the connected org's `warden-base` exposes the field, keeping `wdn_Target_Label__c` as the display label
- Add `sf warden ledger backfill` (`--dry-run` supported) to fill blank `wdn_Target_Api_Name__c` values on existing ledger rows (including revoked rows) when the connected user has `wdn_Ledger_Maintenance`; deleted targets are left blank and reported

### Changed

- Support `warden-base` 0.5 alongside 0.3 and 0.4, and update to `warden-core` 0.12 and the `warden-base` 0.5.0 contract

## [0.13.3] - 2026-12-30

### Changed

- Support warden-base 0.4 alongside 0.3, so an org on either version no longer gets the unsupported-version warning
- Update to `warden-core` 0.11 and the warden-base 0.4.0 contract
- The provisioning audit ledger records each target's display label in Target Label. Permission sets previously recorded the API name and permission set groups the record Id; rows written by earlier versions are unchanged
- The provisioning audit ledger is now built from the grants that were actually applied

### Fixed

- Moved the warden-base-contract dependency to devDependencies so it is no longer a runtime dependency

## [0.13.2] - 2026-12-24

### Changed

- Internal maintenance and tooling updates

## [0.13.1] - 2026-12-24

### Changed

- Provisioning reads user assignment state in batches instead of one lookup at a time
- Interrupted apply operations keep the partial results they had already produced

### Fixed

- Persona and ledger reads follow every SOQL result page, so `strip` and prune no longer stop at the first page
- With org persona sources, `sfd` persona strip writes ledger revocations from the same refreshed state it revokes from
- The `sfd` plugin matches the current `sfd` contract

### Security

- Updated vulnerable dependencies in the plugin's shipped lockfile, including `websocket-driver` (critical) and `ws`. If you have 0.13.0 installed, upgrade
- Access queries escape values embedded in SOQL, which prevents query injection (from `warden-core` 0.9.0)

## [0.13.0] - 2026-12-22

### Added

- Private sharing preflight check and a `warden doctor` command

### Changed

- Contributing guidance now asks contributors to open issues rather than pull requests

### Fixed

- Component key handling is now consistent across persona diff, persona import, and `sfd prune`

## [0.12.0] - 2026-12-15

### Added

- New `sf warden agents install` command sets up AGENTS.md guidance and the warden skill

### Changed

- Related-record reconciliation items now use Category `Related` and start Detail with the SObject API name. Update reports that filter Category by SObject, such as `Contact`, to filter Category by `Related` and Detail by the SObject prefix
- The warden-base contract fixture now includes the Item picklists from warden-base PR #46 and checks the Category values Warden writes

## [0.11.7] - 2026-12-10

### Changed

- `strip` apply now re-checks which persona assignments are still Active before revoking them, and falls back to the assignments from the confirmed plan if that read fails
- Warden now requires Node.js 22 or later

### Fixed

- `provision` now writes its org audit records (ledger, run, and item entries) when applying changes fails partway through

## [0.11.6] - 2026-12-09

### Changed

- Internal maintenance and tooling updates

## [0.11.5] - 2026-11-30

### Fixed

- Persona strip now shows readable warnings when a user is kept by another persona or is already absent, instead of missing or unclear text
- Persona strip warnings pick up the improved messages from warden-core 0.7.3

## [0.11.4] - 2026-11-29

### Added

- The docs site now publishes `llms.txt`, an index of every page for coding agents, through docs theme 0.5.0

## [0.11.3] - 2026-11-23

### Changed

- Internal maintenance and tooling updates

## [0.11.2] - 2026-11-23

### Changed

- Clarified in the documentation how the three Warden products relate and what the warden-base org package provides

### Security

- Resolved open Dependabot security alerts in project dependencies

## [0.11.1] - 2026-11-17

### Changed

- Internal maintenance and tooling updates

## [0.11.0] - 2026-11-09

### Added

- Plan/apply workflow for `strip`, so planned changes can be reviewed before they are applied
- `diff --fail-on-drift` flag to exit with a non-zero status when drift is detected

### Changed

- `provision` now writes connected-package entries to the ledger
- Requires sfd 0.7.0 or later

### Fixed

- `diff` and `snapshot` failures now report the correct failure exit status

## [0.10.0] - 2026-11-09

### Added

- Added `sfd` operations for the Warden read commands
- Added `sfd` operations for the Warden write commands
- Added failed-user reporting to `sfd` operations for the Warden write commands
- Added `--persona` and `--all-personas` flags to `strip` for persona-scoped removal

### Changed

- Upgraded the underlying Warden core library to 0.7.0 and the Salesforce core libraries to the v9 stack

## [0.9.0] - 2026-10-02

### Added

- Related-record v2 provisioning
- Optional cleanup of related records during provisioning

### Security

- Resolved critical and high security vulnerabilities in dependencies

## [0.8.0] - 2026-10-01

### Changed

- Updated to warden-core 0.4.1. Freeze, unfreeze, strip, provision, and restore
  now use its plan/apply APIs, and snapshot, access, and diff use its run APIs.
  JSON and CSV output is unchanged.
- Commands that write to the org still ask for confirmation before writing.
  Connected-org provisioning now waits for warnings to be confirmed before it
  writes its logs.
- Provision and access human-readable output now comes from warden-core's
  renderers. The wording is unchanged.

## [0.7.1] - 2026-09-30

### Changed

- Internal maintenance and tooling updates

## [0.7.0] - 2026-09-30

### Added

- Org persona promotion for managing personas across organizations
- Connected org audit writes for tracking changes to connected organizations

### Fixed

- Persona diff now treats omitted lists as empty
- Persona promotion batches operations and sets parent names correctly
- Persona source validation improvements
- Connected org writes now preserve data fidelity
- Connected org write validation enhancements
- Empty metadata placeholders now treated as partial rather than malformed

## [0.6.2] - 2026-09-03

### Added

- Record-type audits now return partial results with warnings when metadata cannot be read

## [0.6.1] - 2026-09-01

### Fixed

- Improve error messages for record-type metadata failures by naming required permissions and surfacing the cause

## [0.6.0] - 2026-09-01

### Added

- Record-type visibility audit support

### Fixed

- Record-type audits now work correctly against production organizations
- Record-type audits now properly respect permission set group muting

## [0.5.2] - 2026-08-31

### Fixed

- Removed stray text accidentally inserted into the changelog by the release tool

## [0.5.1] - 2026-08-31

### Changed

- Internal maintenance and tooling updates

## [0.5.0] - 2026-08-31

### Added

- New interactive command mode for streamlined user provisioning and lifecycle management
- Automatic inference of user definition format in interactive provisioning
- Support for provisioning related records through interactive mode

### Fixed

- Validation of API configuration and flag conflicts in interactive mode
- Validation of branch names and prompted file paths when using interactive provisioning
- Early rejection of unusable access types with the --sobject flag
- Removal of duplicate rows in diff assignment output

## [0.4.0] - 2026-08-20

### Added

- Add related record provisioning

### Fixed

- Report matched values in provisioning output
- Fix person-account eligibility reading
- Address related-record provisioning review findings
- Harden related record planning
- Enforce diff message lookup requirements

## [0.3.0] - 2026-08-16

### Added

- Support for running commands in the current working directory when no project directory is specified
- Snapshot identity tracking and CSV round-trip validation

### Fixed

- Shared warden command base is no longer exposed in the CLI
- Empty snapshot CSV metadata is now properly preserved
- Improved snapshot CSV output handling

## [0.2.4] - 2026-08-04

### Changed

- Internal maintenance and tooling updates

## [0.2.2] - 2026-08-03

### Changed

- Internal maintenance and tooling updates

## [0.2.1] - 2026-07-28

### Changed

- Internal maintenance and tooling updates

## [0.2.0] - 2026-07-26

### Added

- Support for CSV user definition input
- CSV output across all warden commands
- Profile-only provisioning mode
- Reverse user access audits
- Persona conformance verification
- License-aware provisioning preflight checks
- Exit signal support
- Lifecycle identity resolution and assignment labels
- Filterable user matching with fuzzy username support
- Standardized command output format

## [0.1.1] - 2026-07-13

### Changed

- Internal maintenance and tooling updates

## [0.1.0]

- Initial release. Extracted from `jawn`'s `user` (user lifecycle administration) commands into a standalone plugin.
