// ── /queue: serial task queue, targeted at the orchestrator or a subagent ──
//
// Untargeted items and `/queue orchestrator <task>` run as normal user turns,
// so the orchestrator handles them. Targeted subagent items (`/queue @coder
// <task>`) are dispatched straight to that subagent; their result is injected
// back into the session as a custom message and the queue advances immediately,
// without an extra orchestrator turn. `/queue new <task>` waits for the current
// run to settle, then continues the queue in a fresh pi session while carrying
// over the active model and thinking level. `/queue stop` aborts the running item.

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import type { AutocompleteItem } from "@mariozechner/pi-tui";
import type { AgentTeamContext, BatchTaskResult, QueuedTask } from "./core";
import { agentNameKey } from "./core";

const MAX_QUEUE = 50;
const PREVIEW_LEN = 90;
const RESULT_CAP = 4000;

/** `/queue orchestrator <task>` targets the main orchestrator explicitly.
 *  Untargeted tasks already run there; the alias makes the target stateable
 *  (and visible in the queue panel) and keeps the name out of the task text. */
const ORCHESTRATOR_TARGET = "orchestrator";
const isOrchestratorName = (name: string) => agentNameKey(name) === ORCHESTRATOR_TARGET;

const preview = (s: string, len = PREVIEW_LEN) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > len ? `${one.slice(0, len - 1)}…` : one;
};

const firstLine = (s: string) => (s.split("\n").find(l => l.trim()) || "").trim();

function notify(ctx: any, message: string, level: "info" | "warning" | "error" = "info") {
  try { ctx?.ui?.notify(message, level); } catch { /* headless/RPC */ }
}

function idle(ctx: any): boolean {
  try {
    return typeof ctx?.isIdle === "function" ? ctx.isIdle() !== false : true;
  } catch {
    return false;
  }
}

/** Resolve a first token to an active team agent. Returns an error when the
 *  token names a known agent that cannot run; null when there is no match. */
function resolveTarget(team: AgentTeamContext, name: string): { agent?: string; error?: string } | null {
  const key = agentNameKey(name);
  const def = team.procs.get(key)?.def ?? team.allDefs.find(d => agentNameKey(d.name) === key);
  if (!def) return null;
  if (!team.enabled) {
    return { error: `Agent team is disabled - /agents-team-toggle on, or /queue add <task> to queue without a target.` };
  }
  if (team.disabledAgents.has(key)) {
    return { error: `Agent "${def.name}" is off duty. Enable it from the sidebar (Alt+S), or /queue add <task>.` };
  }
  return { agent: def.name };
}

/** Append a task to the queue. Targets are explicit: `/queue orchestrator
 *  <task>` or `/queue @<agent> <task>`; any other leading word stays part of
 *  the task. `detectTarget=false` (used by `/queue add`) disables both.
 *  `newSession` marks the item to run in a fresh session after the current run
 *  settles (used by `/queue new`). */
export function enqueueTask(
  team: AgentTeamContext,
  raw: string,
  ctx: any,
  detectTarget = true,
  options: { newSession?: boolean } = {},
): boolean {
  const trimmed = raw.trim();
  const [head] = trimmed.split(/\s+/);
  const rest = trimmed.slice(head.length).trim();
  let task = trimmed;
  let target: string | undefined;
  let orchestrator = false;

  // Targets are explicit. A bare first word is always part of the task, so
  // `/queue coder is broken` cannot be silently rerouted to the coder agent.
  const atTarget = head.startsWith("@") ? head.slice(1) : "";
  const targetName = atTarget || (isOrchestratorName(head) ? head : "");
  if (detectTarget && targetName) {
    if (!rest) { notify(ctx, `Usage: /queue ${head} <task>`, "warning"); return false; }
    if (isOrchestratorName(targetName)) {
      orchestrator = true;
    } else {
      const resolved = resolveTarget(team, targetName);
      if (!resolved) {
        notify(ctx, `Unknown agent "${targetName}". Use /queue <task> for the orchestrator, or /queue add <task> to keep it literal.`, "warning");
        return false;
      }
      if (resolved.error) { notify(ctx, resolved.error, "warning"); return false; }
      target = resolved.agent;
    }
    task = rest;
  }

  if (!task) { notify(ctx, "Usage: /queue <task>", "warning"); return false; }
  // While a `/queue new` switch is in flight, append to the handoff instead of
  // the outgoing session's list so the task is not lost with the old session.
  const handoff = pendingSessionHandoff;
  const queue = handoff ? handoff.waiting : team.taskQueue;
  if (queue.length >= MAX_QUEUE) {
    notify(ctx, `Queue is full (max ${MAX_QUEUE} waiting tasks).`, "warning");
    return false;
  }

  const item: QueuedTask = {
    id: team.queueNextId++,
    task,
    ...(target ? { agent: target } : orchestrator ? { orchestrator: true } : {}),
    ...(options.newSession ? { newSession: true } : {}),
  };
  if (handoff) handoff.nextId = team.queueNextId;
  const label = options.newSession
    ? " → new session"
    : target ? ` → ${target}` : orchestrator ? ` → ${ORCHESTRATOR_TARGET}` : "";
  queue.push(item);
  team.invalidate();
  notify(ctx, `Queued #${item.id}${label} - ${queue.length} waiting${team.queueActive ? ", 1 running" : ""}: ${preview(task)}`);
  void drainQueue(team);
  return true;
}

