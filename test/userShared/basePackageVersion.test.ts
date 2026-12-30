import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import { createBaseVersionCheck, warnBasePackageVersion } from '../../src/userShared/basePackageVersion.js';

const installed = (major: number, minor: number, patch: number, build = 1): object => ({
  SubscriberPackage: { Name: 'warden-base', NamespacePrefix: null },
  SubscriberPackageVersion: { MajorVersion: major, MinorVersion: minor, PatchVersion: patch, BuildNumber: build },
});

const setup = (records: object[], failure?: Error) => {
  const statements: string[] = [];
  const warnings: string[] = [];
  const connection = {
    tooling: {
      query: async (soql: string) => {
        statements.push(soql);
        if (failure) throw failure;
        return { records };
      },
    },
  } as unknown as Connection;
  const warn = (message: string): void => {
    warnings.push(message);
  };
  return { connection, statements, warnings, warn };
};

describe('warden-base installed version', () => {
  it('accepts warden-base 0.4 and 0.5 within the supported range', async () => {
    for (const minor of [4, 5]) {
      const { connection, warnings, warn } = setup([installed(0, minor, 0)]);
      // eslint-disable-next-line no-await-in-loop
      await warnBasePackageVersion(connection, warn);
      expect(warnings).to.deep.equal([]);
    }
  });

  it('accepts 0.3.0.1 and later patches within the supported range', async () => {
    const first = setup([installed(0, 3, 0)]);
    const patch = setup([installed(0, 3, 9)]);
    await warnBasePackageVersion(first.connection, first.warn);
    await warnBasePackageVersion(patch.connection, patch.warn);
    expect(first.warnings).to.deep.equal([]);
    expect(patch.warnings).to.deep.equal([]);
    expect(first.statements[0]).to.include('FROM InstalledSubscriberPackage');
  });

  for (const [major, minor, patch] of [
    [0, 1, 4],
    [0, 2, 0],
    [0, 6, 0],
  ]) {
    it(`warns and continues for ${major}.${minor}.${patch}`, async () => {
      const { connection, warnings, warn } = setup([installed(major, minor, patch)]);
      await warnBasePackageVersion(connection, warn);
      expect(warnings).to.deep.equal([
        `Installed warden-base ${major}.${minor}.${patch} is outside Warden's supported range ^0.3.0 || ^0.4.0 || ^0.5.0. ` +
          'Use a compatible Warden CLI or install a supported warden-base version in the target org. Continuing.',
      ]);
    });
  }

  it('allows source-deployed metadata with no installed version', async () => {
    const { connection, warnings, warn } = setup([
      { ...installed(0, 2, 0), SubscriberPackage: { Name: 'warden-base', NamespacePrefix: 'another' } },
      { ...installed(0, 2, 0), SubscriberPackage: { Name: 'another-package', NamespacePrefix: null } },
    ]);
    await warnBasePackageVersion(connection, warn);
    expect(warnings).to.deep.equal([
      'Installed warden-base version is unknown (supported range ^0.3.0 || ^0.4.0 || ^0.5.0). Continuing with the detected org features.',
    ]);
  });

  it('continues when the Tooling API query fails and checks again on the next apply', async () => {
    const { connection, statements, warnings, warn } = setup([], new Error('Tooling API unavailable'));
    const check = createBaseVersionCheck(connection, warn);
    await Promise.all([check(), check()]);
    await check();

    expect(statements).to.have.length(1);
    expect(warnings).to.deep.equal([
      'Could not check the installed warden-base version (supported range ^0.3.0 || ^0.4.0 || ^0.5.0). Continuing. Tooling API unavailable',
    ]);

    await createBaseVersionCheck(connection, warn)();
    expect(statements).to.have.length(2);
    expect(warnings).to.have.length(2);
  });
});
