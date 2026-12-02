import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stderr, stdin } from "node:process";
import { consola } from "../console.js";
import { reportCommandError } from "../errors.js";
import { UserError } from "../user-error.js";

const terminal = vi.hoisted(() => ({ answers: [] as string[], questions: [] as string[], outputs: [] as unknown[], closed: 0 }));

vi.mock("node:readline/promises", () => ({
  createInterface: ({ output }: { output: unknown }) => ({
    question: (query: string) => {
      terminal.outputs.push(output);
      terminal.questions.push(query);
      return Promise.resolve(terminal.answers.shift() ?? "");
    },
    close: () => {
      terminal.closed++;
    },
  }),
}));

describe("consola.prompt in a TTY", () => {
  const originalIsTTY = stdin.isTTY;
  let logged: string[];
  let printed: string[];

  async function ask<T>(answer: string, run: () => Promise<T>): Promise<T> {
    terminal.answers.push(answer);
    return run();
  }

  beforeEach(() => {
    Object.defineProperty(stdin, "isTTY", { value: true, configurable: true });
    terminal.answers = [];
    terminal.questions = [];
    terminal.outputs = [];
    terminal.closed = 0;
    logged = [];
    printed = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.join(" "));
    });
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.join(" "));
    });
  });

  afterEach(() => {
    Object.defineProperty(stdin, "isTTY", { value: originalIsTTY, configurable: true });
    vi.restoreAllMocks();
  });

  it("answers confirms from y/yes/n and the default for an empty answer", async () => {
    await expect(ask("y", () => consola.prompt("Go?", { type: "confirm" }))).resolves.toBe(true);
    await expect(ask(" YES ", () => consola.prompt("Go?", { type: "confirm" }))).resolves.toBe(true);
    await expect(ask("n", () => consola.prompt("Go?", { type: "confirm", initial: true }))).resolves.toBe(false);
    await expect(ask("", () => consola.prompt("Go?", { type: "confirm" }))).resolves.toBe(true);
    await expect(ask("", () => consola.prompt("Go?", { type: "confirm", initial: false }))).resolves.toBe(false);
    expect(terminal.questions[0]).toContain("Y/n");
    expect(terminal.questions[4]).toContain("y/N");
    expect(terminal.closed).toBe(5);
  });

  it("returns typed text, trimmed, or the default", async () => {
    await expect(ask("  tsup  ", () => consola.prompt("Build:", { type: "text", default: "tsc" }))).resolves.toBe("tsup");
    await expect(ask("", () => consola.prompt("Build:", { type: "text", default: "tsc" }))).resolves.toBe("tsc");
    await expect(ask("", () => consola.prompt("Name:", { type: "text" }))).resolves.toBe("");
    expect(terminal.questions[0]).toContain("tsc");
  });

  it("lists select options and returns the chosen value, falling back to the first", async () => {
    const options = [
      { label: "Consumer app", value: "consumer" },
      { label: "Library", value: "library" },
    ];
    await expect(ask("2", () => consola.prompt("Role?", { type: "select", options }))).resolves.toBe("library");
    expect(logged.join("\n")).toMatch(/Role\?[\s\S]*1\.[\s\S]*Consumer app[\s\S]*2\.[\s\S]*Library/);
    await expect(ask("9", () => consola.prompt("Role?", { type: "select", options }))).resolves.toBe("consumer");
    await expect(ask("x", () => consola.prompt("Role?", { type: "select", options }))).resolves.toBe("consumer");
  });

  it("asks on stderr, so stdout keeps only the command's output", async () => {
    await ask("1", () => consola.prompt("Role?", { type: "select", options: [{ label: "a", value: "a" }] }));
    await ask("y", () => consola.prompt("Go?", { type: "confirm" }));

    expect(terminal.outputs).toEqual([stderr, stderr]);
    expect(printed).toEqual([]);
  });

  it("rejects a select with no options and still closes the terminal", async () => {
    await expect(ask("1", () => consola.prompt("Pick", { type: "select", options: [] }))).rejects.toThrow("No options");
    expect(terminal.closed).toBe(1);
  });
});

