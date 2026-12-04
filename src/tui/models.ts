import type { AgentModelInfo, FallbackChainStatus, FallbackStatus, ModelsStatus } from "../rpc.js";
import type { AgentModel } from "./format.js";

/** The sidebar's text width in OpenCode 2.4, used until the panel has been laid out and measured. */
export const SIDEBAR_WIDTH = 37;

/** One agent and the model it will run with. */
export interface AgentRow {
  readonly id: string;
  readonly group: "primary" | "subagent";
  readonly tier?: string;
  /** `provider/model#variant`; absent when the agent inherits OpenCode's default or the session's model. */
  readonly model?: string;
  /** `config` is a model set outside Foreman, such as in OpenCode's own config. */
  readonly source: AgentModelInfo["source"] | "config";
  /** Hidden agents, such as the `build` alias and OpenCode's title agent, stay out of the lists. */
  readonly hidden: boolean;
  readonly aliasOf?: string;
}

function formatRef(model: NonNullable<AgentModel["model"]>): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

/**
 * The agents to show, primaries first, each group in roster order with other agents after it.
 * OpenCode's own agent list says what will actually run, so it decides which agents exist and their
 * models; Foreman's status adds the tier and where the model came from. Before that list has loaded,
 * the agents are the ones Foreman knows about.
 */
export function agentRows(models: ModelsStatus, live: readonly AgentModel[] | undefined): AgentRow[] {
  const known = new Map(models.agents.map((agent, index) => [agent.id, { agent, index }]));
  const build = (id: string, mode: string | undefined, model: string | undefined, hidden: boolean): AgentRow => {
    const mine = known.get(id)?.agent;
    return {
      id,
      // Without a mode the agent is one Foreman only assigns a model to, which in practice is a subagent.
      group: mode === "primary" || mode === "all" ? "primary" : "subagent",
      ...(mine?.tier ? { tier: mine.tier } : {}),
      ...(model ? { model } : {}),
      source: !model ? "inherited" : mine?.model === model ? mine.source : "config",
      hidden,
      ...(mine?.aliasOf ? { aliasOf: mine.aliasOf } : {}),
    };
  };
  const rows = live
    ? live.map((agent) => build(agent.id, agent.mode, agent.model ? formatRef(agent.model) : undefined, agent.hidden === true))
    : models.agents.map((agent) => build(agent.id, agent.mode, agent.model, agent.aliasOf !== undefined));
  const rank = (row: AgentRow) => (row.group === "primary" ? 0 : 1);
  const order = (row: AgentRow) => known.get(row.id)?.index ?? models.agents.length;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row) - rank(b.row) || order(a.row) - order(b.row) || a.index - b.index)
    .map(({ row }) => row);
}

/** `provider/model` without the variant, which is what quota is counted against. */
export function modelBase(ref: string): string {
  const hash = ref.indexOf("#");
  return hash === -1 ? ref : ref.slice(0, hash);
}

/**
 * Short names for the models shown together: the last part of each `provider/model`, lengthened by the
 * parts before it only as far as it takes to tell it from the others. So `litellm/chatgpt/gpt-6.1-sol`
 * reads `gpt-6.1-sol`, and the provider appears only when two providers serve a model of the same name.
 * The variant is always kept.
 */
export function modelLabels(refs: Iterable<string>): (ref: string) => string {
  const bases = [...new Set([...refs].map(modelBase))];
  const short = new Map<string, string>();
  for (const base of bases) {
    const parts = base.split("/");
    for (let count = 1; count <= parts.length; count++) {
      const tail = parts.slice(-count).join("/");
      if (bases.some((other) => other !== base && (other === tail || other.endsWith(`/${tail}`)))) continue;
      short.set(base, tail);
      break;
    }
  }
  return (ref) => {
    const base = modelBase(ref);
    return `${short.get(base) ?? base}${ref.slice(base.length)}`;
  };
}

