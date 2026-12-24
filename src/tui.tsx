/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createSignal } from "solid-js";
import { MemoryStore, resolveMemoryRoot } from "./memory-store.js";
import type { LocatedEntry, MemoryOverview } from "./types.js";

interface PluginOptions {
  enabled?: boolean;
  memoryDir?: string;
}

type Theme = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]["theme"];

const REFRESH_MS = 15_000;

function formatSize(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} kB`;
  return `${bytes} B`;
}

function entryLabel(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"}`;
}

function typeSummary(overview: MemoryOverview): string {
  return overview.types.length ? overview.types.map((row) => `${row.type} ${row.count}`).join(" · ") : "none";
}

function agentSummary(overview: MemoryOverview): string {
  return overview.agents.length ? overview.agents.map((row) => `${row.name} ${row.entries}`).join(" · ") : "none";
}

function Footer(props: { theme: Theme; overview: MemoryOverview | undefined; onOpen: () => void }) {
  return (
    <box flexDirection="row" gap={1} onMouseDown={props.onOpen}>
      <text wrapMode="none" fg={props.theme.text.base}>
        <b>Memory</b>
      </text>
      <Show when={props.overview} keyed>
        {(overview: MemoryOverview) => (
          <text wrapMode="none" fg={props.theme.text.muted}>
            {entryLabel(overview.entries)} · {formatSize(overview.bytes)}
            {overview.pending > 0 ? ` · ${overview.pending} pending` : ""}
          </text>
        )}
      </Show>
    </box>
  );
}

function Sidebar(props: { theme: Theme; overview: MemoryOverview | undefined; collapsed: boolean; onToggle: () => void; onReview: () => void }) {
  return (
    <box gap={0}>
      <box flexDirection="row" onMouseDown={props.onToggle}>
        <text wrapMode="none" fg={props.theme.text.base}>
          <b>{props.collapsed ? "▶" : "▼"} Memory</b>
        </text>
        <Show when={props.overview} keyed>
          {(overview: MemoryOverview) => (
            <text wrapMode="none" fg={props.theme.text.muted}>
              {" · "}
              {entryLabel(overview.entries)} · {formatSize(overview.bytes)}
            </text>
          )}
        </Show>
      </box>
      <Show when={!props.collapsed ? props.overview : undefined} keyed>
        {(overview: MemoryOverview) => (
          <>
            <text wrapMode="none" fg={props.theme.text.muted}>
              {"  "}shared {overview.scopes.shared} · agents {overview.scopes.agent} · projects {overview.scopes.project} · project shared {overview.scopes.project_shared}
            </text>
            <Show when={overview.pending > 0}>
              <box flexDirection="row" onMouseDown={props.onReview}>
                <text wrapMode="none" fg={props.theme.text.base}>
                  {"  "}
                  <b>pending review: {overview.pending} — open queue</b>
                </text>
              </box>
            </Show>
            <text wrapMode="none" fg={props.theme.text.muted}>
              {"  "}agents: {agentSummary(overview)}
            </text>
            <text wrapMode="none" fg={props.theme.text.muted}>
              {"  "}projects: {overview.projects} · types: {typeSummary(overview)}
            </text>
          </>
        )}
      </Show>
    </box>
  );
}

function ReviewDialog(props: {
  theme: Theme;
  pending: () => LocatedEntry[];
  message: () => string;
  onDecide: (item: LocatedEntry, status: "active" | "rejected") => void;
}) {
  return (
    <box gap={0} paddingLeft={2} paddingRight={2} paddingBottom={1}>
      <text wrapMode="none" fg={props.theme.text.base}>
        <b>Memory review queue</b>
      </text>
      <text wrapMode="none" fg={props.theme.text.muted}>
        Pending entries are hidden from agents until you approve them. Click an action below.
      </text>
      <Show
        when={props.pending().length > 0}
        fallback={
          <text wrapMode="none" fg={props.theme.text.muted}>
            No pending memories.
          </text>
        }
      >
        <For each={props.pending()}>
          {(item) => (
            <box gap={0}>
              <box flexDirection="row" gap={1}>
                <box onMouseDown={() => props.onDecide(item, "active")}>
                  <text wrapMode="none" fg={props.theme.text.base}>
                    <b>[approve]</b>
                  </text>
                </box>
                <box onMouseDown={() => props.onDecide(item, "rejected")}>
                  <text wrapMode="none" fg={props.theme.text.muted}>
                    [reject]
                  </text>
                </box>
                <text wrapMode="none" fg={props.theme.text.muted}>
                  [{item.scope} · {item.entry.type}] {item.entry.title}
                </text>
              </box>
              <text wrapMode="none" fg={props.theme.text.muted}>
                {"  "}
                {item.entry.content.replace(/\s+/g, " ").slice(0, 180)}
              </text>
            </box>
          )}
        </For>
      </Show>
      <Show when={props.message()}>
        <text wrapMode="none" fg={props.theme.text.muted}>
          {props.message()}
        </text>
      </Show>
    </box>
  );
}