/** State carried into the replacement extension instance when `/queue new`
 *  starts a fresh session. Pi re-instantiates extensions for the new session,
 *  so the queue cannot live only on the outgoing AgentTeam object; this slot
 *  survives the re-instantiation because the extension module is cached, and is
 *  consumed by the replacement instance's `session_start` handler. */
interface QueueSessionHandoff {
  item: QueuedTask;
  waiting: QueuedTask[];
  nextId: number;
  model?: any;
  thinkingLevel?: any;
}

let pendingSessionHandoff: QueueSessionHandoff | null = null;

/** Adopt a queue handed over by `/queue new` (called from `session_start`).
 *  Returns a starter to invoke once the new session is fully initialized, or
 *  null when this is an ordinary new/switch/reload (queue must start empty). */
export function adoptQueueSession(
  team: AgentTeamContext,
  ctx: any,
): (() => Promise<void>) | null {
  const handoff = pendingSessionHandoff;
  if (!handoff) return null;
  pendingSessionHandoff = null;

  team.taskQueue = handoff.waiting;
  team.queueActive = handoff.item;
  team.queueNextId = handoff.nextId;
  team.queuePaused = false;
  team.queueAwaitingStart = true;
  // Hold the queue until the starter sends the task.
  team.queueDraining = true;
  team.queueAbort = null;
  team.queueRanAny = true;

  return async () => {
    const item = team.queueActive;
    if (!item) {
      team.queueDraining = false;
      return;
    }
    // The replacement runtime is created before this handler, so it initially
    // selected the configured default model. Re-apply the selection that was
    // active in the outgoing session before the queued task starts.
    if (handoff.model) {
      try { await team.setModel(handoff.model); } catch { /* keep default */ }
    }
    if (handoff.thinkingLevel) {
      try { team.setThinkingLevel(handoff.thinkingLevel); } catch { /* keep default */ }
    }

    try {
      team.queueAwaitingStart = true;
      team.sendUserMessage(item.task);
      team.queueRanAny = true;
      notify(ctx, `▶ Queued #${item.id} (new session): ${preview(item.task)}`);
    } catch (err: any) {
      // Do not lose the task: run it in the session we just created instead of
      // trying to start yet another session.
      item.newSession = false;
      team.taskQueue.unshift(item);
      team.queueActive = null;
      team.queueAwaitingStart = false;
      notify(ctx, `Could not start queued #${item.id} in the new session: ${err?.message || err}`, "error");
    } finally {
      team.queueDraining = false;
      team.invalidate();
    }
    if (!team.queueActive) void drainQueue(team);
  };
}