describe("consola log levels", () => {
  const originalLevel = consola.level;
  let lines: { stream: string; text: string }[];

  beforeEach(() => {
    lines = [];
    for (const stream of ["log", "warn", "error", "debug"] as const) {
      vi.spyOn(console, stream).mockImplementation((...args: unknown[]) => {
        lines.push({ stream, text: args.join(" ") });
      });
    }
  });

  afterEach(() => {
    consola.level = originalLevel;
    vi.restoreAllMocks();
  });

  function emitAll(): void {
    consola.info("info-msg");
    consola.success("success-msg");
    consola.warn("warn-msg");
    consola.error("error-msg");
    consola.start("start-msg");
    consola.debug("debug-msg");
    consola.log("log-msg", "extra");
  }

  const shown = () => lines.map((l) => l.text.match(/(\w+)-msg/)?.[1]);

  it("shows everything at the default level, on the right streams", () => {
    consola.level = 3;
    emitAll();
    expect(shown()).toEqual(["info", "success", "warn", "error", "start", "debug", "log"]);
    expect(lines.find((l) => l.text.includes("warn-msg"))?.stream).toBe("warn");
    expect(lines.find((l) => l.text.includes("error-msg"))?.stream).toBe("error");
    expect(lines.find((l) => l.text.includes("debug-msg"))?.stream).toBe("error");
    expect(lines.find((l) => l.text.includes("log-msg"))?.text).toBe("log-msg extra");
  });

  it("keeps warnings, errors and debug at level 2, and only errors at level 1", () => {
    consola.level = 2;
    emitAll();
    expect(shown()).toEqual(["warn", "error", "debug"]);
    lines = [];
    consola.level = 1;
    emitAll();
    expect(shown()).toEqual(["error"]);
  });

  it("is silent at level -1", () => {
    consola.level = -1;
    emitAll();
    expect(lines).toEqual([]);
    expect(consola.level).toBe(-1);
  });
});

// Under vitest stdin is not a TTY: exactly the CI / script / agent case.
describe("consola.prompt without a TTY", () => {
  let stderr: string[];
  const originalIsTTY = stdin.isTTY;

  beforeEach(() => {
    Object.defineProperty(stdin, "isTTY", { value: undefined, configurable: true });
    stderr = [];
    for (const stream of ["error", "warn"] as const) {
      vi.spyOn(console, stream).mockImplementation((...args: unknown[]) => {
        stderr.push(args.join(" "));
      });
    }
  });

  afterEach(() => {
    Object.defineProperty(stdin, "isTTY", { value: originalIsTTY, configurable: true });
    vi.restoreAllMocks();
  });

  it("answers a confirm with its declared default and says so on stderr", async () => {
    await expect(
      consola.prompt("Run build?", { type: "confirm", initial: true })
    ).resolves.toBe(true);
    await expect(
      consola.prompt("Overwrite?", { type: "confirm", initial: false })
    ).resolves.toBe(false);
    expect(stderr.join("\n")).toMatch(/Run build\?.*yes.*no interactive terminal/);
  });

  it("returns the default for text prompts", async () => {
    await expect(
      consola.prompt("Build command:", { type: "text", default: "tsup" })
    ).resolves.toBe("tsup");
    await expect(consola.prompt("Name:", { type: "text" })).resolves.toBe("");
  });

  it("fails with a --yes hint for confirms without a safe default", async () => {
    const err = await consola
      .prompt("Reset Knarr?", { type: "confirm" })
      .then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(UserError);
    expect((err as UserError).message).toContain("Reset Knarr?");
    expect((err as UserError).suggestions).toEqual(["Re-run with --yes to confirm."]);
  });

  it("fails for selects and carries the command-specific hint", async () => {
    const err = await consola
      .prompt("Role?", {
        type: "select",
        options: [{ label: "a", value: "a" }],
        nonInteractiveHint: "Pass --role consumer.",
      })
      .then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(UserError);
    expect((err as UserError).suggestions).toEqual(["Pass --role consumer."]);
  });

  it("reports the failure on stderr and exits 1 when the CLI handles it", async () => {
    const err = await consola
      .prompt("Reset Knarr?", { type: "confirm" })
      .then(() => null, (e: unknown) => e);
    const previousExitCode = process.exitCode;
    try {
      reportCommandError(err);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
    expect(stderr.join("\n")).toContain("no interactive terminal");
    expect(stderr.join("\n")).toContain("Suggestion: Re-run with --yes to confirm.");
  });
});
