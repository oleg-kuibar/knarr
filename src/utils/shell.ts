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
 * Terminate a child process together with everything it spawned. Resolves
 * once the signals are sent and never rejects.
 *
 * Terminating only the shell that `spawnShell()` starts leaves the command it
 * forked running: `cmd.exe` always forks, and dash does even for a simple
 * command. Windows kills the tree through `taskkill /t`. POSIX reads the
 * process table with `ps` before signalling, because a descendant whose shell
 * has exited is reparented and can no longer be found; without `ps` only the
 * shell is terminated.
 */
export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    await readOutput("taskkill", ["/pid", String(pid), "/t", "/f"]);
    return;
  }
  const processTable = await readOutput("ps", ["-A", "-o", "pid=", "-o", "ppid="]);
  child.kill("SIGTERM");
  for (const target of descendantPids(pid, processTable)) {
    sendTerminate(target);
  }
}

function readOutput(executable: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let reader: ChildProcess;
    try {
      reader = spawn(executable, args, { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve("");
      return;
    }
    reader.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    reader.on("error", () => resolve(""));
    reader.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export function descendantPids(root: number, processTable: string): number[] {
  const children = new Map<number, number[]>();
  for (const line of processTable.split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || parent === undefined || !Number.isInteger(pid) || !Number.isInteger(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const found: number[] = [];
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const pid of children.get(next) ?? []) {
      if (pid === root || found.includes(pid)) continue;
      found.push(pid);
      pending.push(pid);
    }
  }
  return found;
}

function sendTerminate(pid: number): boolean {
  try {
    return process.kill(pid, "SIGTERM");
  } catch {
    return false;
  }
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
