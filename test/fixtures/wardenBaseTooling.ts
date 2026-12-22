export const installedWardenBaseTooling = {
  query: async () => ({
    records: [
      {
        SubscriberPackage: { Name: 'warden-base', NamespacePrefix: null },
        SubscriberPackageVersion: { MajorVersion: 0, MinorVersion: 3, PatchVersion: 0 },
      },
    ],
  }),
};
