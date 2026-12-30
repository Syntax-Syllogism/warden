# summary

Backfill `wdn_Target_Api_Name__c` on existing provisioned grant ledger rows.

# description

Queries `wdn_Provisioned_Grant__c` rows where `wdn_Target_Api_Name__c` is blank (including revoked rows), resolves each target's `Name` or `DeveloperName` by `wdn_Target_Id__c`, and updates the rows in chunks of 200. Targets that no longer exist are left blank and reported. Requires the `wdn_Ledger_Maintenance` permission set because the ledger guard rejects other updates.

# examples

- Preview how many ledger rows would be backfilled:

  <%= config.bin %> <%= command.id %> --target-org myOrg --dry-run

- Backfill blank API names in the org:

  <%= config.bin %> <%= command.id %> --target-org myOrg

# flags.dry-run.summary

Report matched and unmatched ledger rows without updating the org.
