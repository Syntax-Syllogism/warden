import { SfError } from '@salesforce/core';
import { WardenError } from '@syntax-syllogism/warden-core';
import { expect } from 'chai';
import { rethrowLegacyPersonaDefinitionError, rethrowLegacyUserValueError } from '../src/wardenCommand.js';

const captureError = (fn: () => never): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  expect.fail('Expected function to throw.');
};

describe('warden command error rewriting', () => {
  describe('rethrowLegacyPersonaDefinitionError', () => {
    const legacyMessage = 'Invalid persona definition file: personas key is missing.';

    it('replaces a personas-shape schema error with the legacy error message', () => {
      const original = new WardenError('schema-invalid', 'Schema validation failed', {
        issues: [{ path: ['personas'] }],
      });

      const thrown = captureError(() => rethrowLegacyPersonaDefinitionError(original, '/tmp/personas.json', legacyMessage));

      expect(thrown).to.be.instanceOf(SfError);
      expect(thrown).not.to.equal(original);
      expect((thrown as SfError).name).to.equal('SfError');
      expect((thrown as SfError).message).to.equal(legacyMessage);
    });

    it('rethrows the original schema error when its issues do not target the personas key', () => {
      const cases: Array<{ label: string; data: unknown }> = [
        { label: 'nested personas path', data: { issues: [{ path: ['personas', '0'] }] } },
        { label: 'other top-level key', data: { issues: [{ path: ['users'] }] } },
        { label: 'mixed issues', data: { issues: [{ path: ['users'] }, { path: ['personas', '0'] }] } },
        { label: 'no issues', data: { issues: [] } },
        { label: 'missing issues payload', data: undefined },
      ];

      for (const testCase of cases) {
        const original = new WardenError('schema-invalid', 'Schema validation failed', testCase.data);
        const thrown = captureError(() =>
          rethrowLegacyPersonaDefinitionError(original, '/tmp/personas.json', legacyMessage)
        );
        expect(thrown, testCase.label).to.equal(original);
      }
    });

    it('rethrows the original error without a personas path or a matching schema-invalid code', () => {
      const personaSchemaError = new WardenError('schema-invalid', 'Schema validation failed', {
        issues: [{ path: ['personas'] }],
      });
      expect(
        captureError(() => rethrowLegacyPersonaDefinitionError(personaSchemaError, undefined, legacyMessage))
      ).to.equal(personaSchemaError);

      const otherCode = new WardenError('errorInvalidJson', 'Invalid JSON', {
        issues: [{ path: ['personas'] }],
      });
      expect(captureError(() => rethrowLegacyPersonaDefinitionError(otherCode, '/tmp/personas.json', legacyMessage))).to.equal(
        otherCode
      );

      const plainError = new Error('Plain failure');
      expect(
        captureError(() => rethrowLegacyPersonaDefinitionError(plainError, '/tmp/personas.json', legacyMessage))
      ).to.equal(plainError);
    });
  });

  describe('rethrowLegacyUserValueError', () => {
    it('wraps an invalid-user-value WardenError in an SfError with the same message', () => {
      const original = new WardenError('errorInvalidUserValue', 'Invalid --user value: missing username');

      const thrown = captureError(() => rethrowLegacyUserValueError(original));

      expect(thrown).to.be.instanceOf(SfError);
      expect(thrown).not.to.equal(original);
      expect((thrown as SfError).name).to.equal('SfError');
      expect((thrown as SfError).message).to.equal('Invalid --user value: missing username');
    });

    it('rethrows any other error unchanged', () => {
      const otherCode = new WardenError('errorInvalidJson', 'Invalid JSON');
      expect(captureError(() => rethrowLegacyUserValueError(otherCode))).to.equal(otherCode);

      const plainError = new Error('Plain failure');
      expect(captureError(() => rethrowLegacyUserValueError(plainError))).to.equal(plainError);
    });
  });
});
