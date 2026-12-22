# summary

Check whether the connected user can perform Warden org writes.

# description

Checks the internal sharing model on `wdn_Persona__c` and, when Private sharing is enabled, verifies that the connected user has effective membership in the `wdn_ReadWrite` public group or organization-wide Modify All Data access.
