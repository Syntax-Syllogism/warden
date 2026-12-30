import type { Connection } from '@salesforce/core';
import semver from 'semver';

export const SUPPORTED_WARDEN_BASE_RANGE = '^0.3.0 || ^0.4.0 || ^0.5.0';

type InstalledPackage = {
  SubscriberPackage?: { Name: string; NamespacePrefix: string | null };
  SubscriberPackageVersion?: {
    MajorVersion: number;
    MinorVersion: number;
    PatchVersion: number;
  };
};

export const warnBasePackageVersion = async (
  connection: Connection,
  warn: (message: string) => void
): Promise<void> => {
  let version: string | null;
  try {
    // The subscriber package relationship fields are available to SELECT only.
    const { records } = await connection.tooling.query<InstalledPackage>(
      'SELECT SubscriberPackage.Name, SubscriberPackage.NamespacePrefix, ' +
        'SubscriberPackageVersion.MajorVersion, SubscriberPackageVersion.MinorVersion, ' +
        'SubscriberPackageVersion.PatchVersion FROM InstalledSubscriberPackage',
      { autoFetch: true }
    );
    const matches = records.filter(({ SubscriberPackage: pkg }) => pkg?.Name === 'warden-base' && !pkg.NamespacePrefix);
    const installed = matches.length === 1 ? matches[0]?.SubscriberPackageVersion : undefined;
    version = installed
      ? semver.valid(`${installed.MajorVersion}.${installed.MinorVersion}.${installed.PatchVersion}`)
      : null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(
      `Could not check the installed warden-base version (supported range ${SUPPORTED_WARDEN_BASE_RANGE}). Continuing. ${reason}`
    );
    return;
  }

  if (!version) {
    warn(
      `Installed warden-base version is unknown (supported range ${SUPPORTED_WARDEN_BASE_RANGE}). Continuing with the detected org features.`
    );
  } else if (!semver.satisfies(version, SUPPORTED_WARDEN_BASE_RANGE)) {
    warn(
      `Installed warden-base ${version} is outside Warden's supported range ${SUPPORTED_WARDEN_BASE_RANGE}. ` +
        'Use a compatible Warden CLI or install a supported warden-base version in the target org. Continuing.'
    );
  }
};

/** Reuse the lookup only within the current apply, including concurrent callers. */
export const createBaseVersionCheck = (
  connection: Connection,
  warn: (message: string) => void
): (() => Promise<void>) => {
  let result: Promise<void> | undefined;
  return () => (result ??= warnBasePackageVersion(connection, warn));
};
