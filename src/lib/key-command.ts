import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { homedir } from "node:os";

export const KEY_COMMAND_TIMEOUT_MS = 10_000;
/** Far above any key; a command that prints more is misconfigured and is stopped. */
export const KEY_COMMAND_OUTPUT_LIMIT = 16 * 1024;

export type KeyResult = { readonly ok: true; readonly key: string } | { readonly ok: false; readonly reason: string };

export interface KeyCommandOptions {
  /** Defaults to the user's home directory: the setting is global, so it must not depend on the project. */
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * Runs `jev.apiKeyCommand` and returns its trimmed stdout as the key. A failure carries a short reason that
 * reads correctly after "The decision model". The reason never contains what the command printed, and
 * nothing here logs.
 */
export function runKeyCommand(command: string, options: KeyCommandOptions = {}): Promise<KeyResult> {
  const cwd = options.cwd ?? homedir();
  const timeoutMs = options.timeoutMs ?? KEY_COMMAND_TIMEOUT_MS;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    // The shell leads its own process group, so the timeout reaches everything it started.
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      // spawn throws for a command it cannot accept, such as one containing a NUL byte; that is a failed run, and the reason must not echo the command's text.
      resolve({ ok: false, reason: "has no key: jev.apiKeyCommand could not be started" });
      return;
    }
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone, or the platform has no process groups; fall back to the shell itself.
        child.kill("SIGKILL");
      }
    };
    const finish = (result: KeyResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const fail = (what: string) => finish({ ok: false, reason: `has no key: jev.apiKeyCommand ${what}` });
    const timer = setTimeout(() => {
      killGroup();
      fail("timed out");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > KEY_COMMAND_OUTPUT_LIMIT) {
        killGroup();
        fail("printed too much");
        return;
      }
      chunks.push(chunk);
    });
    // stderr is drained so a chatty command cannot block on a full pipe, but it is never read.
    child.stderr.on("data", () => {});
    child.on("error", () => fail("could not be started"));
    child.on("close", (code, signal) => {
      if (code !== 0) {
        fail(code === null ? `was stopped by ${signal ?? "a signal"}` : `exited with status ${code}`);
        return;
      }
      const key = Buffer.concat(chunks).toString("utf8").trim();
      if (key === "") fail("printed nothing");
      else if (/[\r\n]/.test(key)) fail("printed more than one line");
      else finish({ ok: true, key });
    });
  });
}
