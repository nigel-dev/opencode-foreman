// Proves model fallback end to end: a real opencode server with this checkout's plugin, talking to a fake provider.
// Usage: bun run e2e:fallback   (needs opencode 2.4 on PATH; everything it writes stays under .e2e/fallback)
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { always, failFirst, startFakeProvider, type FakeProvider, type RecordedRequest } from "./fake-provider.js";

const ROOT = resolve(import.meta.dir, "../..");
const WORK = join(ROOT, ".e2e", "fallback");
const HOME = join(WORK, "home");
const PROJECT = join(WORK, "project");
// The run's only config directory. Project config is switched off, because opencode otherwise also reads every
// ancestor directory's .opencode/ up to the filesystem root, which here includes the user's home.
const CONFIG = join(HOME, ".config", "opencode");
const DECISIONS = join(HOME, ".local", "share", "opencode", "foreman", "decisions.jsonl");
const COOLDOWN_MS = 20_000;
const CAP_CHAIN = 20;
const PASSWORD = randomBytes(18).toString("base64url");

interface Row {
  readonly scenario: string;
  readonly check: string;
  readonly ok: boolean;
  readonly detail: string;
}
const rows: Row[] = [];
const notes: string[] = [];

function check(scenario: string, label: string, ok: boolean, detail = ""): void {
  rows.push({ scenario, check: label, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${scenario} | ${label}${detail ? `: ${detail}` : ""}`);
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const describe = (requests: readonly RecordedRequest[]) =>
  requests.map((request) => `${request.model}${request.variant ? `#${request.variant}` : ""}:${request.status}`).join(" ") || "none";

// ---- setup --------------------------------------------------------------------------------------

function build(): void {
  const result = spawnSync("bun", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
  if (result.status !== 0) throw new Error("bun run build failed");
}

function writeProject(fake: FakeProvider): void {
  rmSync(WORK, { recursive: true, force: true });
  for (const dir of [PROJECT, CONFIG, join(WORK, "tmp")]) mkdirSync(dir, { recursive: true });
  const plain = (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, {}]));
  const capModels = Array.from({ length: CAP_CHAIN }, (_, index) => `c${index + 1}`);
  // Every variant adds a body field, so the fake can tell which variant a request carried.
  const variants = (...ids: string[]) => ids.map((id) => ({ id, body: { fake_variant: id } }));
  const opencode = {
    $schema: "https://opencode.ai/config.json",
    plugins: [ROOT],
    providers: {
      fake: {
        name: "Fake",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: fake.url, apiKey: "fake-key" },
        models: {
          primary: { variants: variants("high") },
          fb1: { variants: variants("max", "low") },
          ...plain(["fb2", "walk", "w1", "w2", "limited", "fb3", "sub", "subfb", "tq", "tqfb", "cap", "lim", "limfb", ...capModels]),
        },
      },
    },
  };
  writeFileSync(join(CONFIG, "opencode.json"), `${JSON.stringify(opencode, null, 2)}\n`);
  const foreman = {
    fallback: {
      chains: {
        "fake/primary": ["fake/fb1#max", "fake/fb2"],
        "fake/walk": ["fake/w1", "fake/w2"],
        "fake/limited": ["fake/fb3"],
        "fake/sub": ["fake/subfb"],
        "fake/tq": ["fake/tqfb"],
        "fake/lim": ["fake/limfb"],
        "fake/cap": capModels.map((id) => `fake/${id}`),
      },
      cooldownMs: COOLDOWN_MS,
    },
  };
  writeFileSync(join(CONFIG, "foreman.jsonc"), `${JSON.stringify(foreman, null, 2)}\n`);
}

/** Only what the server needs, with every user-level location pointed into the throwaway directory. */
function isolatedEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME,
    XDG_CONFIG_HOME: join(HOME, ".config"),
    XDG_DATA_HOME: join(HOME, ".local", "share"),
    XDG_STATE_HOME: join(HOME, ".local", "state"),
    XDG_CACHE_HOME: join(HOME, ".cache"),
    OPENCODE_CONFIG_DIR: CONFIG,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    TMPDIR: join(WORK, "tmp"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_SERVER_PASSWORD: PASSWORD,
  };
}

async function startServer(): Promise<{ child: ChildProcess; url: string }> {
  // Its own process group, so the server and anything it starts are stopped together.
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: PROJECT, env: isolatedEnv(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const url = await new Promise<string>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`opencode serve did not start:\n${output}`)), 30_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      writeFileSync(join(WORK, "serve.log"), output);
      const match = /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match?.[1]) {
        clearTimeout(timer);
        done(match[1]);
      }
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("exit", (code) => fail(new Error(`opencode serve exited with ${code}:\n${output}`)));
  });
  return { child, url };
}

async function stopServer(child: ChildProcess | undefined): Promise<void> {
  if (!child?.pid || child.exitCode !== null) return;
  const group = -child.pid;
  try {
    process.kill(group, "SIGTERM");
  } catch {
    // Already gone: the group has no processes left to signal.
    return;
  }
  for (let waited = 0; waited < 5_000 && child.exitCode === null; waited += 100) await sleep(100);
  try {
    if (child.exitCode === null) process.kill(group, "SIGKILL");
  } catch {
    // It exited between the check and the signal.
  }
}

// ---- opencode API -------------------------------------------------------------------------------

interface Model {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}
interface Message {
  readonly id: string;
  readonly type: string;
  readonly model?: Model;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly outcome?: string;
  readonly error?: { readonly type?: string; readonly message?: string };
}
interface Turn {
  readonly reply: string;
  readonly answeredBy: Model | undefined;
  readonly outcome: string;
  readonly error: string;
  readonly requests: RecordedRequest[];
}

function client(url: string, fake: FakeProvider) {
  const authorization = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;
  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text()}`);
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  const messages = async (sessionID: string) => (await api<{ data: Message[] }>("GET", `/api/session/${sessionID}/message?order=desc&limit=200`)).data.reverse();

  /** Resolves once an idle marker follows the message with `afterID`. */
  async function idleAfter(sessionID: string, afterID: string, timeoutMs = 90_000): Promise<Message[]> {
    for (let waited = 0; waited < timeoutMs; waited += 100) {
      const list = await messages(sessionID);
      const start = list.findIndex((message) => message.id === afterID);
      const tail = start === -1 ? [] : list.slice(start + 1);
      if (tail.some((message) => message.type === "idle")) return tail;
      await sleep(100);
    }
    throw new Error(`session ${sessionID} did not go idle`);
  }

  return {
    api,
    messages,
    async create(model: Model, title?: string): Promise<string> {
      const created = await api<{ data: { id: string } }>("POST", "/api/session", { location: { directory: PROJECT }, model, ...(title ? { title } : {}) });
      return created.data.id;
    },
    async session(sessionID: string): Promise<{ model: Model; title?: string }> {
      return (await api<{ data: { model: Model; title?: string } }>("GET", `/api/session/${sessionID}`)).data;
    },
    async turn(sessionID: string, text: string): Promise<Turn> {
      const before = fake.requests.length;
      const sent = await api<{ data: { id: string } }>("POST", `/api/session/${sessionID}/prompt`, { text });
      const tail = await idleAfter(sessionID, sent.data.id);
      const assistant = tail.filter((message) => message.type === "assistant");
      const last = assistant.at(-1);
      const idle = tail.find((message) => message.type === "idle");
      const reply = assistant.flatMap((message) => message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
      return {
        reply,
        answeredBy: last?.model,
        outcome: idle?.outcome ?? "?",
        error: idle?.error?.message ?? last?.error?.message ?? "",
        requests: fake.requests.slice(before).filter((request) => request.sessionID === sessionID),
      };
    },
    async compact(sessionID: string): Promise<RecordedRequest[]> {
      const before = fake.requests.length;
      await api("POST", `/api/session/${sessionID}/compact`, {});
      for (let waited = 0; waited < 30_000; waited += 100) {
        const done = fake.requests.slice(before).some((request) => request.kind === "compaction" && request.status === 200);
        if (done) break;
        await sleep(100);
      }
      await api("POST", `/api/experimental/session/${sessionID}/wait`);
      return fake.requests.slice(before).filter((request) => request.sessionID === sessionID);
    },
  };
}

function decisions(sessionID: string): Array<{ action: string; reason: string; detail?: string }> {
  if (!existsSync(DECISIONS)) return [];
  return readFileSync(DECISIONS, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { sessionID: string; gate: string; action: string; reason: string; detail?: string })
    .filter((entry) => entry.sessionID === sessionID && entry.gate === "fallback");
}

/** The decision log is appended asynchronously; give the last write a moment to land. */
async function settledDecisions(sessionID: string, count: number) {
  for (let waited = 0; waited < 2_000 && decisions(sessionID).length < count; waited += 50) await sleep(50);
  return decisions(sessionID);
}

const main = (requests: readonly RecordedRequest[]) => requests.filter((request) => request.kind === "main");

// ---- scenarios ----------------------------------------------------------------------------------

async function scenarios(api: ReturnType<typeof client>, fake: FakeProvider): Promise<void> {
  const where = `location[directory]=${encodeURIComponent(PROJECT)}`;
  const config = JSON.stringify(await api.api<unknown>("GET", `/api/config?${where}`));
  // The user's global config loads other plugins and providers; none of them may appear here.
  const foreign = ["litellm", "langfuse", "meridian", "mission-control", "ollama", `"${resolve(ROOT, "..", "opencode-foreman")}"`].filter((name) => name !== `"${ROOT}"`).filter((name) => config.includes(name));
  check("isolation", "resolved config has this checkout's plugin and nothing from the user's global config", config.includes(`"${ROOT}"`) && foreign.length === 0, foreign.length > 0 ? `found ${foreign.join(", ")}` : "plugins and providers are the project's only");

  const primary = { providerID: "fake", id: "primary", variant: "high" };
  fake.script("primary", always({ type: "quota" }));

  // a. The selected model is out of quota: the request is retried on the first fallback with its pinned variant.
  const a = await api.create(primary, "scenario a");
  const turnA = await api.turn(a, "turn one");
  check("a primary exhausted", "primary 429, then fb1#max serves the same request", describe(main(turnA.requests)) === "primary#high:429 fb1#max:200", describe(main(turnA.requests)));
  check("a primary exhausted", "reply comes from fb1", turnA.reply === "served-by:fb1", turnA.reply);
  check("a primary exhausted", "the stored reply records fb1 as the model", turnA.answeredBy?.id === "fb1", JSON.stringify(turnA.answeredBy));
  const selected = (await api.session(a)).model;
  check("a primary exhausted", "the session's selected model is still primary#high", selected.id === "primary" && selected.variant === "high", JSON.stringify(selected));
  check("a primary exhausted", "no title request for a titled session", turnA.requests.every((request) => request.kind !== "title"), describe(turnA.requests.filter((request) => request.kind === "title")));
  const logA = await settledDecisions(a, 2);
  check("a primary exhausted", "decision log: retry, then fallback", logA.map((entry) => entry.action).join(",") === "retry,fallback", logA.map((entry) => `${entry.action}(${entry.detail})`).join(" "));

  // b. The next turn goes straight to the fallback.
  const turnB = await api.turn(a, "turn two");
  check("b next turn", "only fb1#max is called", describe(main(turnB.requests)) === "fb1#max:200", describe(main(turnB.requests)));
  check("b next turn", "reply comes from fb1", turnB.reply === "served-by:fb1", turnB.reply);

  // h. A title request while primary is out of quota.
  const h = await api.create(primary);
  const turnH = await api.turn(h, "title probe");
  await api.api("POST", `/api/experimental/session/${h}/wait`);
  await sleep(500);
  const titles = fake.requests.filter((request) => request.sessionID === h && request.kind === "title");
  check("h title (primary exhausted)", "the title request skips primary and goes to fb1#max", describe(titles) === "fb1#max:200", describe(titles));
  check("h title (primary exhausted)", "the main request goes to fb1#max", describe(main(turnH.requests)) === "fb1#max:200", describe(main(turnH.requests)));
  notes.push(`title (primary exhausted): ${describe(titles)}; session title ${JSON.stringify((await api.session(h)).title)}`);

  // h. A compaction request while primary is out of quota.
  const compaction = (await api.compact(a)).filter((request) => request.kind === "compaction");
  check(
    "h compaction (primary exhausted)",
    "every compaction request skips primary and goes to fb1#max",
    compaction.length > 0 && compaction.every((request) => request.model === "fb1" && request.variant === "max" && request.status === 200),
    describe(compaction),
  );
  notes.push(`compaction (primary exhausted): ${compaction.length} requests, ${describe(compaction)}`);

  // c. The fallback runs out too: the request moves on to fb2 without the requested variant.
  fake.script("fb1", always({ type: "quota" }));
  const turnC = await api.turn(a, "turn three");
  check("c fb1 exhausted", "fb1#max 429, then fb2 (no variant) serves it; primary is not called", describe(main(turnC.requests)) === "fb1#max:429 fb2:200", describe(main(turnC.requests)));
  check("c fb1 exhausted", "reply comes from fb2", turnC.reply === "served-by:fb2", turnC.reply);
  const logC = await settledDecisions(a, 4);
  check("c fb1 exhausted", "decision log continues the primary's chain", logC.slice(2).map((entry) => `${entry.action}(${entry.detail})`).join(" ") === "retry(fake/fb1 → fake/fb2) fallback(fake/primary → fake/fb2)", logC.slice(2).map((entry) => `${entry.action}(${entry.detail})`).join(" "));

  // c. One request walking two fallbacks: attempt 3 goes to the second fallback.
  fake.script("walk", always({ type: "quota" }));
  fake.script("w1", always({ type: "quota" }));
  const walk = await api.create({ providerID: "fake", id: "walk" }, "scenario c walk");
  const turnWalk = await api.turn(walk, "walk the chain");
  check("c one request, two fallbacks", "walk 429, w1 429, w2 200 within one request", describe(main(turnWalk.requests)) === "walk:429 w1:429 w2:200", describe(main(turnWalk.requests)));
  check("c one request, two fallbacks", "reply comes from w2", turnWalk.reply === "served-by:w2", turnWalk.reply);

  // d. Every model in the chain is out of quota: opencode reports the error, with no loop.
  fake.script("fb2", always({ type: "quota" }));
  const turnD = await api.turn(a, "turn four");
  check("d all exhausted", "one call to fb2, then the turn fails", describe(main(turnD.requests)) === "fb2:429" && turnD.outcome === "failed", `${describe(main(turnD.requests))}, outcome ${turnD.outcome}, error ${JSON.stringify(turnD.error)}`);
  const logD = await settledDecisions(a, 5);
  check("d all exhausted", "decision log: exhausted", logD.at(-1)?.action === "exhausted", logD.at(-1) ? `${logD.at(-1)?.action}(${logD.at(-1)?.detail})` : "none");
  const turnD2 = await api.turn(a, "turn five");
  const markedPrimaryAt = Date.now();
  check("d all exhausted", "next turn: one call to the selected primary#high, no retry", describe(main(turnD2.requests)) === "primary#high:429" && turnD2.outcome === "failed", `${describe(main(turnD2.requests))}, outcome ${turnD2.outcome}`);
  notes.push(`all exhausted: ${main(turnD.requests).length} call then failed ("${turnD.error}"); next turn ${main(turnD2.requests).length} call then failed`);

  // f. A rate limit with retry-after is left to opencode's own backoff.
  fake.script("limited", failFirst(2, { type: "rate-limit", retryAfterSeconds: 1 }));
  const f = await api.create({ providerID: "fake", id: "limited" }, "scenario f");
  const turnF = await api.turn(f, "rate limited");
  const limited = main(turnF.requests);
  const gaps = limited.slice(1).map((request, index) => request.time - (limited[index]?.time ?? request.time));
  check("f rate limit + retry-after", "limited 429, 429, 200; fb3 never called", describe(limited) === "limited:429 limited:429 limited:200", describe(limited));
  check("f rate limit + retry-after", "opencode waited at least retry-after between attempts", gaps.length === 2 && gaps.every((gap) => gap >= 900), `gaps ${gaps.join(", ")} ms`);
  check("f rate limit + retry-after", "reply comes from limited", turnF.reply === "served-by:limited", turnF.reply);
  check("f rate limit + retry-after", "no fallback decision", (await settledDecisions(f, 0)).length === 0, JSON.stringify(decisions(f)));

  // g. A subagent child session falls back too.
  fake.script("sub", (request) => {
    if (request.kind === "child") return { type: "quota" };
    if (request.kind === "main" && !request.hasToolResult && request.firstUserText.includes("spawn")) {
      return { type: "tool", name: "subagent", args: { agent: "explore", description: "e2e child", prompt: "child task: reply with anything" } };
    }
    return { type: "ok" };
  });
  const g = await api.create({ providerID: "fake", id: "sub" }, "scenario g");
  await api.turn(g, "spawn a child");
  let children: RecordedRequest[] = [];
  for (let waited = 0; waited < 30_000; waited += 100) {
    children = fake.requests.filter((request) => request.parentSessionID === g && request.kind === "child");
    if (children.some((request) => request.status === 200)) break;
    await sleep(100);
  }
  check("g subagent child", "child: sub 429, then subfb serves it", describe(children) === "sub:429 subfb:200", describe(children));
  const childID = children[0]?.sessionID;
  const logG = childID ? await settledDecisions(childID, 2) : [];
  check("g subagent child", "decision log for the child session: retry, fallback", logG.map((entry) => entry.action).join(",") === "retry,fallback", `${childID ?? "no child"}: ${logG.map((entry) => entry.action).join(",")}`);
  if (childID) await api.api("POST", `/api/experimental/session/${childID}/wait`);
  await api.api("POST", `/api/experimental/session/${g}/wait`);

  // h. A title request on a model that runs out of quota during it, alongside the first turn.
  fake.script("tq", always({ type: "quota" }));
  const tq = await api.create({ providerID: "fake", id: "tq" });
  const turnTq = await api.turn(tq, "title races the turn");
  await api.api("POST", `/api/experimental/session/${tq}/wait`);
  await sleep(500);
  const tqTitles = fake.requests.filter((request) => request.sessionID === tq && request.kind === "title");
  check("h title (quota during turn)", "main request: tq 429, then tqfb serves it", main(turnTq.requests).at(-1)?.model === "tqfb" && turnTq.reply === "served-by:tqfb", describe(main(turnTq.requests)));
  // opencode does not pass a failed title request through the retry hook, so the gate never sees it.
  const tqLog = await settledDecisions(tq, 2);
  check("h title (quota during turn)", "the title request is made once and not retried by opencode", describe(tqTitles) === "tq:429", describe(tqTitles));
  check("h title (quota during turn)", "only the main request reached the retry hook", tqLog.filter((entry) => entry.action === "retry").length === 1, tqLog.map((entry) => `${entry.action}(${entry.detail})`).join(" "));
  notes.push(`title (quota during the first turn): title ${describe(tqTitles)} with no retry, main ${describe(main(turnTq.requests))}; session title ${JSON.stringify((await api.session(tq)).title)}`);

  // i. A subscription limit that arrives as an HTTP 500 with the limit text falls back within one request.
  fake.script("lim", always({ type: "limit-500" }));
  const lim = await api.create({ providerID: "fake", id: "lim" }, "scenario i");
  const turnLim = await api.turn(lim, "limit as a server error");
  check("i limit as 500", "lim 500, then limfb serves the same request", describe(main(turnLim.requests)) === "lim:500 limfb:200", describe(main(turnLim.requests)));
  check("i limit as 500", "reply comes from limfb", turnLim.reply === "served-by:limfb", turnLim.reply);
  const logLim = await settledDecisions(lim, 2);
  check("i limit as 500", "decision log: retry, then fallback", logLim.map((entry) => entry.action).join(",") === "retry,fallback", logLim.map((entry) => `${entry.action}(${entry.reason}: ${entry.detail})`).join(" "));
  notes.push(`limit as 500: opencode classified it as "${logLim[0]?.reason ?? "?"}" (error type and status)`);

  // Retry cap: an always-429 chain longer than opencode's limit.
  fake.script("cap", always({ type: "quota" }));
  for (let index = 1; index <= CAP_CHAIN; index++) fake.script(`c${index}`, always({ type: "quota" }));
  const cap = await api.create({ providerID: "fake", id: "cap" }, "retry cap");
  const turnCap = await api.turn(cap, "find the cap");
  const capCalls = main(turnCap.requests);
  check("retry cap", "the request stops before the chain ends, and the turn fails", capCalls.length < CAP_CHAIN + 1 && turnCap.outcome === "failed", `${capCalls.length} calls (${capCalls.length - 1} retries), outcome ${turnCap.outcome}`);
  notes.push(`retry cap: ${capCalls.length} model calls in one request, so opencode allows ${capCalls.length - 1} retries`);
  // The last failure comes after opencode's retry budget is spent, so the hook is not told and that model is not marked.
  const turnCap2 = await api.turn(cap, "continue the chain");
  const next = main(turnCap2.requests).slice(0, 2).map((request) => request.model);
  const lastTried = `c${capCalls.length - 1}`;
  check("retry cap", `the next request resumes at ${lastTried}, the last model tried, then moves on`, next.join(",") === `${lastTried},c${capCalls.length}`, `first calls ${next.join(", ") || "none"}`);

  // Checked once sessions have run, because the plugin's agent transform applies when the location loads.
  const agents = JSON.stringify(await api.api<unknown>("GET", `/api/agent?${where}`));
  // The user's global foreman.jsonc assigns models to the bundled agents; the isolated run has no models section.
  check("isolation", "foreman read no global foreman.jsonc (bundled agents have no assigned model)", agents.includes('"orchestrator"') && !/claude|gpt-|litellm/.test(agents), agents.includes('"orchestrator"') ? "orchestrator registered, no tier models" : "orchestrator missing");

  // e. Once the cooldown is over the selected model is tried again.
  fake.script("primary", always({ type: "ok" }));
  const wait = markedPrimaryAt + COOLDOWN_MS + 1_000 - Date.now();
  if (wait > 0) await sleep(wait);
  const turnE = await api.turn(a, "turn six");
  check("e cooldown over", "primary#high is called again and serves it", describe(main(turnE.requests)) === "primary#high:200", describe(main(turnE.requests)));
  check("e cooldown over", "reply comes from primary", turnE.reply === "served-by:primary", turnE.reply);
}

// ---- run ----------------------------------------------------------------------------------------

let server: ChildProcess | undefined;
const fake = startFakeProvider();
const stop = async () => {
  await stopServer(server);
  fake.stop();
};
process.on("SIGINT", () => void stop().then(() => process.exit(130)));

let crashed: unknown;
try {
  build();
  writeProject(fake);
  const started = await startServer();
  server = started.child;
  console.log(`fake provider ${fake.url}; opencode ${started.url}; isolated home ${HOME}`);
  await scenarios(client(started.url, fake), fake);
} catch (error) {
  crashed = error;
} finally {
  await stop();
}

writeFileSync(join(WORK, "requests.json"), `${JSON.stringify(fake.requests, null, 2)}\n`);
const width = Math.max(...rows.map((row) => row.scenario.length), 8);
console.log(`\n${"RESULT".padEnd(6)}  ${"SCENARIO".padEnd(width)}  CHECK`);
for (const row of rows) console.log(`${(row.ok ? "pass" : "FAIL").padEnd(6)}  ${row.scenario.padEnd(width)}  ${row.check}`);
for (const note of notes) console.log(`note: ${note}`);
const failures = rows.filter((row) => !row.ok).length;
if (crashed) console.error(`\nAborted: ${crashed instanceof Error ? crashed.message : String(crashed)}`);
console.log(`\n${rows.length - failures}/${rows.length} passed${crashed ? ", run aborted" : ""}`);
process.exit(failures > 0 || crashed ? 1 : 0);