function OverviewDialog(props: { theme: Theme; overview: MemoryOverview | undefined }) {
  return (
    <box gap={0} paddingLeft={2} paddingRight={2} paddingBottom={1}>
      <text wrapMode="none" fg={props.theme.text.base}>
        <b>Memory · persistent store</b>
      </text>
      <Show when={props.overview} keyed fallback={<text wrapMode="none" fg={props.theme.text.muted}>No memory store found.</text>}>
        {(overview: MemoryOverview) => (
          <>
            <text wrapMode="none" fg={props.theme.text.muted}>
              {entryLabel(overview.entries)} · {formatSize(overview.bytes)}
              {overview.pending > 0 ? ` · ${overview.pending} pending review` : ""}
            </text>
            <text wrapMode="none" fg={props.theme.text.muted}>
              Scope · shared {overview.scopes.shared} · agents {overview.scopes.agent} · projects {overview.scopes.project} · project shared {overview.scopes.project_shared}
            </text>
            <text wrapMode="none" fg={props.theme.text.muted}>
              Agents · {agentSummary(overview)}
            </text>
            <text wrapMode="none" fg={props.theme.text.muted}>
              Projects · {overview.projects} · Types · {typeSummary(overview)}
            </text>
            <text wrapMode="none" fg={props.theme.text.muted}>
              {overview.rootDir}
            </text>
          </>
        )}
      </Show>
    </box>
  );
}

export default Plugin.define({
  id: "opencode-persistance-memory.tui",
  async setup(context) {
    const options = (context.options ?? {}) as PluginOptions;
    if (options.enabled === false) return;

    const store = new MemoryStore({ rootDir: resolveMemoryRoot(options.memoryDir) });
    const theme = context.theme;
    const [overview, setOverview] = createSignal<MemoryOverview | undefined>();
    const [pending, setPending] = createSignal<LocatedEntry[]>([]);
    const [reviewMessage, setReviewMessage] = createSignal("");
    const [collapsed, setCollapsed] = createSignal(false);
    let disposed = false;

    const refresh = async () => {
      try {
        const [nextOverview, nextPending] = await Promise.all([store.overview(), store.listPending()]);
        if (!disposed) {
          setOverview(nextOverview);
          setPending(nextPending);
        }
      } catch {
        // Unreadable store: keep the last snapshot instead of breaking the footer.
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);

    const showOverview = () => {
      context.ui.dialog.show(() => <OverviewDialog theme={theme} overview={overview()} />);
      context.ui.dialog.set({ size: "medium" });
    };

    const decide = async (item: LocatedEntry, status: "active" | "rejected") => {
      try {
        const changed = await store.moderate(item.filePath, item.entry.id, status);
        setReviewMessage(changed
          ? `${status === "active" ? "Approved" : "Rejected"} ${item.entry.id}: ${item.entry.title}`
          : `Memory ${item.entry.id} is no longer pending.`);
        await refresh();
      } catch (error) {
        setReviewMessage(`Review action failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    const showReview = () => {
      context.ui.dialog.show(() => (
        <ReviewDialog theme={theme} pending={pending} message={reviewMessage} onDecide={(item, status) => void decide(item, status)} />
      ));
      context.ui.dialog.set({ size: "large" });
    };

    const unregisterFooter = context.ui.slot({
      append: "home.footer.status",
      render: () => <Footer theme={theme} overview={overview()} onOpen={showOverview} />,
    });
    const unregisterSidebar = context.ui.slot({
      append: "sidebar.content",
      render: () => (
        <Sidebar
          theme={theme}
          overview={overview()}
          collapsed={collapsed()}
          onToggle={() => setCollapsed((value) => !value)}
          onReview={showReview}
        />
      ),
    });

    return () => {
      disposed = true;
      clearInterval(timer);
      unregisterFooter();
      unregisterSidebar();
    };
  },
});
