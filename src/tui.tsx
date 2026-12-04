import { Plugin as Tui } from "@opencode/plugin/tui";
import { Index, Show, createEffect, createMemo, createSignal, type Accessor } from "solid-js";
import { foremanRpc, parseDecision, parseHealth, parseStatus, type ModelsStatus, type Status } from "./rpc.js";
import { checkText, decisionToast, describeDecision, gateLabel, planSummary, progressBar, statusReport, type AgentModel } from "./tui/format.js";
import { SIDEBAR_WIDTH, modelsPanel, type LineTone, type PanelLine } from "./tui/models.js";
import { createVariantSync } from "./tui/variant-sync.js";

const COMMAND = "foreman.status";
const CANCEL_COMMAND = "foreman.cancel-check";
const MODELS_COMMAND = "foreman.models";

export default Tui.define({
  id: "foreman-tui",
  setup(context) {
    const rpc = context.client.rpc(foremanRpc);
    const cleanups: Array<() => void> = [];
    const at = () => {
      const directory = context.location?.directory;
      return directory ? { location: { directory } } : undefined;
    };
    // RPC events arrive from every location; only this project's are shown.
    const mine = (event: { location?: { directory?: string } }) => {
      const directory = context.location?.directory;
      return !directory || !event.location?.directory || event.location.directory === directory;
    };

    const [statuses, setStatuses] = createSignal<ReadonlyMap<string, Status>>(new Map());
    const requested = new Set<string>();

    const refresh = async (sessionID: string): Promise<Status | undefined> => {
      try {
        const status = parseStatus(await rpc.status({ sessionID }, at()));
        if (status) setStatuses((current) => new Map(current).set(sessionID, status));
        return status;
      } catch {
        // The server part may be disabled or still loading; the views simply stay empty.
        return undefined;
      }
    };

    /** Reactive status for a session, fetched the first time something asks for it. */
    const statusOf = (sessionID: string | undefined): Status | undefined => {
      if (!sessionID) return undefined;
      if (!requested.has(sessionID)) {
        requested.add(sessionID);
        void refresh(sessionID);
      }
      return statuses().get(sessionID);
    };

    const refreshKnown = (sessionID: string) => {
      if (requested.has(sessionID)) void refresh(sessionID);
    };

    cleanups.push(
      rpc.events.on("decision", (event) => {
        if (!mine(event)) return;
        const decision = parseDecision(event.data);
        if (!decision) return;
        refreshKnown(decision.sessionID);
        // Quota runs out for the whole project, so a fallback in any session changes what the models panel shows.
        if (decision.gate === "fallback") void loadSettings();
        const toast = decisionToast(decision);
        if (toast) context.ui.toast.show({ ...toast, sessionID: decision.sessionID });
      }),
      rpc.events.on("plan", (event) => {
        if (!mine(event)) return;
        const sessionID = (event.data as { sessionID?: unknown }).sessionID;
        if (typeof sessionID === "string") refreshKnown(sessionID);
      }),
      rpc.events.on("session", (event) => {
        if (!mine(event)) return;
        const sessionID = (event.data as { sessionID?: unknown }).sessionID;
        if (typeof sessionID === "string") refreshKnown(sessionID);
      }),
      rpc.events.on("health", (event) => {
        if (!mine(event)) return;
        const health = parseHealth(event.data);
        if (health.state === "failing") {
          context.ui.toast.show({
            title: "Foreman",
            message: `The decision model is not answering (${health.detail ?? "unknown error"}). The gates that use it are doing nothing.`,
            variant: "warning",
          });
        } else if (health.state === "ok") {
          context.ui.toast.show({ title: "Foreman", message: "The decision model is answering again.", variant: "success" });
        }
        for (const sessionID of requested) void refresh(sessionID);
      }),
      rpc.events.on("config", (event) => {
        if (!mine(event)) return;
        const { warnings, applied } = event.data as { warnings?: unknown; applied?: unknown };
        const count = Array.isArray(warnings) ? warnings.length : 0;
        context.ui.toast.show({
          title: "Foreman",
          message:
            applied === false
              ? "A config file could not be read, so the previous settings are still in use. See the server log."
              : count > 0
                ? `Config reloaded with ${count} warning${count === 1 ? "" : "s"}; see the server log.`
                : "Config reloaded.",
          variant: applied === false || count > 0 ? "warning" : "success",
        });
        for (const sessionID of requested) void refresh(sessionID);
        void loadSettings();
      }),
      // Ticking a plan checkbox is a file edit, not an event, so progress is re-read whenever a turn ends.
      context.data.on("session.execution.succeeded", (event) => refreshKnown(event.data.sessionID)),
    );

    const [syncVariants, setSyncVariants] = createSignal(false);
    // Which model each agent has, and what the fallback chains are doing, is the same for every session.
    const [models, setModels] = createSignal<ModelsStatus>();
    const agentList = () => context.data.location.agent.list(context.location) as readonly AgentModel[] | undefined;
    const loadSettings = async () => {
      try {
        const status = parseStatus(await rpc.status({}, at()));
        setSyncVariants(status?.syncVariants ?? false);
        if (status) setModels(status.models);
        await context.data.location.agent.sync(context.location);
      } catch {
        // Without the server part there is nothing to sync to.
      }
    };
    void loadSettings();

    // The TUI remembers the last variant picked for each model and applies it over an agent's configured
    // one. When the prompt's model changes, this puts the configured variant back. A variant the user
    // picks afterwards stays until the model changes again. If the agents disagree, wait for the session's
    // agent to become known, unless the variant changes while waiting. Resolving the agent never retries
    // a settled choice or undoes a variant just picked.
    const VariantSync = () => {
      const sync = createVariantSync();
      createEffect(() => {
        const current = context.ui.model.current();
        const agents = agentList();
        const route = context.ui.router.current();
        const sessionAgent = route.type === "session" ? context.data.session.get(route.sessionID)?.agent : undefined;
        const wanted = sync(syncVariants(), current, agents, sessionAgent);
        if (wanted) context.ui.model.variant.set(wanted);
      });
      return null;
    };
    cleanups.push(context.ui.slot({ append: "app", render: () => <VariantSync /> }));

    // Drives the elapsed time of a running check; only views showing one read it.
    const [now, setNow] = createSignal(Date.now());
    const ticker = setInterval(() => setNow(Date.now()), 1_000);
    cleanups.push(() => clearInterval(ticker));

    const Footer = (props: { sessionID: Accessor<string | undefined> }) => {
      const status = () => statusOf(props.sessionID());
      const summary = () => planSummary(status());
      const check = () => checkText(status(), now());
      return (
        <box flexDirection="row" gap={1} flexShrink={0} onMouseUp={() => context.keymap.dispatch(COMMAND)}>
          <Show when={check()}>
            <text fg={context.theme.text.feedback.warning.base}>{check()}</text>
          </Show>
          <Show when={status()?.paused}>
            <text fg={context.theme.text.muted}>foreman paused</text>
          </Show>
          <Show when={summary()}>
            <text fg={context.theme.text.muted}>plan</text>
            <text fg={context.theme.text.base}>{summary()}</text>
          </Show>
        </box>
      );
    };

    const Sidebar = (props: { sessionID: Accessor<string> }) => {
      const status = () => statusOf(props.sessionID());
      const last = () => status()?.decisions[0];
      return (
        <Show when={status()?.plan || last() || status()?.check || status()?.paused}>
          <box flexDirection="column" onMouseUp={() => context.keymap.dispatch(COMMAND)}>
            <text fg={context.theme.text.base}>
              <b>Foreman</b>
            </text>
            <Show when={status()?.plan}>
              <text fg={context.theme.text.base} wrapMode="none" truncate>
                {planSummary(status())}
              </text>
              <Show when={progressBar(status())}>
                <text fg={context.theme.text.feedback.success.base}>{progressBar(status())}</text>
              </Show>
            </Show>
            <Show when={checkText(status(), now())}>
              <text fg={context.theme.text.feedback.warning.base}>{checkText(status(), now())}</text>
            </Show>
            <Show when={status()?.paused}>
              <text fg={context.theme.text.muted}>Supervision paused</text>
            </Show>
            <Show when={last()}>
              {(decision) => (
                <text fg={context.theme.text.muted}>
                  {gateLabel(decision().gate)}: {describeDecision(decision())}
                </text>
              )}
            </Show>
          </box>
        </Show>
      );
    };

    // Durable, so the models panel is still the way it was left after a restart.
    const [panel, setPanel] = context.storage.store("models-panel", { initial: { open: false } });

    const toneColor = (tone: LineTone) =>
      tone === "warning" ? context.theme.text.feedback.warning.base : tone === "muted" ? context.theme.text.muted : context.theme.text.base;

    // Each line is already fitted to the sidebar's width; `truncate` only covers a width not measured yet.
    const ModelLine = (props: { line: PanelLine }) => (
      <text fg={toneColor(props.line.nameTone)} wrapMode="none" truncate>
        {props.line.name}
        <span style={{ fg: toneColor(props.line.noteTone) }}>{props.line.note}</span>
        {props.line.gap}
        <span style={{ fg: toneColor(props.line.valueTone) }}>{props.line.value}</span>
      </text>
    );

    const ModelGroup = (props: { title: string; lines: readonly PanelLine[]; apart?: boolean }) => (
      <Show when={props.lines.length > 0}>
        <text fg={context.theme.text.muted} marginTop={props.apart ? 1 : 0}>
          {props.title}
        </text>
        <Index each={props.lines}>{(line) => <ModelLine line={line()} />}</Index>
      </Show>
    );

    const Models = () => {
      const [width, setWidth] = createSignal(SIDEBAR_WIDTH);
      // A cooldown ends without an event, so the clock is read while a model is out of quota, and only
      // then. Lines are compared as text, so a tick that changes none of them redraws nothing.
      const view = createMemo(
        () => {
          const current = models();
          if (!panel.open || !current) return undefined;
          return modelsPanel(current, agentList(), current.fallback.exhausted.length > 0 ? now() : 0, width());
        },
        undefined,
        { equals: (before, after) => JSON.stringify(before) === JSON.stringify(after) },
      );
      return (
        <Show when={panel.open}>
          <box
            flexDirection="column"
            onMouseUp={() => context.keymap.dispatch(COMMAND)}
            onSizeChange={function () {
              if (this.width > 0) setWidth(this.width);
            }}
          >
            <text fg={context.theme.text.base}>
              <b>Models</b>
            </text>
            <Show when={view()} fallback={<text fg={context.theme.text.muted}>The Foreman server plugin has not answered yet.</text>}>
              {(shown) => (
                <>
                  <ModelGroup title="Primary" lines={shown().primary} />
                  <ModelGroup title="Subagents" lines={shown().subagents} />
                  {/* Chain lines look like agent lines, so a blank line sets them apart. */}
                  <ModelGroup title="Fallback" lines={shown().fallback} apart />
                  <Show when={shown().primary.length + shown().subagents.length + shown().fallback.length === 0}>
                    <text fg={context.theme.text.muted}>No agents to list.</text>
                  </Show>
                </>
              )}
            </Show>
          </box>
        </Show>
      );
    };

    cleanups.push(
      context.ui.slot({ append: "prompt.footer.status", render: (input) => <Footer sessionID={() => input.sessionID} /> }),
      context.ui.slot({ append: "sidebar.content", render: (input) => <Sidebar sessionID={() => input.sessionID} /> }),
      context.ui.slot({ append: "sidebar.content", render: () => <Models /> }),
    );

    const showStatus = async () => {
      const route = context.ui.router.current();
      if (route.type !== "session") {
        context.ui.toast.show({ title: "Foreman", message: "Open a session to see its Foreman status.", variant: "info" });
        return;
      }
      const status = await refresh(route.sessionID);
      requested.add(route.sessionID);
      if (!status) {
        context.ui.toast.show({ title: "Foreman", message: "The Foreman server plugin did not answer. Check that it is loaded.", variant: "warning" });
        return;
      }
      setModels(status.models);
      await context.ui.dialog.alert({ title: "Foreman", message: statusReport(status, (path) => context.ui.format.path(path), agentList()) });
    };

    const toggleModels = async () => {
      try {
        await setPanel((draft) => {
          draft.open = !draft.open;
        });
      } catch {
        context.ui.toast.show({ title: "Foreman", message: "The models panel setting could not be saved.", variant: "warning" });
        return;
      }
      if (panel.open) void loadSettings();
      // The panel lives in a session's sidebar, so anywhere else the change would otherwise go unseen.
      if (context.ui.router.current().type !== "session") {
        context.ui.toast.show({ title: "Foreman", message: panel.open ? "Models panel on. It shows in a session's sidebar." : "Models panel off.", variant: "info" });
      }
    };

    const cancelCheck = async () => {
      const route = context.ui.router.current();
      if (route.type !== "session") return;
      try {
        const result = (await rpc.cancelCheck({ sessionID: route.sessionID }, at())) as { cancelled?: unknown };
        context.ui.toast.show({
          title: "Foreman",
          message: result.cancelled === true ? "Stopped the running check." : "No check is running in this session.",
          variant: "info",
        });
      } catch {
        context.ui.toast.show({ title: "Foreman", message: "The Foreman server plugin did not answer.", variant: "warning" });
      }
    };

    // Removed by the host when the plugin deactivates.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: COMMAND,
          title: "Foreman: Show status",
          description: "Show this session's active plan, gates, and recent decisions",
          group: "Foreman",
          palette: true,
          slash: { name: "foreman" },
          run: () => {
            void showStatus();
          },
        },
        {
          id: CANCEL_COMMAND,
          title: "Foreman: Cancel running check",
          description: "Stop the project check Foreman is running for this session",
          group: "Foreman",
          palette: true,
          slash: { name: "foreman-cancel-check" },
          run: () => {
            void cancelCheck();
          },
        },
        {
          id: MODELS_COMMAND,
          title: "Foreman: Toggle models panel",
          description: "Show or hide each agent's model in the sidebar",
          group: "Foreman",
          // Free among OpenCode's default leader keys; `keybinds` in cli.json can change it by this command's ID.
          bind: "<leader>o",
          palette: true,
          slash: { name: "foreman-models" },
          run: () => {
            void toggleModels();
          },
        },
      ],
    }));

    return () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    };
  },
});
