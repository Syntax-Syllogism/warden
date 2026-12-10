import { readFileSync } from 'node:fs';
import { expect } from 'chai';

describe('vendored sfd contract', () => {
  const { sfd } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    sfd: { contract: { commit: string; version: string }; requires: { sfd: string } };
  };

  it('pins the upstream commit from the declaration header', () => {
    const header = readFileSync(new URL('../../src/sfd/contract.d.ts', import.meta.url), 'utf8').split(/\r?\n/, 1)[0];
    const commit = /^\/\/ Vendored from sfd ([a-f0-9]{40}) packages\/sfd-plugin\/index\.d\.ts\./.exec(header)?.[1];

    expect(commit, 'contract.d.ts must name an upstream commit').to.be.a('string');
    expect(commit).to.equal(sfd.contract.commit);
  });

  it('uses a contract version supported by the declared sfd minimum', () => {
    const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
    const requirement = sfd.requires.sfd;
    const minimumVersion = requirement.slice(2);
    const contractVersion = sfd.contract.version;

    expect(
      requirement.startsWith('>=') && releaseVersion.test(minimumVersion),
      'expected a >=X.Y.Z requirement'
    ).to.equal(true);
    expect(contractVersion).to.match(releaseVersion);

    const minimum = minimumVersion.split('.').map(Number);
    const difference = contractVersion
      .split('.')
      .map((part, index) => Number(part) - minimum[index])
      .find((part) => part !== 0);

    expect(difference ?? 0, `sfd contract version ${contractVersion} must satisfy ${requirement}`).to.be.at.least(0);
  });
});
