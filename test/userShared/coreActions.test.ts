import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'chai';
import ts from 'typescript';
import { planPersonaRevocation, snapshotToLifecycleResult } from '@syntax-syllogism/warden-core';
import {
  APPLIED_REMOVAL_ACTIONS,
  CORE_ACTION_CATEGORIES,
  isAppliedRemovalAction,
  isRemovalAction,
  PLANNED_REMOVAL_ACTIONS,
  reconciliationCategory,
} from '../../src/userShared/coreActions.js';
import { ITEM_CATEGORY } from '../../src/userShared/orgPicklists.js';

const coreLibDir = join(process.cwd(), 'node_modules', '@syntax-syllogism', 'warden-core', 'lib');

const legacyCategory = (action: string): string => {
  if (action.includes('PermissionSetGroup')) return ITEM_CATEGORY.PermissionSetGroup;
  if (action.includes('PermissionSet')) return ITEM_CATEGORY.PermissionSet;
  if (action.includes('PublicGroup')) return ITEM_CATEGORY.PublicGroup;
  if (action.includes('Queue')) return ITEM_CATEGORY.Queue;
  return ITEM_CATEGORY.User;
};

const parseCoreModule = (relativePath: string): ts.SourceFile => {
  const fullPath = join(coreLibDir, relativePath);
  const source = readFileSync(fullPath, 'utf8');
  return ts.createSourceFile(fullPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
};

const collectStringLiterals = (node: ts.Node, into: Set<string>): void => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    into.add(node.text);
    return;
  }
  if (ts.isConditionalExpression(node)) {
    collectStringLiterals(node.whenTrue, into);
    collectStringLiterals(node.whenFalse, into);
    return;
  }
  ts.forEachChild(node, (child) => collectStringLiterals(child, into));
};

const isActionsPushCall = (call: ts.CallExpression): boolean => {
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'push') return false;
  const target = call.expression.expression;
  if (ts.isIdentifier(target)) return target.text === 'actions';
  return ts.isPropertyAccessExpression(target) && target.name.text === 'actions';
};

const isIdentifierCall = (call: ts.CallExpression, name: string): boolean =>
  ts.isIdentifier(call.expression) && call.expression.text === name;

const collectMakeNoticeKeys = (node: ts.Node, into: Set<string>): void => {
  if (ts.isCallExpression(node) && isIdentifierCall(node, 'makeNotice') && node.arguments[0]) {
    collectStringLiterals(node.arguments[0], into);
    return;
  }
  ts.forEachChild(node, (child) => collectMakeNoticeKeys(child, into));
};

const collectReturnedStringLiterals = (node: ts.Node, into: Set<string>): void => {
  if (ts.isReturnStatement(node) && node.expression) {
    collectStringLiterals(node.expression, into);
    return;
  }
  ts.forEachChild(node, (child) => collectReturnedStringLiterals(child, into));
};

const visitAst = (node: ts.Node, fn: (current: ts.Node) => void): void => {
  fn(node);
  ts.forEachChild(node, (child) => visitAst(child, fn));
};