/** Start the next task iff the agent is idle. Never runs two at once. */
export async function drainQueue(team: AgentTeamContext): Promise<void> {
  if (team.queueDraining || team.queuePaused || team.queueActive || team.queueAwaitingStart) return;
  if (team.taskQueue.length === 0) return;

  const ctx: any = team.wCtx;
  if (!ctx || !idle(ctx)) return;

  const item = team.taskQueue.shift()!;
  team.queueActive = item;
  team.queueDraining = true;
  team.invalidate();

  // `/queue new`: the idle gate above proves the previous run has settled, so
  // this is the point to start a fresh session. Hand the remaining queue and
  // the current model selection to the replacement runtime; that instance's
  // session_start starts the task. If the switch is cancelled or fails, keep
  // the item and run it in the current session instead.
  if (item.newSession) {
    // A settle may fire while the old session is torn down; do not let it
    // mistake this transition for a finished run.
    team.queueAwaitingStart = true;
    if (typeof ctx?.newSession !== "function") {
      notify(ctx, "This host cannot start a new session; queued the task in the current session.", "warning");
      item.newSession = false;
    } else {
      let parentSession: string | undefined;
      try { parentSession = ctx.sessionManager?.getSessionFile?.(); } catch { /* best effort */ }
      const handoff: QueueSessionHandoff = {
        item,
        waiting: [...team.taskQueue],
        nextId: team.queueNextId,
        model: ctx?.model,
        thinkingLevel: ctx?.thinkingLevel,
      };
      pendingSessionHandoff = handoff;
      team.taskQueue = [];
      team.invalidate();
      try {
        const result = await ctx.newSession(parentSession ? { parentSession } : undefined);
        if (result?.cancelled) {
          if (pendingSessionHandoff === handoff) pendingSessionHandoff = null;
          team.taskQueue = handoff.waiting;
          item.newSession = false;
          notify(ctx, "New session was cancelled; running the task in the current session.", "warning");
        } else if (pendingSessionHandoff === handoff) {
          // The replacement session never consumed the handoff; avoid losing it.
          pendingSessionHandoff = null;
          team.taskQueue = handoff.waiting;
          item.newSession = false;
        } else {
          // The replacement extension instance owns the queue now.
          return;
        }
      } catch (err: any) {
        if (pendingSessionHandoff !== handoff) {
          // The replacement session was created and already took over the queue.
          return;
        }
        pendingSessionHandoff = null;
        team.taskQueue = handoff.waiting;
        item.newSession = false;
        notify(ctx, `Could not start a new session (${err?.message || err}); running the task in the current session.`, "warning");
      }
    }
  }

  // Untargeted or explicitly orchestrator-targeted: hand it to the
  // orchestrator as a normal user turn. Settle events advance the queue once
  // that turn finishes.
  if (!item.agent) {
    team.queueAwaitingStart = true;
    try {
      team.sendUserMessage(item.task);
      team.queueRanAny = true;
      notify(ctx, `▶ Queued #${item.id}${item.orchestrator ? ` → ${ORCHESTRATOR_TARGET}` : ""}: ${preview(item.task)}`);
    } catch (err: any) {
      team.taskQueue.unshift(item);
      team.queueActive = null;
      team.queueAwaitingStart = false;
      notify(ctx, `Could not start queued #${item.id}: ${err?.message || err}`, "error");
    } finally {
      team.queueDraining = false;
      team.invalidate();
    }
    return;
  }

  // Targeted: dispatch directly to the named subagent, bypassing the
  // orchestrator, then report the result as a custom message.
  let result: BatchTaskResult | null = null;
  let failure = "";
  const controller = new AbortController();
  team.queueAbort = controller;
  try {
    const ap = team.procs.get(agentNameKey(item.agent));
    if (!team.enabled) throw new Error("agent team is disabled");
    if (!ap) throw new Error(`agent "${item.agent}" is no longer loaded`);
    if (team.disabledAgents.has(agentNameKey(item.agent))) throw new Error(`agent "${item.agent}" is off duty`);
    const r = await team.dispatchTasks([{ agent: item.agent, task: item.task }], controller.signal);
    if (!r.ok) failure = r.error || "dispatch rejected";
    else result = r.results[0] || null;
  } catch (err: any) {
    failure = err?.message || String(err);
  } finally {
    if (team.queueAbort === controller) team.queueAbort = null;
  }

  team.queueDraining = false;
  team.queueActive = null;
  team.invalidate();

  // `/queue stop` aborts the in-flight dispatch. That is an intentional stop,
  // not a failed task: do not post an "Aborted" result or fall back to the
  // orchestrator, and keep the remaining queue paused.
  if (controller.signal.aborted) {
    team.queueRanAny = false;
    return;
  }

  team.queueRanAny = true;

  if (result) {
    team.sendCustomMessage({
      customType: "queued-task",
      content: formatResult(item, result),
      display: true,
      details: { id: item.id, agent: item.agent, code: result.code, elapsed: result.elapsed },
    });
    const ok = result.code === 0;
    notify(
      ctx,
      `${ok ? "✓" : "✗"} Queued #${item.id} → ${item.agent} ${ok ? "done" : "failed"} (${Math.round(result.elapsed / 1000)}s)` +
        (ok ? "" : `: ${firstLine(result.error || result.output)}`),
      ok ? "info" : "error",
    );
  } else {
    // Target vanished/disabled or dispatch was rejected: fall back to the
    // orchestrator so the task is not silently lost.
    team.queueAwaitingStart = true;
    try {
      team.sendUserMessage(
        `A targeted queue task could not be dispatched directly (${failure}). Handle it directly or route it to an available agent.\n\nTask:\n${item.task}`,
      );
      notify(ctx, `Queued #${item.id} → ${item.agent} could not run (${failure}); handed to the orchestrator.`, "warning");
    } catch (err: any) {
      team.queueAwaitingStart = false;
      notify(ctx, `Queued #${item.id} failed: ${failure || err?.message || err}`, "error");
    }
    if (team.queueAwaitingStart) return;
  }

  if (team.taskQueue.length === 0) {
    team.queueRanAny = false;
    notify(ctx, "✓ Task queue complete");
    return;
  }
  void drainQueue(team);
}

