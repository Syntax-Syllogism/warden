/* eslint-disable camelcase */
import { ASSIGNMENT_STATUS, GRANT_TYPES, ITEM_CATEGORY, ITEM_STATUS, RUN_MODE } from './orgPicklists.js';
import {
  COMPONENT_PERSONA_FIELD,
  COMPONENT_REFERENCE_FIELD,
  COMPONENT_TYPE_FIELD,
  PERSONA_ACTIVE_FIELD,
  PERSONA_API_NAME_FIELD,
  PERSONA_ASSIGNMENT_OBJECT,
  PERSONA_ASSIGNMENT_PERSONA_FIELD,
  PERSONA_ASSIGNMENT_STATUS_FIELD,
  PERSONA_ASSIGNMENT_USER_FIELD,
  PERSONA_COMPONENT_OBJECT,
  PERSONA_OBJECT,
  WARDEN_ITEM_OBJECT,
  WARDEN_LEDGER_OBJECT,
  WARDEN_RUN_OBJECT,
} from './orgObjects.js';

/** Package fields and SOQL relationships the CLI uses, grouped by their owning object. */
export const CLI_CONTRACT_USAGE: Record<string, string[]> = {
  [PERSONA_OBJECT]: [PERSONA_API_NAME_FIELD, PERSONA_ACTIVE_FIELD],
  [PERSONA_COMPONENT_OBJECT]: [COMPONENT_PERSONA_FIELD, COMPONENT_TYPE_FIELD, COMPONENT_REFERENCE_FIELD],
  [PERSONA_ASSIGNMENT_OBJECT]: [
    PERSONA_ASSIGNMENT_USER_FIELD,
    PERSONA_ASSIGNMENT_PERSONA_FIELD,
    'wdn_Persona__r',
    PERSONA_ASSIGNMENT_STATUS_FIELD,
    'wdn_Revoked_On__c',
    'wdn_Revoked_By__c',
  ],
  [WARDEN_LEDGER_OBJECT]: [
    'wdn_User__c',
    PERSONA_ASSIGNMENT_PERSONA_FIELD,
    'wdn_Persona__r',
    'wdn_Type__c',
    'wdn_Target_Id__c',
    'wdn_Target_Label__c',
    'wdn_Target_Api_Name__c',
    'wdn_Granted_On__c',
    'wdn_Granted_By_Run__c',
    'wdn_Revoked_On__c',
    'wdn_Revoked_By_Run__c',
  ],
  [WARDEN_RUN_OBJECT]: [
    'wdn_Mode__c',
    'wdn_Scope__c',
    'wdn_Planned_Count__c',
    'wdn_Applied_Count__c',
    'wdn_Error_Count__c',
    'wdn_Source_System__c',
    'wdn_Cli_Version__c',
    'wdn_Invoking_User__c',
    'wdn_Ci_Job__c',
    'wdn_Definition_Path__c',
    'wdn_Definition_Sha__c',
  ],
  [WARDEN_ITEM_OBJECT]: [
    WARDEN_RUN_OBJECT,
    'wdn_User_Key__c',
    'wdn_User_Id__c',
    'wdn_Category__c',
    'wdn_Action__c',
    'wdn_Status__c',
    'wdn_Detail__c',
    'wdn_Error__c',
  ],
};

/** Package picklist values written or used in filters by the CLI. */
export const CLI_PICKLIST_USAGE: Record<string, Record<string, readonly string[]>> = {
  [WARDEN_RUN_OBJECT]: { wdn_Mode__c: Object.values(RUN_MODE) },
  [PERSONA_ASSIGNMENT_OBJECT]: { [PERSONA_ASSIGNMENT_STATUS_FIELD]: Object.values(ASSIGNMENT_STATUS) },
  [WARDEN_LEDGER_OBJECT]: { wdn_Type__c: GRANT_TYPES },
  [PERSONA_COMPONENT_OBJECT]: { [COMPONENT_TYPE_FIELD]: GRANT_TYPES },
  [WARDEN_ITEM_OBJECT]: {
    wdn_Category__c: Object.values(ITEM_CATEGORY),
    wdn_Status__c: Object.values(ITEM_STATUS),
  },
};