const discoverCoreActionsByModule = (): Record<string, Set<string>> => {
  const byModule: Record<string, Set<string>> = {
    'provisioning/userPlan.js': new Set<string>(),
    'provisioning/userSave.js': new Set<string>(),
    'lifecycle/stripPlan.js': new Set<string>(),
    'lifecycle/personaRevokePlan.js': new Set<string>(),
    'lifecycle/freezeState.js': new Set<string>(),
    'lifecycle/snapshotOutput.js': new Set<string>(),
    'useCases/restore.js': new Set<string>(),
    'lifecycle/restorePlan.js': new Set<string>(),
    'lifecycle/personaStripState.js': new Set<string>(),
  };

  // userPlan.js: all string literals inside userActions(...) (including nested ternaries)
  visitAst(parseCoreModule('provisioning/userPlan.js'), (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'userActions' &&
      node.initializer
    ) {
      collectStringLiterals(node.initializer, byModule['provisioning/userPlan.js']);
    }
  });

  // userSave.js: addActionIfAny(_, label), runDml(_, label, ...), actions.push(label)
  visitAst(parseCoreModule('provisioning/userSave.js'), (node) => {
    if (!ts.isCallExpression(node)) return;
    if ((isIdentifierCall(node, 'addActionIfAny') || isIdentifierCall(node, 'runDml')) && node.arguments[1]) {
      collectStringLiterals(node.arguments[1], byModule['provisioning/userSave.js']);
    } else if (isActionsPushCall(node) && node.arguments[0]) {
      collectStringLiterals(node.arguments[0], byModule['provisioning/userSave.js']);
    }
  });

  // stripPlan.js: actionKey/dryRunKey properties, addAction(_, key), actions.push(makeNotice(key))
  visitAst(parseCoreModule('lifecycle/stripPlan.js'), (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      (node.name.text === 'actionKey' || node.name.text === 'dryRunKey')
    ) {
      collectStringLiterals(node.initializer, byModule['lifecycle/stripPlan.js']);
    } else if (ts.isCallExpression(node) && isIdentifierCall(node, 'addAction') && node.arguments[1]) {
      collectStringLiterals(node.arguments[1], byModule['lifecycle/stripPlan.js']);
    } else if (ts.isCallExpression(node) && isActionsPushCall(node) && node.arguments[0]) {
      collectMakeNoticeKeys(node.arguments[0], byModule['lifecycle/stripPlan.js']);
    }
  });

  // personaRevokePlan.js: actionKey variable/property initializers and row(_, _, _, action, ...)
  visitAst(parseCoreModule('lifecycle/personaRevokePlan.js'), (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'actionKey' &&
      node.initializer
    ) {
      collectStringLiterals(node.initializer, byModule['lifecycle/personaRevokePlan.js']);
    } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'actionKey') {
      collectStringLiterals(node.initializer, byModule['lifecycle/personaRevokePlan.js']);
    } else if (ts.isCallExpression(node) && isIdentifierCall(node, 'row') && node.arguments[3]) {
      collectStringLiterals(node.arguments[3], byModule['lifecycle/personaRevokePlan.js']);
    }
  });

  // freezeState.js: alreadyKey, wouldKey, actionKey properties
  visitAst(parseCoreModule('lifecycle/freezeState.js'), (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      (node.name.text === 'alreadyKey' || node.name.text === 'wouldKey' || node.name.text === 'actionKey')
    ) {
      collectStringLiterals(node.initializer, byModule['lifecycle/freezeState.js']);
    }
  });

  // snapshotOutput.js: makeNotice keys inside actions: [...]
  visitAst(parseCoreModule('lifecycle/snapshotOutput.js'), (node) => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'actions') {
      collectMakeNoticeKeys(node.initializer, byModule['lifecycle/snapshotOutput.js']);
    }
  });

const isActionKeyComparison = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) &&
  (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) &&
  ts.isPropertyAccessExpression(node.left) &&
  ts.isIdentifier(node.left.expression) &&
  node.left.expression.text === 'action' &&
  node.left.name.text === 'key';

const isNamedVarDecl = (node: ts.Node, name: string): node is ts.VariableDeclaration =>
  ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && Boolean(node.initializer);

const collectUseCaseAction = (node: ts.Node, into: Set<string>): void => {
  if (isNamedVarDecl(node, 'actionKeyForCategory') && node.initializer) {
    collectReturnedStringLiterals(node.initializer, into);
    return;
  }
  if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'actionKey') {
    collectStringLiterals(node.initializer, into);
    return;
  }
  if (ts.isCallExpression(node)) {
    if (isIdentifierCall(node, 'action') && node.arguments[0]) collectStringLiterals(node.arguments[0], into);
    else if (isIdentifierCall(node, 'create') && node.arguments[2]) collectStringLiterals(node.arguments[2], into);
    else if (isActionsPushCall(node) && node.arguments[0]) collectMakeNoticeKeys(node.arguments[0], into);
    return;
  }
  if (isActionKeyComparison(node)) collectStringLiterals(node.right, into);
};
  visitAst(
    parseCoreModule('useCases/restore.js'),
    (node) => collectUseCaseAction(node, byModule['useCases/restore.js'])
  );
  visitAst(
    parseCoreModule('lifecycle/restorePlan.js'),
    (node) => collectUseCaseAction(node, byModule['lifecycle/restorePlan.js'])
  );
  visitAst(
    parseCoreModule('lifecycle/personaStripState.js'),
    (node) => collectUseCaseAction(node, byModule['lifecycle/personaStripState.js'])
  );

  return byModule;
};

