import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_COMMAND_OUTPUT_LIMIT, KEY_COMMAND_TIMEOUT_MS, runKeyCommand } from "../../src/lib/key-command.js";

const cwd = tmpdir();

test("a command's trimmed stdout is the key", async () => {
  expect(await runKeyCommand(`printf '  s3cret\\n'`, { cwd })).toEqual({ ok: true, key: "s3cret" });
});

test("stderr is not part of the key", async () => {
  expect(await runKeyCommand(`printf 'oops' >&2; printf 'the-key'`, { cwd })).toEqual({ ok: true, key: "the-key" });
});

test("a non-zero exit is a failure, and the output stays out of the reason", async () => {
  const result = await runKeyCommand(`printf 'leaked-secret'; printf 'leaked-error' >&2; exit 3`, { cwd });
  expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand exited with status 3" });
});

test("empty or blank stdout is a failure", async () => {
  expect(await runKeyCommand(`printf '  \\n'`, { cwd })).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand printed nothing" });
  expect(await runKeyCommand(`printf 'only stderr' >&2`, { cwd })).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand printed nothing" });
});

test("output with a line break inside is a failure, and is not echoed", async () => {
  const result = await runKeyCommand(`printf 'line-one\\nline-two\\n'`, { cwd });
  expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand printed more than one line" });
});

test("a hanging command is killed at the timeout", async () => {
  const started = Date.now();
  const result = await runKeyCommand(`printf 'late'; while :; do :; done`, { cwd, timeoutMs: 200 });
  expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand timed out" });
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("a process that cannot be started is a failure", async () => {
  const result = await runKeyCommand("printf x", { cwd: "/nonexistent-foreman-directory" });
  expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand could not be started" });
});

test("the command runs in the given directory", async () => {
  const result = await runKeyCommand("pwd -P", { cwd });
  expect(result).toEqual({ ok: true, key: realpathSync(cwd) });
});

test("a command that prints more than the limit is stopped, and its output is not in the reason", async () => {
  const started = Date.now();
  const result = await runKeyCommand(`while :; do printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; done`, { cwd });
  expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand printed too much" });
  expect(KEY_COMMAND_OUTPUT_LIMIT).toBe(16_384);
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("the timeout defaults to ten seconds", () => {
  expect(KEY_COMMAND_TIMEOUT_MS).toBe(10_000);
});

test("without a cwd the command runs in the home directory", async () => {
  expect(await runKeyCommand("pwd -P")).toEqual({ ok: true, key: realpathSync(homedir()) });
});

test("a command containing a NUL byte is a failure to start, not a rejection", async () => {
  const result = await runKeyCommand("printf a\0b", { cwd });
  expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand could not be started" });
});

test("a command that reads stdin gets no input and fails instead of hanging", async () => {
  const result = await runKeyCommand(`read -r line; printf '%s' "$line"`, { cwd, timeoutMs: 3_000 });
  expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand printed nothing" });
});

test("the command sees the process environment", async () => {
  const name = "FOREMAN_TEST_KEY_COMMAND_VAR";
  const saved = process.env[name];
  process.env[name] = "from-env";
  try {
    expect(await runKeyCommand(`printf '%s' "$${name}"`, { cwd })).toEqual({ ok: true, key: "from-env" });
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
});

test("a timeout kills the whole process group, including a child started in the background", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-key-"));
  const pidFile = join(dir, "pid");
  let pid: number | undefined;
  try {
    const result = await runKeyCommand(`sleep 30 & printf '%s' "$!" > '${pidFile}'; wait`, { cwd, timeoutMs: 500 });
    expect(result).toEqual({ ok: false, reason: "has no key: jev.apiKeyCommand timed out" });
    expect(existsSync(pidFile)).toBe(true);
    pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isInteger(pid) && pid > 1).toBe(true);
    const alive = () => {
      try {
        process.kill(pid as number, 0);
        return true;
      } catch {
        // Signal 0 only probes; it throws once the process no longer exists.
        return false;
      }
    };
    for (let waited = 0; waited < 2_000 && alive(); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive()).toBe(false);
  } finally {
    if (pid !== undefined) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone, which is the expected outcome.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