/** A host turn finished; advance the queue when pi is truly idle. */
export function settleQueue(team: AgentTeamContext, ctx: any) {
  if (!idle(ctx)) return;
  // A targeted dispatch is in flight; it owns the queue and advances itself.
  if (team.queueDraining && team.queueActive?.agent) return;
  // A queued user message was sent but its run has not started; this settle
  // belongs to the previous run and must not launch another task.
  if (team.queueAwaitingStart) return;

  team.queueActive = null;
  team.invalidate();

  if (team.taskQueue.length === 0) {
    if (team.queueRanAny) {
      team.queueRanAny = false;
      notify(ctx, "✓ Task queue complete");
    }
    return;
  }
  void drainQueue(team);
}

function formatResult(item: QueuedTask, r: BatchTaskResult): string {
  const out = r.output.length > RESULT_CAP
    ? `${r.output.slice(0, RESULT_CAP)}\n… [${r.output.length - RESULT_CAP} chars truncated]`
    : r.output;
  return `Queued task #${item.id} → ${item.agent} · ${r.code === 0 ? "done" : "failed"} (${Math.round(r.elapsed / 1000)}s)\n\nTask:\n${item.task}\n\nOutput:\n${out}`;
}

export function queueStatusLines(team: AgentTeamContext): string[] {
  const state = [
    `${team.taskQueue.length} waiting`,
    ...(team.queueActive ? ["1 running"] : []),
    ...(team.queuePaused ? ["paused"] : []),
  ].join(" · ");
  const lines = [`Task queue: ${state}`];
  const targetLabel = (item: QueuedTask) =>
    item.newSession ? " → new session"
      : item.agent ? ` → ${item.agent}`
        : item.orchestrator ? ` → ${ORCHESTRATOR_TARGET}` : "";
  if (team.queueActive) {
    lines.push(`▶ #${team.queueActive.id}${targetLabel(team.queueActive)} running: ${preview(team.queueActive.task)}`);
  }
  team.taskQueue.forEach((it, i) => {
    lines.push(`${i + 1}. #${it.id}${targetLabel(it)} ${preview(it.task)}`);
  });
  if (!team.queueActive && team.taskQueue.length === 0) lines.push("(empty)");
  lines.push("Usage: /queue <task> | /queue new <task> | /queue orchestrator <task> | /queue @<agent> <task> | /queue remove <n> | /queue clear | /queue pause|resume|stop");
  return lines;
}

/** One-line queue state used by the status text and the interactive menu. */
function queueSummary(team: AgentTeamContext): string {
  return [
    ...(team.queueActive ? ["1 running"] : []),
    `${team.taskQueue.length} waiting`,
    ...(team.queuePaused ? ["paused"] : []),
  ].join(" · ");
}

function activeLabel(item: QueuedTask): string {
  const target = item.newSession ? " → new session"
    : item.agent ? ` → ${item.agent}`
      : item.orchestrator ? ` → ${ORCHESTRATOR_TARGET}` : "";
  return `#${item.id}${target} · ${preview(item.task)}`;
}

