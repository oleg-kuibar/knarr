/**
 * A command ending on something the user can fix. Thrown instead of exiting so
 * `finally` blocks still run and the flow stays testable in process; the CLI
 * catches it at the top level and reports it with {@link reportCommandError}.
 */
export class UserError extends Error {
  readonly suggestions: readonly string[];

  constructor(message: string, suggestions: readonly string[] = []) {
    super(message);
    this.name = "UserError";
    this.suggestions = suggestions;
  }
}
