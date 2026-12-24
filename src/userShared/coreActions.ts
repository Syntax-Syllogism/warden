import { ITEM_CATEGORY } from './orgPicklists.js';

type ItemCategory = (typeof ITEM_CATEGORY)[keyof typeof ITEM_CATEGORY];

/**
 * Explicit mapping from every action label emitted by @syntax-syllogism/warden-core
 * (provisioning userPlan/userSave and lifecycle freeze/unfreeze/strip/restore/snapshot)
 * to its Reconciliation Item category. Replace this adapter once core emits structured
 * action metadata.
 */
export const CORE_ACTION_CATEGORIES: Readonly<Record<string, ItemCategory>> = {
  // User lifecycle and provisioning actions
  created: ITEM_CATEGORY.User,
  wouldCreate: ITEM_CATEGORY.User,
  updated: ITEM_CATEGORY.User,
  wouldUpdate: ITEM_CATEGORY.User,
  activated: ITEM_CATEGORY.User,
  wouldActivate: ITEM_CATEGORY.User,
  deactivated: ITEM_CATEGORY.User,
  wouldDeactivate: ITEM_CATEGORY.User,
  frozen: ITEM_CATEGORY.User,
  wouldFreeze: ITEM_CATEGORY.User,
  alreadyFrozen: ITEM_CATEGORY.User,
  unfrozen: ITEM_CATEGORY.User,
  wouldUnfreeze: ITEM_CATEGORY.User,
  alreadyUnfrozen: ITEM_CATEGORY.User,
  alreadyInactive: ITEM_CATEGORY.User,
  snapshotWritten: ITEM_CATEGORY.User,
  wouldRemove: ITEM_CATEGORY.User,
  // Persona revocation plan row statuses (personaRevokePlan)
  unresolved: ITEM_CATEGORY.User,
  keptByOtherPersona: ITEM_CATEGORY.User,
  alreadyAbsent: ITEM_CATEGORY.User,
  // Permission set assignments and licenses (licenses map to Permission Set in the base vocabulary)
  assignedPermissionSet: ITEM_CATEGORY.PermissionSet,
  wouldAssignPermissionSet: ITEM_CATEGORY.PermissionSet,
  removedPermissionSet: ITEM_CATEGORY.PermissionSet,
  wouldRemovePermissionSet: ITEM_CATEGORY.PermissionSet,
  assignedPermissionSetLicense: ITEM_CATEGORY.PermissionSet,
  wouldAssignPermissionSetLicense: ITEM_CATEGORY.PermissionSet,
  removedPermissionSetLicense: ITEM_CATEGORY.PermissionSet,
  wouldRemovePermissionSetLicense: ITEM_CATEGORY.PermissionSet,
  // Permission set groups
  assignedPermissionSetGroup: ITEM_CATEGORY.PermissionSetGroup,
  wouldAssignPermissionSetGroup: ITEM_CATEGORY.PermissionSetGroup,
  removedPermissionSetGroup: ITEM_CATEGORY.PermissionSetGroup,
  wouldRemovePermissionSetGroup: ITEM_CATEGORY.PermissionSetGroup,
  // Public groups
  addedPublicGroupMember: ITEM_CATEGORY.PublicGroup,
  wouldAddPublicGroupMember: ITEM_CATEGORY.PublicGroup,
  removedPublicGroupMember: ITEM_CATEGORY.PublicGroup,
  wouldRemovePublicGroupMember: ITEM_CATEGORY.PublicGroup,
  // Queues
  addedQueueMember: ITEM_CATEGORY.Queue,
  wouldAddQueueMember: ITEM_CATEGORY.Queue,
  removedQueueMember: ITEM_CATEGORY.Queue,
  wouldRemoveQueueMember: ITEM_CATEGORY.Queue,
};

export const APPLIED_REMOVAL_ACTIONS: ReadonlySet<string> = new Set([
  'removedPermissionSet',
  'removedPermissionSetGroup',
  'removedPermissionSetLicense',
  'removedPublicGroupMember',
  'removedQueueMember',
]);

export const PLANNED_REMOVAL_ACTIONS: ReadonlySet<string> = new Set([
  'wouldRemove',
  'wouldRemovePermissionSet',
  'wouldRemovePermissionSetGroup',
  'wouldRemovePermissionSetLicense',
  'wouldRemovePublicGroupMember',
  'wouldRemoveQueueMember',
]);

export const reconciliationCategory = (action: string): ItemCategory =>
  Object.hasOwn(CORE_ACTION_CATEGORIES, action) ? CORE_ACTION_CATEGORIES[action] : ITEM_CATEGORY.User;

export const isAppliedRemovalAction = (actionKey: string): boolean => APPLIED_REMOVAL_ACTIONS.has(actionKey);

export const isRemovalAction = (action: string): boolean =>
  APPLIED_REMOVAL_ACTIONS.has(action) || PLANNED_REMOVAL_ACTIONS.has(action);
