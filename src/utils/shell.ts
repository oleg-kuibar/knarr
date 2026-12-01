import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { isJsonOutput } from "./logger.js";

type ShellOptions = Omit<SpawnOptions, "shell">;

const STDERR_FD = 2;

/**
 * Keep a child's stdout off our stdout while `--json` owns it, so the JSON
 * document stays the only thing a script parses. The child still gets a real
 * terminal for its own diagnostics, on stderr.
 */
export function jsonSafeStdio(options: ShellOptions): ShellOptions {
  if (!isJsonOutput()) return options;
  const { stdio } = options;
  if (stdio === "inherit") {
    return { ...options, stdio: ["inherit", STDERR_FD, "inherit"] };
  }
  if (Array.isArray(stdio) && stdio[1] === "inherit") {
    return { ...options, stdio: [stdio[0], STDERR_FD, ...stdio.slice(2)] };
  }
  return options;
}

/**
 * Run a user-supplied command line through the platform shell.
 *
 * Uses Node's `shell: true`, which runs `/bin/sh -c` on POSIX and
 * `cmd.exe /d /s /c "<command>"` with verbatim arguments on Windows.
 * Spawning `cmd` with `["/c", command]` manually is wrong: Node escapes
 * embedded quotes with backslashes, which cmd.exe does not understand, so
 * commands such as `node "C:\Program Files\x\build.js"` break.
 */
export function spawnShell(
  command: string,
  options: ShellOptions = {}
): ChildProcess {
  return spawn(command, { ...jsonSafeStdio(options), shell: true });
}

/**
 * Terminate a child process together with everything it spawned.
 *
 * On Windows the child of `spawnShell()` is `cmd.exe`, and terminating it
 * leaves the command it started running, so the tree is killed through
 * `taskkill /t`. On POSIX only the shell gets SIGTERM, so a command the shell
 * forked, which dash does even for a simple command, keeps running.
 */
export function killProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (process.platform === "win32" && pid !== undefined) {
    const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
    });
    killer.on("error", () => {});
    return;
  }
  child.kill("SIGTERM");
}

/** Quote one argument for a cmd.exe command line. */
export function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replaceAll('"', '""')}"`;
}

/**
 * Run an executable with an argument list (no user command line).
 *
 * POSIX: spawned directly, no shell. Windows: package managers are `.cmd`
 * shims, which Node only runs through a shell, and passing an args array with
 * `shell: true` concatenates the args unescaped (and triggers DEP0190). Build
 * one properly quoted command line instead.
 */
export function spawnCommand(
  executable: string,
  args: readonly string[],
  options: ShellOptions = {},
  platform: NodeJS.Platform = process.platform
): ChildProcess {
  if (platform === "win32") {
    return spawnShell([executable, ...args].map(quoteWindowsArg).join(" "), options);
  }
  return spawn(executable, args, jsonSafeStdio(options));
}