/** Abort the running queue item, keep waiting tasks, and pause the queue so
 *  nothing starts automatically after the abort settles. */
export function stopQueue(team: AgentTeamContext, ctx: any): void {
  const active = team.queueActive;
  team.queuePaused = true;
  team.queueRanAny = false;
  team.invalidate();

  if (!active) {
    notify(ctx, "Queue paused - no task is running.");
    return;
  }

  let aborted = false;
  const controller = team.queueAbort;
  if (controller) {
    try { controller.abort(); aborted = true; } catch { /* already aborted */ }
  }
  // An orchestrator-targeted item runs as a normal pi turn, so abort it through
  // the host. A targeted subagent dispatch is aborted through its own signal.
  if (!active.agent && typeof ctx?.abort === "function") {
    try { ctx.abort(); aborted = true; } catch { /* host may be idle */ }
  }

  const waiting = team.taskQueue.length;
  const held = waiting
    ? ` ${waiting} waiting task${waiting === 1 ? "" : "s"} held.`
    : " Queue is empty.";
  if (aborted) {
    notify(ctx, `■ Stopping queued #${active.id}; queue paused.${held}`);
  } else {
    notify(ctx, `Queue paused, but this host cannot abort the running task.${held}`, "warning");
  }
}

/** Interactive `/queue` menu used when the queue is busy. Status is the title,
 *  and the available actions match the current state (running/paused/empty). */
async function showQueueMenu(team: AgentTeamContext, ctx: any): Promise<void> {
  if (typeof ctx?.ui?.select !== "function") {
    notify(ctx, queueStatusLines(team).join("\n"));
    return;
  }

  for (;;) {
    const active = team.queueActive;
    const waiting = team.taskQueue.length;
    const title =
      `Task Queue - ${queueSummary(team)}` +
      (active ? `\n▶ ${activeLabel(active)}` : "") +
      (team.queuePaused ? "\nQueue is paused. Waiting tasks will not start." : "");

    const actions: Array<{ label: string; run: () => Promise<boolean> }> = [];

    if (team.queuePaused) {
      actions.push({
        label: "Resume queue",
        run: async () => {
          team.queuePaused = false;
          team.invalidate();
          notify(ctx, "Queue resumed.");
          void drainQueue(team);
          return true;
        },
      });
    } else {
      actions.push({
        label: "Pause queue (current task keeps running)",
        run: async () => {
          team.queuePaused = true;
          team.invalidate();
          notify(ctx, "Queue paused - the running task will finish; waiting tasks are held.");
          return true;
        },
      });
    }

    if (active) {
      actions.push({
        label: "Stop running task (abort, keep waiting tasks)",
        run: async () => {
          stopQueue(team, ctx);
          return false;
        },
      });
      actions.push({
        label: "Queue this task in a new session after the current one",
        run: async () => {
          enqueueTask(team, active.task, ctx, false, { newSession: true });
          return false;
        },
      });
      actions.push({
        label: "Continue with current task",
        run: async () => false,
      });
    }

    if (waiting) {
      actions.push({
        label: `Clear ${waiting} waiting task${waiting === 1 ? "" : "s"}`,
        run: async () => {
          team.taskQueue.length = 0;
          team.invalidate();
          notify(ctx, `Cleared ${waiting} waiting task${waiting === 1 ? "" : "s"}.`);
          return false;
        },
      });
    }

    actions.push({
      label: "Show full status",
      run: async () => {
        notify(ctx, queueStatusLines(team).join("\n"));
        return true;
      },
    });
    actions.push({ label: "Close", run: async () => false });

    const choice = await ctx.ui.select(title, actions.map(a => a.label));
    if (choice === undefined) return;
    const picked = actions.find(a => a.label === choice);
    if (!picked) return;
    if (!(await picked.run())) return;
  }
}