/** `45s`, `12m`, `1h 5m`. Rounded up, so it never reads as over while the model is still passed over. */
export function countdown(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)}h${rest ? ` ${rest}m` : ""}`;
}

/**
 * How long until `model` is tried again, or undefined while it has quota. The server sends when each
 * cooldown ends, so an entry that has run out since the status was read stops counting here.
 */
function remaining(fallback: FallbackStatus, model: string, now: number): number | undefined {
  const base = modelBase(model);
  const entry = fallback.exhausted.find((item) => item.model === base && item.until > now);
  return entry ? entry.until - now : undefined;
}

export interface ChainModel {
  readonly model: string;
  /** Set while the model is out of quota. */
  readonly remainingMs?: number;
  /** The model a request for the chain's primary goes to at `now`; none when the whole chain is out. */
  readonly serving: boolean;
}

/** A chain's models in the order they are tried, as they stand at `now`. */
export function liveChain(chain: FallbackChainStatus, fallback: FallbackStatus, now: number): ChainModel[] {
  let served = false;
  return [chain.primary, ...chain.fallbacks].map((model) => {
    const wait = remaining(fallback, model, now);
    const serving = !served && wait === undefined;
    if (serving) served = true;
    return { model, ...(wait !== undefined ? { remainingMs: wait } : {}), serving };
  });
}

export type Serving =
  | { readonly state: "ok" }
  /** Out of quota for `remainingMs`; `model` stands in. */
  | { readonly state: "fallback"; readonly model: string; readonly remainingMs: number }
  /** Out of quota with nothing standing in: on no chain, or the whole chain is out. `remainingMs` is until the first model is back. */
  | { readonly state: "out"; readonly remainingMs: number };

/** What a request for `model` gets at `now`. */
export function servingFor(model: string | undefined, fallback: FallbackStatus, now: number): Serving {
  const own = model === undefined ? undefined : remaining(fallback, model, now);
  if (model === undefined || own === undefined) return { state: "ok" };
  const chain = fallback.chains.find((item) => item.primary === modelBase(model));
  const live = chain ? liveChain(chain, fallback, now) : [];
  const standIn = live.find((item) => item.serving);
  if (standIn) return { state: "fallback", model: standIn.model, remainingMs: own };
  return { state: "out", remainingMs: Math.min(own, ...live.flatMap((item) => item.remainingMs ?? [])) };
}

export type LineTone = "normal" | "muted" | "warning";

/** One sidebar line: a name on the left, a value flush right, and a note between them when there is room. */
export interface PanelLine {
  readonly name: string;
  readonly nameTone: LineTone;
  /** Starts with its own space; empty when it did not fit. */
  readonly note: string;
  readonly noteTone: LineTone;
  /** The spaces that push the value to the right edge. */
  readonly gap: string;
  readonly value: string;
  readonly valueTone: LineTone;
}

interface LineParts {
  readonly name: string;
  readonly nameTone?: LineTone;
  readonly note?: string;
  readonly noteTone?: LineTone;
  readonly value?: string;
  readonly valueTone?: LineTone;
}

/**
 * Fits a line into `width` columns. The value is never cut, because the end of a model name carries the
 * variant. The note is the first thing to go, and goes whole. Then the name is cut short with an ellipsis.
 */
export function fitLine(width: number, parts: LineParts): PanelLine {
  const value = parts.value ?? "";
  const room = value ? width - value.length - 1 : width;
  const cut = parts.name.length > room;
  const name = cut && room > 1 ? `${parts.name.slice(0, room - 1)}…` : parts.name;
  const note = !cut && parts.note && name.length + 1 + parts.note.length <= room ? ` ${parts.note}` : "";
  return {
    name,
    nameTone: parts.nameTone ?? "normal",
    note,
    noteTone: parts.noteTone ?? "muted",
    gap: value ? " ".repeat(Math.max(1, width - name.length - note.length - value.length)) : "",
    value,
    valueTone: parts.valueTone ?? "normal",
  };
}

export interface ModelsPanel {
  readonly primary: readonly PanelLine[];
  readonly subagents: readonly PanelLine[];
  /** One line for each model of each chain; empty when no chains are configured. */
  readonly fallback: readonly PanelLine[];
}

function shownModels(rows: readonly AgentRow[], fallback: FallbackStatus): string[] {
  return [...rows.flatMap((row) => row.model ?? []), ...fallback.chains.flatMap((chain) => [chain.primary, ...chain.fallbacks])];
}

/** Everything the sidebar's Models section shows, laid out for `width` columns as things stand at `now`. */
export function modelsPanel(models: ModelsStatus, live: readonly AgentModel[] | undefined, now: number, width: number = SIDEBAR_WIDTH): ModelsPanel {
  const { fallback } = models;
  const rows = agentRows(models, live).filter((row) => !row.hidden);
  const label = modelLabels(shownModels(rows, fallback));
  const agentLine = (row: AgentRow): PanelLine => {
    const tier = row.tier ?? "";
    if (!row.model) return fitLine(width, { name: row.id, note: tier, value: "inherited", valueTone: "muted" });
    const serving = servingFor(row.model, fallback, now);
    // The stand-in replaces the model: what is out and for how long is in the Fallback lines below.
    if (serving.state === "fallback") return fitLine(width, { name: row.id, note: tier, value: `→ ${label(serving.model)}`, valueTone: "warning" });
    if (serving.state === "out") return fitLine(width, { name: row.id, note: "no quota", noteTone: "warning", value: label(row.model), valueTone: "warning" });
    return fitLine(width, { name: row.id, note: tier, value: label(row.model) });
  };
  const chainLine = (item: ChainModel, index: number): PanelLine => {
    const name = `${index === 0 ? "" : "→ "}${label(item.model)}`;
    if (item.remainingMs !== undefined) return fitLine(width, { name, nameTone: "warning", value: `out ${countdown(item.remainingMs)}`, valueTone: "warning" });
    if (item.serving) return fitLine(width, { name, value: "serving", valueTone: "muted" });
    return fitLine(width, { name, nameTone: "muted" });
  };
  return {
    primary: rows.filter((row) => row.group === "primary").map(agentLine),
    subagents: rows.filter((row) => row.group === "subagent").map(agentLine),
    fallback: fallback.chains.flatMap((chain) => liveChain(chain, fallback, now).map(chainLine)),
  };
}

/** Where a row's model comes from, as the heading its agents are listed under in the dialog. */
function origin(row: AgentRow): string {
  switch (row.source) {
    case "tier":
      return row.tier ?? "tier";
    case "override":
      return "override";
    case "config":
      return "outside Foreman";
    case "inherited":
      return row.tier ?? "no tier";
  }
}

/**
 * The models part of the `/foreman` dialog; empty when there is nothing to list. The dialog does not
 * scroll, so agents are grouped by where their model comes from, which keeps a whole roster to a few lines.
 */
export function modelsReport(models: ModelsStatus, live: readonly AgentModel[] | undefined, now: number): string[] {
  const { fallback } = models;
  const all = agentRows(models, live);
  const rows = all.filter((row) => !row.hidden);
  const label = modelLabels(shownModels(rows, fallback));
  const describe = (model: string | undefined): string => {
    if (!model) return "inherited";
    const serving = servingFor(model, fallback, now);
    if (serving.state === "fallback") return `${label(model)} → ${label(serving.model)} for ${countdown(serving.remainingMs)}`;
    if (serving.state === "out") return `${label(model)}, out of quota for ${countdown(serving.remainingMs)}`;
    return label(model);
  };
  // Tiers first, in the order their agents are listed, then the models that come from somewhere else.
  const groups = new Map<string, { readonly rank: number; readonly heading: string; readonly model: string | undefined; readonly agents: string[] }>();
  for (const row of rows) {
    const key = `${row.source}\u0000${origin(row)}\u0000${row.model ?? ""}`;
    const group = groups.get(key) ?? { rank: row.tier && (row.source === "tier" || row.source === "inherited") ? 0 : 1, heading: origin(row), model: row.model, agents: [] };
    group.agents.push(row.id);
    groups.set(key, group);
  }
  const lines = [...groups.values()].sort((a, b) => a.rank - b.rank).map((group) => `  ${group.heading}: ${describe(group.model)} (${group.agents.join(", ")})`);
  for (const row of all) if (row.aliasOf) lines.push(`  ${row.id} runs as ${row.aliasOf}.`);
  if (lines.length > 0) lines.unshift("Models:");
  if (fallback.chains.length > 0) {
    lines.push(`Fallback (${countdown(fallback.cooldownMs)} cooldown):`);
    for (const chain of fallback.chains) {
      const chainModels = liveChain(chain, fallback, now);
      const text = chainModels
        .map((item) => `${label(item.model)}${item.remainingMs !== undefined ? ` (out, back in ${countdown(item.remainingMs)})` : item.serving ? " (serving)" : ""}`)
        .join(" → ");
      lines.push(`  ${text}${chainModels.some((item) => item.serving) ? "" : ". Every model is out of quota."}`);
    }
  }
  return lines;
}
