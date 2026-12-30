import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import semver from 'semver';
import { SUPPORTED_WARDEN_BASE_RANGE } from '../../src/userShared/basePackageVersion.js';
import { CLI_CONTRACT_USAGE, CLI_PICKLIST_USAGE } from '../../src/userShared/orgContract.js';
import { WARDEN_ITEM_OBJECT } from '../../src/userShared/orgWrites.js';
import { WARDEN_OBJECTS } from '../../src/userShared/sharingPreflight.js';

type ContractObject = {
  fields: Record<string, { referenceTo?: string; values?: string[] }>;
  childRelationships: Record<string, string>;
};

const readSourceTokens = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return readSourceTokens(path);
    return entry.name.endsWith('.ts') ? readFileSync(path, 'utf8').match(/\bwdn_\w+__(c|r)\b/g) ?? [] : [];
  });

const membersOf = (object: ContractObject): string[] => [
  ...Object.keys(object.fields),
  ...Object.keys(object.childRelationships),
  // Salesforce parent traversal uses the lookup field's API name with the __r suffix.
  ...Object.entries(object.fields).flatMap(([name, field]) => (field.referenceTo ? [name.replace(/__c$/, '__r')] : [])),
];

const missingSourceTokens = (sourceTokens: string[], objects: Record<string, ContractObject>): string[] => {
  const contractTokens = new Set(Object.entries(objects).flatMap(([name, object]) => [name, ...membersOf(object)]));
  return sourceTokens.filter((token) => !contractTokens.has(token));
};

const missingPicklistValues = (objects: Record<string, ContractObject>): string[] =>
  Object.entries(CLI_PICKLIST_USAGE).flatMap(([object, fields]) =>
    Object.entries(fields).flatMap(([field, usedValues]) => {
      const pinnedValues = objects[object]?.fields[field]?.values ?? [];
      return usedValues.filter((value) => !pinnedValues.includes(value)).map((value) => `${object}.${field}: ${value}`);
    })
  );

describe('warden-base contract', () => {
  const contract = createRequire(import.meta.url)('@syntax-syllogism/warden-base-contract/contract.json') as {
    version: string;
    objects: Record<string, ContractObject>;
  };
  const sourceTokens = [...new Set(readSourceTokens(fileURLToPath(new URL('../../src/', import.meta.url))))].sort();
  const usageTokens = new Set(Object.entries(CLI_CONTRACT_USAGE).flatMap(([name, members]) => [name, ...members]));

  it('uses a contract version within the supported org range', () => {
    expect(semver.satisfies(contract.version, SUPPORTED_WARDEN_BASE_RANGE), `contract version ${contract.version}`).to
      .be.true;
  });

  it('declares the contract package as a dev dependency only', () => {
    const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(manifest.dependencies).not.to.have.property('@syntax-syllogism/warden-base-contract');
    expect(manifest.devDependencies).to.have.property('@syntax-syllogism/warden-base-contract');
  });

  it('recognizes every package API name in CLI source', () => {
    expect(
      missingSourceTokens(sourceTokens, contract.objects),
      'names missing from the packaged contract'
    ).to.deep.equal([]);
  });

  it('reports a CLI source token removed from the contract', () => {
    const objects = structuredClone(contract.objects);
    delete objects[WARDEN_ITEM_OBJECT].fields.wdn_Category__c;
    expect(missingSourceTokens(sourceTokens, objects)).to.deep.equal(['wdn_Category__c']);
  });

  it('pins every listed field and relationship to its owning object', () => {
    for (const [name, members] of Object.entries(CLI_CONTRACT_USAGE)) {
      const object = contract.objects[name];
      expect(object, name).to.exist;
      expect(membersOf(object), name).to.include.members(members);
    }
  });

  it('uses only picklist values the packaged contract defines', () => {
    expect(missingPicklistValues(contract.objects)).to.deep.equal([]);
  });

  it('reports a missing Related category and accepts extra base categories', () => {
    const objects = structuredClone(contract.objects);
    const category = objects[WARDEN_ITEM_OBJECT].fields.wdn_Category__c;
    category.values = category.values?.filter((value) => value !== 'Related');
    expect(missingPicklistValues(objects)).to.deep.equal([`${WARDEN_ITEM_OBJECT}.wdn_Category__c: Related`]);

    category.values?.push('Related', 'Persona Assignment', 'Permission Set License');
    expect(missingPicklistValues(objects)).to.deep.equal([]);
  });

  it('lists every package API name used by the CLI', () => {
    expect(
      sourceTokens.filter((token) => !usageTokens.has(token)),
      'names missing from CLI_CONTRACT_USAGE'
    ).to.deep.equal([]);
  });

  it('derives WARDEN_OBJECTS directly from CLI_CONTRACT_USAGE keys', () => {
    expect([...WARDEN_OBJECTS].sort()).to.deep.equal(Object.keys(CLI_CONTRACT_USAGE).sort());
  });
});
