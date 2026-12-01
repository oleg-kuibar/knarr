export class UserError extends Error {
  readonly suggestions: readonly string[];

  constructor(message: string, suggestions: readonly string[] = [], options?: ErrorOptions) {
    super(message, options);
    this.name = "UserError";
    this.suggestions = suggestions;
  }
}

export class PrivatePackageError extends UserError {
  constructor(packageName: string) {
    super(
      `Package "${packageName}" is private. "knarr publish --private" can publish it; "knarr push" and "knarr dev" never do.`,
      ["Remove \"private\" from package.json to push it."]
    );
    this.name = "PrivatePackageError";
  }
}
