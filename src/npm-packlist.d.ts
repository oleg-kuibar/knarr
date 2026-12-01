declare module "npm-packlist" {
  interface PackTree {
    path: string;
    isProjectRoot: true;
    package: {
      files?: string[] | undefined;
      main?: string | undefined;
      browser?: string | undefined;
      bin?: Record<string, string> | undefined;
    };
  }

  const packlist: (tree: PackTree) => Promise<string[]>;
  export default packlist;
}
