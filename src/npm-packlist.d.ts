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

  interface PackOptions {
    path: string;
    prefix: string;
    workspaces: string[];
  }

  const packlist: (tree: PackTree, options?: PackOptions) => Promise<string[]>;
  export default packlist;
}
