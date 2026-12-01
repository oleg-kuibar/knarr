export class UserError extends Error {
  readonly suggestions: readonly string[];

  constructor(message: string, suggestions: readonly string[] = []) {
    super(message);
    this.name = "UserError";
    this.suggestions = suggestions;
  }
}
