import { expect } from 'chai';
import { ESLint } from 'eslint';

describe('ESLint configuration', () => {
  const commandPath = 'src/commands/warden/freeze.ts';
  let eslint: ESLint;

  before(async () => {
    eslint = new ESLint();
    // Load the config and TypeScript parser once so the tests measure only the assertions.
    await eslint.lintText('', { filePath: commandPath });
  });

  it('enables the Salesforce command rules for TypeScript commands', async () => {
    const config = await eslint.calculateConfigForFile(commandPath);

    expect(config?.rules?.['sf-plugin/command-summary']).to.deep.equal([2]);
  });

  it('reports a deliberate lint error in a TypeScript command', async () => {
    const [result] = await eslint.lintText('debugger;\n', { filePath: commandPath });

    const violation = result.messages.find(({ ruleId }) => ruleId === 'no-debugger');
    expect(violation).to.have.property('severity', 2);
  });
});