export function registerQueueCommand(pi: ExtensionAPI, team: AgentTeamContext) {
  pi.registerCommand("queue", {
    description: "Queue tasks to run after the current one, optionally targeted at the orchestrator or a subagent (/queue <task> | /queue new <task> | /queue orchestrator <task> | /queue @<agent> <task> | list | remove N | clear | pause | resume | stop)",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const value = String(prefix ?? "");
      // Plain task text is not a completion context. Returning null keeps the
      // autocomplete menu closed so Enter submits the typed task instead of
      // silently replacing it with the first option.
      if (!value) return null;

      const agents = Array.from(team.procs.values())
        .filter(ap => !team.disabledAgents.has(agentNameKey(ap.def.name)))
        .map(ap => ({ value: `@${ap.def.name} `, label: `@${ap.def.name} - target this subagent` }));

      if (value.startsWith("@")) {
        const f = agents.filter(i => i.value.startsWith(value));
        return f.length ? f : null;
      }

      // Once the argument contains whitespace the user is typing a task, not
      // picking a queue keyword.
      if (/\s/.test(value)) return null;

      const items: AutocompleteItem[] = [
        { value: `${ORCHESTRATOR_TARGET} `, label: `${ORCHESTRATOR_TARGET} - target the orchestrator explicitly` },
        ...agents,
        { value: "list", label: "list - show running + waiting tasks" },
        { value: "status", label: "status - show the queue state" },
        { value: "new ", label: "new <task> - queue the task for a fresh session" },
        { value: "remove ", label: "remove <n> - drop waiting task n" },
        { value: "clear", label: "clear - drop all waiting tasks" },
        { value: "pause", label: "pause - stop auto-running the queue" },
        { value: "resume", label: "resume - continue the queue" },
        { value: "stop", label: "stop - abort the running task and pause" },
        { value: "add ", label: "add <task> - queue literally, even if the task looks like a command" },
      ];

      // Exactly typed one-word actions submit on Enter; completing them would
      // force a second Enter for no benefit. Targets/new/remove/add keep their
      // trailing space so the user can continue into the task text.
      if (items.some(i => i.value === value)) return null;

      const f = items.filter(i => i.value.startsWith(value));
      return f.length ? f : null;
    },
    handler: async (args: any, ctx: any) => {
      team.wCtx = ctx;
      const raw = String(args ?? "").trim();

      if (!raw) {
        if ((team.queueActive || team.taskQueue.length > 0) && ctx?.hasUI !== false) {
          await showQueueMenu(team, ctx);
        } else {
          notify(ctx, queueStatusLines(team).join("\n"));
        }
        return;
      }

      if (raw === "list" || raw === "status") {
        notify(ctx, queueStatusLines(team).join("\n"));
        return;
      }

      if (raw === "clear") {
        const n = team.taskQueue.length;
        team.taskQueue.length = 0;
        team.invalidate();
        notify(ctx, n ? `Cleared ${n} waiting task${n === 1 ? "" : "s"}.` : "Queue is already empty.");
        return;
      }

      if (raw === "pause") {
        team.queuePaused = true;
        team.invalidate();
        notify(ctx, team.queueActive
          ? "Queue paused - the running task will finish; waiting tasks are held."
          : "Queue paused.");
        return;
      }

      if (raw === "resume") {
        team.queuePaused = false;
        team.invalidate();
        notify(ctx, "Queue resumed.");
        void drainQueue(team);
        return;
      }

      if (raw === "stop") {
        stopQueue(team, ctx);
        return;
      }

      const startNew = /^new(?:\s+([\s\S]+))?$/i.exec(raw);
      if (startNew) {
        const task = startNew[1]?.trim();
        if (!task) { notify(ctx, "Usage: /queue new <task>", "warning"); return; }
        // Wait for the current run like any other queued item; the fresh
        // session starts only when this item reaches the front and pi is idle.
        enqueueTask(team, task, ctx, false, { newSession: true });
        return;
      }

      const remove = /^remove\s+(\d+)$/i.exec(raw);
      if (remove) {
        const pos = parseInt(remove[1], 10);
        if (pos < 1 || pos > team.taskQueue.length) {
          notify(ctx, `No waiting task at position ${pos} (have ${team.taskQueue.length}).`, "warning");
          return;
        }
        const [it] = team.taskQueue.splice(pos - 1, 1);
        team.invalidate();
        notify(ctx, `Removed queued task #${it.id}: ${preview(it.task)}`);
        return;
      }

      if (raw.toLowerCase() === "add") { notify(ctx, "Usage: /queue <task>", "warning"); return; }

      // "add <task>" queues literally, even when the task starts with an agent
      // name or a queue keyword.
      if (/^add\s+/i.test(raw)) {
        enqueueTask(team, raw.replace(/^add\s+/i, ""), ctx, false);
        return;
      }

      enqueueTask(team, raw, ctx);
    },
  });
}