describe('warden-core action adapter', () => {
  const expectedLabels = [
    // Provisioning (userPlan.js, userSave.js)
    'created',
    'wouldCreate',
    'updated',
    'wouldUpdate',
    'activated',
    'wouldActivate',
    'unfrozen',
    'wouldUnfreeze',
    'assignedPermissionSet',
    'wouldAssignPermissionSet',
    'removedPermissionSet',
    'wouldRemovePermissionSet',
    'assignedPermissionSetGroup',
    'wouldAssignPermissionSetGroup',
    'removedPermissionSetGroup',
    'wouldRemovePermissionSetGroup',
    'addedPublicGroupMember',
    'wouldAddPublicGroupMember',
    'removedPublicGroupMember',
    'wouldRemovePublicGroupMember',
    'addedQueueMember',
    'wouldAddQueueMember',
    'removedQueueMember',
    'wouldRemoveQueueMember',
    // Restore (useCases/restore.js, lifecycle/restorePlan.js)
    'assignedPermissionSetLicense',
    'wouldAssignPermissionSetLicense',
    // Strip / freeze / unfreeze / snapshot / personaRevokePlan
    'frozen',
    'wouldFreeze',
    'alreadyFrozen',
    'alreadyUnfrozen',
    'deactivated',
    'wouldDeactivate',
    'alreadyInactive',
    'removedPermissionSetLicense',
    'wouldRemovePermissionSetLicense',
    'snapshotWritten',
    'wouldRemove',
    'unresolved',
    'keptByOtherPersona',
    'alreadyAbsent',
  ];

  it('maps every action label warden-core emits to its category and matches legacy precedence', () => {
    for (const label of expectedLabels) {
      expect(Object.hasOwn(CORE_ACTION_CATEGORIES, label), `missing mapping for ${label}`).to.equal(true);
      expect(reconciliationCategory(label), `category mismatch for ${label}`).to.equal(legacyCategory(label));
    }
    expect(reconciliationCategory('unknownFutureAction')).to.equal(ITEM_CATEGORY.User);
  });

  it('extracts and covers all action-producing expressions in installed warden-core modules', () => {
    const byModule = discoverCoreActionsByModule();
    const minimumPerModule: Record<string, string[]> = {
      'provisioning/userPlan.js': ['created', 'updated', 'activated', 'wouldCreate', 'wouldUpdate', 'wouldActivate'],
      'provisioning/userSave.js': [
        'assignedPermissionSet',
        'removedPermissionSet',
        'wouldRemoveQueueMember',
        'wouldUnfreeze',
        'unfrozen',
      ],
      'lifecycle/stripPlan.js': [
        'alreadyFrozen',
        'frozen',
        'alreadyInactive',
        'deactivated',
        'removedPermissionSetLicense',
        'wouldRemovePermissionSetLicense',
      ],
      'lifecycle/personaRevokePlan.js': [
        'unresolved',
        'keptByOtherPersona',
        'alreadyAbsent',
        'wouldRemove',
        'removedPermissionSet',
        'removedPermissionSetGroup',
        'removedPublicGroupMember',
        'removedQueueMember',
      ],
      'lifecycle/freezeState.js': ['alreadyFrozen', 'wouldFreeze', 'frozen', 'alreadyUnfrozen', 'wouldUnfreeze', 'unfrozen'],
      'lifecycle/snapshotOutput.js': ['snapshotWritten'],
      'useCases/restore.js': [
        'activated',
        'unfrozen',
        'assignedPermissionSet',
        'assignedPermissionSetGroup',
        'addedPublicGroupMember',
        'addedQueueMember',
        'assignedPermissionSetLicense',
      ],
      'lifecycle/restorePlan.js': [
        'wouldActivate',
        'wouldUnfreeze',
        'wouldAssignPermissionSet',
        'wouldAssignPermissionSetGroup',
        'wouldAddPublicGroupMember',
        'wouldAddQueueMember',
        'wouldAssignPermissionSetLicense',
      ],
      'lifecycle/personaStripState.js': [
        'wouldRemovePermissionSet',
        'removedPermissionSet',
        'wouldRemovePermissionSetGroup',
        'removedPermissionSetGroup',
        'wouldRemovePublicGroupMember',
        'removedPublicGroupMember',
        'wouldRemoveQueueMember',
        'removedQueueMember',
      ],
    };

    const allDiscovered = new Set<string>();
    for (const [modulePath, labels] of Object.entries(byModule)) {
      expect(labels.size, `no action labels discovered in ${modulePath}`).to.be.greaterThan(0);
      for (const required of minimumPerModule[modulePath]) {
        expect(labels.has(required), `expected ${required} to be discovered in ${modulePath}`).to.equal(true);
      }
      for (const label of labels) allDiscovered.add(label);
    }

    const unmapped = [...allDiscovered].filter((label) => !Object.hasOwn(CORE_ACTION_CATEGORIES, label)).sort();
    expect(unmapped, `unmapped core action labels: ${unmapped.join(', ')}`).to.deep.equal([]);

    for (const label of allDiscovered) {
      expect(reconciliationCategory(label), `category mismatch for ${label}`).to.equal(legacyCategory(label));
      expect(isAppliedRemovalAction(label), `applied removal mismatch for ${label}`).to.equal(
        label.startsWith('removed')
      );
      expect(isRemovalAction(label), `removal mismatch for ${label}`).to.equal(label.toLowerCase().includes('remove'));
    }
  });

  it('covers actions emitted at runtime by pure warden-core planners', () => {
    const revokePlan = planPersonaRevocation({
      userKey: 'alice',
      userId: '005000000000001AAA',
      personas: {
        sales: { permissionSets: ['PS_A', 'PS_Missing'] },
        support: { permissionSets: ['PS_Shared'] },
      },
      heldPersonas: ['sales', 'support', 'missing_kept'],
      removePersonas: ['sales'],
      refs: {
        profilesByRef: new Map(),
        rolesByRef: new Map(),
        permissionSetIdsByRef: new Map([
          ['PS_A', '0PS000000000001AAA'],
          ['PS_Shared', '0PS000000000002AAA'],
        ]),
        permissionSetGroupIdsByRef: new Map(),
        publicGroupIdsByRef: new Map(),
        queueIdsByRef: new Map(),
        warnings: [],
      },
      assignmentRows: [{ Id: '0Pa000000000001AAA', AssigneeId: '005000000000001AAA', PermissionSetId: '0PS000000000001AAA' }],
      membershipRows: [],
      flags: {},
    });
    const revokePlanWithRemoval = planPersonaRevocation({
      userKey: 'alice',
      userId: '005000000000001AAA',
      personas: {
        sales: { permissionSets: ['PS_A', 'PS_Absent', 'PS_Shared'] },
        support: { permissionSets: ['PS_Shared'] },
      },
      heldPersonas: ['sales', 'support'],
      removePersonas: ['sales'],
      refs: {
        profilesByRef: new Map(),
        rolesByRef: new Map(),
        permissionSetIdsByRef: new Map([
          ['PS_A', '0PS000000000001AAA'],
          ['PS_Absent', '0PS000000000002AAA'],
          ['PS_Shared', '0PS000000000003AAA'],
        ]),
        permissionSetGroupIdsByRef: new Map(),
        publicGroupIdsByRef: new Map(),
        queueIdsByRef: new Map(),
        warnings: [],
      },
      assignmentRows: [
        { Id: '0Pa000000000001AAA', AssigneeId: '005000000000001AAA', PermissionSetId: '0PS000000000001AAA' },
        { Id: '0Pa000000000002AAA', AssigneeId: '005000000000001AAA', PermissionSetId: '0PS000000000003AAA' },
      ],
      membershipRows: [],
      flags: {},
    });
    const snapshotResult = snapshotToLifecycleResult({
      snapshotVersion: 1,
      capturedAt: '2026-12-22T00:00:00.000Z',
      org: 'test-org',
      users: [
        {
          match: 'Username',
          matchValue: 'alice@example.com',
          userId: '005000000000001AAA',
          name: 'Alice',
          username: 'alice@example.com',
          IsActive: true,
          IsFrozen: false,
          permissionSets: [],
          permissionSetGroups: [],
          publicGroups: [],
          queues: [],
          permissionSetLicenses: [],
        },
      ],
    });
    const emitted = new Set<string>([
      ...revokePlan.rows.map((row) => row.action),
      ...revokePlanWithRemoval.rows.map((row) => row.action),
      ...revokePlanWithRemoval.steps.map((step) => step.actionKey),
      ...snapshotResult.users.flatMap((user) => user.actions.map((action) => action.key)),
    ]);
    expect([...emitted]).to.include.members([
      'unresolved',
      'keptByOtherPersona',
      'alreadyAbsent',
      'wouldRemove',
      'removedPermissionSet',
      'snapshotWritten',
    ]);
    for (const label of emitted) {
      expect(Object.hasOwn(CORE_ACTION_CATEGORIES, label), `missing runtime label ${label}`).to.equal(true);
    }
  });

  it('distinguishes applied removals from planned removals and non-removal labels', () => {
    for (const label of APPLIED_REMOVAL_ACTIONS) {
      expect(isAppliedRemovalAction(label), label).to.equal(true);
      expect(isRemovalAction(label), label).to.equal(true);
    }
    for (const label of PLANNED_REMOVAL_ACTIONS) {
      expect(isAppliedRemovalAction(label), label).to.equal(false);
      expect(isRemovalAction(label), label).to.equal(true);
    }
    for (const label of Object.keys(CORE_ACTION_CATEGORIES)) {
      const isApplied = label.startsWith('removed');
      const isAny = label.toLowerCase().includes('remove');
      expect(isAppliedRemovalAction(label), `applied removal mismatch for ${label}`).to.equal(isApplied);
      expect(isRemovalAction(label), `removal mismatch for ${label}`).to.equal(isAny);
    }
    expect(isRemovalAction('created')).to.equal(false);
    expect(isAppliedRemovalAction('wouldRemovePermissionSet')).to.equal(false);
  });
});
