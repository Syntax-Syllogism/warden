import { TestContext } from '@salesforce/core/testSetup';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import { expect } from 'chai';
import sinon from 'sinon';
import UserUnfreeze from '../src/commands/warden/unfreeze.js';
import { promptRuntime } from '../src/userShared/prompting.js';

type InteractiveCommand = {
  run: (args: string[]) => Promise<unknown>;
  prototype: object;
};

const installInteractiveParse = (
  command: InteractiveCommand,
  flags: Record<string, unknown>,
  suppliedFlags: readonly string[],
  defaultedFlags: readonly string[]
): void => {
  sinon.stub(command.prototype as Record<string, unknown>, 'parse').resolves({
    flags,
    raw: suppliedFlags.map((flag) => ({ type: 'flag', flag })),
    metadata: {
      flags: Object.fromEntries(defaultedFlags.map((flag) => [flag, { setFromDefault: true }])),
    },
  });
  sinon.stub(command.prototype as Record<string, unknown>, 'jsonEnabled').returns(false);
};

describe('unfreeze interactive input format', () => {
  const $$ = new TestContext();
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

  beforeEach(() => {
    process.env.SF_DISABLE_LOG_FILE = 'true';
    stubSfCommandUx($$.SANDBOX);
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  });

  afterEach(() => {
    sinon.restore();
    $$.restore();
    if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
    else delete (process.stdin as unknown as { isTTY?: boolean }).isTTY;
  });

  const runUnfreeze = async (usersDef: string) => {
    const promptedMessages: string[] = [];
    sinon.stub(promptRuntime, 'select').callsFake((async (config: { message: string }) => {
      promptedMessages.push(config.message);
      return 'human' as never;
    }) as never);
    sinon.stub(promptRuntime, 'input').callsFake((async (config: { message: string }) => {
      promptedMessages.push(config.message);
      return (config.message === 'CSV list delimiter' ? ';' : '') as never;
    }) as never);
    sinon.stub(promptRuntime, 'confirm').callsFake((async (config: { message: string }) => {
      promptedMessages.push(config.message);
      return false;
    }) as never);
    sinon.stub(promptRuntime, 'checkbox').resolves([] as never);

    const getConnection = sinon.stub().throws(new Error('org access should not occur'));
    const org = { getConnection, getUsername: () => 'interactive@example.test' };
    const confirm = sinon
      .stub(UserUnfreeze.prototype as unknown as Record<string, unknown>, 'confirm')
      .resolves(false);
    installInteractiveParse(
      UserUnfreeze,
      {
        'target-org': org,
        user: undefined,
        'users-def': usersDef,
        'external-id': undefined,
        'input-format': undefined,
        'csv-list-delimiter': undefined,
        'no-prompt': false,
        'dry-run': false,
        output: 'human',
        'output-file': undefined,
        'api-version': undefined,
        interactive: true,
      },
      ['target-org', 'users-def', 'interactive'],
      ['output', 'no-prompt', 'dry-run']
    );

    const result = await UserUnfreeze.run([]);
    return { result, promptedMessages, confirm, getConnection };
  };

  it('skips CSV delimiter prompts for a JSON users-definition', async () => {
    const { result, promptedMessages, confirm, getConnection } = await runUnfreeze('/tmp/users.json');

    expect(result).to.deep.equal({
      summary: { total: 0, changed: 0, unchanged: 0, failed: 0 },
      users: [],
    });
    expect(promptedMessages).to.deep.equal([
      'External ID field',
      'Dry run?',
      'Output format',
      'Output file path',
      'API version',
    ]);
    expect(confirm.calledOnce).to.equal(true);
    expect(getConnection.called).to.equal(false);
  });

  it('prompts for the CSV list delimiter for a CSV users-definition', async () => {
    const { result, promptedMessages, confirm, getConnection } = await runUnfreeze('/tmp/users.csv');

    expect(result).to.deep.equal({
      summary: { total: 0, changed: 0, unchanged: 0, failed: 0 },
      users: [],
    });
    expect(promptedMessages).to.deep.equal([
      'External ID field',
      'CSV list delimiter',
      'Dry run?',
      'Output format',
      'Output file path',
      'API version',
    ]);
    expect(confirm.calledOnce).to.equal(true);
    expect(getConnection.called).to.equal(false);
  });
});
