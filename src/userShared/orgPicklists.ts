export const RUN_MODE = { Apply: 'Apply', Revoke: 'Revoke' } as const;
export const ASSIGNMENT_STATUS = { Active: 'Active', Revoked: 'Revoked' } as const;
export const GRANT_TYPE = {
  PermissionSet: 'Permission Set',
  PermissionSetGroup: 'Permission Set Group',
  PublicGroup: 'Public Group',
  Queue: 'Queue',
} as const;
export const GRANT_TYPES = Object.values(GRANT_TYPE);
export const ITEM_CATEGORY = { ...GRANT_TYPE, User: 'User', Related: 'Related' } as const;
export const ITEM_STATUS = { Planned: 'Planned', Applied: 'Applied', Failed: 'Failed' } as const;
