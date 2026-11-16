/**
 * chat.js — Pi Scope "Chat" view (modern redesign, 2026).
 *
 * A polished, chat-style lens over the agent telemetry already ingested by Pi
 * Scope — and a real interactive channel to the pi coding agent running in a
 * workspace:
 *
 *   left rail   — Workspaces (unique working directories, grouped from sessions)
 *   center      — the conversation as rich chat messages (markdown, thinking,
 *                 tool activity, usage badges) + a composer that sends prompts
 *                 to the pi agent via POST /chat (SSE/NDJSON stream)
 *   right rail  — the Agent Team (agents/subagents that ran in the workspace)
 *
 * Conversation rendering is "stream-first, markdown-last": while pi streams a
 * turn we append raw deltas (text / thinking / tool chips) straight into the
 * live message DOM, and once the turn completes we re-render the history with
 * the full markdown formatter so the final message looks clean.
 *
 * IIFE-wrapped for scope isolation. Exposes window.__chatOnView / __chatOnSessions
 * which app.js calls on view change and session poll.
 */
(function () {
  const S = window.SCOPE;
  // Shared Workspaces-rail primitives (markup, status model, session tree). The
  // global sidebar (rail.js) renders the same rail for the non-chat views; both
  // sides call into one implementation so they cannot drift.
  const Rail = S.WorkspaceRail;
  const state = window.__SCOPE_STATE;
  const $ = (s) => document.querySelector(s);
  const esc = S.escapeHtml;
  const fmtTs = (ts) => {
    try { return new Date(ts).toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit" }); }
    catch { return ""; }
  };

  // ─── Persisted UI state (workspace expansion + agent-team section collapse) ─
  function loadExpandedWs() {
    try { return JSON.parse(localStorage.getItem("scope-chat-ws-expanded") || "[]"); } catch { return []; }
  }
  function saveExpandedWs() {
    try { localStorage.setItem("scope-chat-ws-expanded", JSON.stringify([...CH.expandedWs])); } catch {}
  }
  function loadCollapsedSecs() {
    try { return JSON.parse(localStorage.getItem("scope-chat-team-collapsed") || "[]"); } catch { return []; }
  }
  function loadBool(key, dflt) {
    try { const v = localStorage.getItem(key); return v === null ? dflt : v === "1"; } catch { return dflt; }
  }
  // Assistant-message render mode (the Markdown / Raw switch in the header):
  // how pi's replies are drawn in the transcript.
  //   "markdown" — pi's markdown rendered (headings, lists, fenced code) — the default
  //   "raw"      — the plain text exactly as it streamed, no markdown parsing
  // Only the message TEXT changes; thinking blocks, tool calls and usage rows
  // are unaffected. Remembered per browser, like the other Chat toggles.
  const CHAT_VIEWS = ["markdown", "raw"];
  const CHAT_VIEW_KEY = "scope-chat-view";
  function loadChatView() {
    try {
      const v = localStorage.getItem(CHAT_VIEW_KEY);
      if (CHAT_VIEWS.includes(v)) return v;
    } catch { /* private mode */ }
    return "markdown";
  }
  // The coding-agent CLI the composer drives. "pi" is the app's own agent (the
  // long-lived RPC subprocess); every other value is an external harness whose
  // CLI is launched per prompt (see chat.ts "External harness conversations").
  // Remembered per browser, like the other composer toggles.
  const CHAT_HARNESS_KEY = "scope-chat-harness";
  function loadChatHarness() {
    try { return String(localStorage.getItem(CHAT_HARNESS_KEY) || "").trim() || "pi"; }
    catch { return "pi"; }
  }
  function saveCollapsedSecs() {
    try { localStorage.setItem("scope-chat-team-collapsed", JSON.stringify([...CH.collapsedSecs])); } catch {}
  }
  // Main sessions whose spawned-subagent rows are currently EXPANDED. Defaults
  // to everything collapsed — subagents sit folded under their parent session.
  function loadSubOpen() {
    try { return JSON.parse(localStorage.getItem("scope-chat-sub-open") || "[]"); } catch { return []; }
  }
  function saveSubOpen() {
    try { localStorage.setItem("scope-chat-sub-open", JSON.stringify([...CH.subOpen])); } catch {}
  }

  // ─── Custom-workspace union (sidebar display cache) ──────────────────────
  // chatWorkspaces is stored PER PROJECT (each workspace's own
  // .pi/settings/agent-team-config.json). The sidebar must stay stable as the
  // user clicks between workspaces — otherwise opening a workspace whose own
  // config doesn't list itself (e.g. one added before self-registration, or
  // listed only in another project's config) would make its row vanish. So we
  // keep a union of every project's workspace list we have SEEN, persisted in
  // localStorage; removal is tracked the same way. The server still stores the
  // list per-project; this is purely a display cache.
  const CUSTOM_WS_KEY = "scope-chat-custom-ws";
  function loadCustomWs() {
    try {
      const v = JSON.parse(localStorage.getItem(CUSTOM_WS_KEY) || "null");
      if (v && Array.isArray(v.list)) return { list: v.list, removed: Array.isArray(v.removed) ? v.removed : [] };
    } catch {}
    return { list: [], removed: [] };
  }
  function saveCustomWs() {
    try { localStorage.setItem(CUSTOM_WS_KEY, JSON.stringify(CH.customWs)); } catch {}
  }
  // Fold a project's config snapshot into the union (no-op when already known).
  // chatWorkspaces / chatWorkspacesRemoved are stored PER PROJECT, but the
  // sidebar is a UNION of every project's list we have seen. A removal must
  // therefore be authoritative across the union: if a listing from any project
  // could clear it, a workspace the user removed reappears on the next reload
  // as soon as another project still lists it (reported: the removed workspace
  // comes back after the reload that follows removing it). Only an explicit
  // re-add clears a removal (addWorkspace / submitAddWorkspace), so a listing
  // adds a workspace only while it is not marked removed.
  function mergeCustomWs(data) {
    if (!data) return;
    let changed = false;
    for (const w of data.chatWorkspaces || []) {
      if (CH.customWs.removed.includes(w)) continue; // an explicit removal wins
      if (!CH.customWs.list.includes(w)) { CH.customWs.list.push(w); changed = true; }
    }
    for (const w of data.chatWorkspacesRemoved || []) {
      if (!CH.customWs.list.includes(w) && !CH.customWs.removed.includes(w)) {
        CH.customWs.removed.push(w);
        changed = true;
      }
    }
    if (changed) saveCustomWs();
  }

  // ─── Chat state ───────────────────────────────────────────────────────────
  const CH = {
    workspace: null,   // selected cwd
    chatModel: null,   // model used for the live chat
    modelHarness: null, // harness chatModel belongs to (a model never leaks across harnesses)
    harness: loadChatHarness(), // coding-agent CLI driving this chat ("pi" = built-in)
    harnesses: null,   // GET /chat/harnesses snapshot (id, label, available, models…)
    harnessesAt: 0,    // when that snapshot was fetched
    harnessModels: new Map(), // harness id → { models, source, error, at } from its own CLI
    harnessModelFetches: new Map(), // in-flight GET /chat/harness-models, one per harness
    harnessModelsEpoch: 0, // bumped when Settings refreshes them, so a stale in-flight answer is dropped
    slashCommands: new Map(), // `${harness}\0${cwd}` → { commands, source, error, at } from the harness itself
    slashFetches: new Map(), // in-flight GET /chat/harness-commands, one per harness+cwd
    modelSig: "",      // the harness/model list last painted into the model <select>
    chatSessionId: null,
    resumeFile: null,  // pi session file to continue (set when a recorded session is opened)
    chatBusy: false,
    suppressLive: false, // live preview frozen because the user browsed away mid-run
    chatHistory: [],   // [{role:'user'|'assistant', text, thinking, tools, usage, model, ts, streaming}]
    adding: false,     // inline "add workspace" input is open
    sessions: [],
    teamData: null,    // /agent-team snapshot (teams.yaml + config.json)
    team: null,        // which team's subagents are shown in the right rail
    loadingSid: null,  // session whose events are being fetched into the window
    openSid: null,     // session_id whose transcript is currently shown (timeline target)
    lastOpenCount: null, // event_count of the open session at last load — refetch when it grows
    expandedWs: new Set(loadExpandedWs()),
    collapsedSecs: new Set(loadCollapsedSecs()),
    subOpen: new Set(loadSubOpen()), // expanded subagent groups (default: collapsed)
    footer: null,          // /chat/footer snapshot { branch, thinking, modelMeta, goUsage }
    footerFetchedAt: 0,
    thinkingLevel: null,   // selected thinking level (defaults to footer.thinking)
    acpModes: [],          // modes the ACP harness advertised (session_modes event)
    acpMode: "",           // the mode this chat asked for (session/set_mode)
    acpModeHarness: null,  // which harness those modes belong to
    showThinking: loadBool("scope-chat-show-thinking", false), // global fold/unfold of thought blocks
    view: loadChatView(), // assistant-text render mode: "markdown" | "raw"
    thoughtAutoScroll: loadBool("scope-chat-thought-autoscroll", true), // keep the open Thought block pinned to its newest line
    expandTools: loadBool("scope-chat-expand-tools", false),   // compact chips vs. folded per-call rows (click to open)
    steer: loadBool("scope-chat-steer", false), // send next message mid-run (steer) vs queue until done
    listening: false,   // dictation (speech to text) is recording on the host
    sttInFlight: false, // a stop/transcribe request is pending
    sttTimer: null,     // interval id driving the recording clock
    sttStartedAt: 0,    // ms epoch the current recording began
    sttMaxSeconds: 120, // server clip cap — the client auto-stops just after it
    sttInfo: null,      // /chat/stt/status snapshot (hasApiKey, recorderAvailable…)
    sttInfoCwd: null,   // workspace that snapshot was fetched for
    sttFetching: false,
    listenBase: "",     // composer text before the dictated span
    listenTail: "",     // composer text after the dictated span
    attachments: [],    // composer attachments: [{ id, name, path, kind }] — path is what the prompt sends
    attachSeq: 0,       // monotonic id source for attachment chips
    customWs: loadCustomWs(), // union of chat workspaces seen across projects (sidebar display cache)
    threads: new Map(),   // thread id → thread (one per chat conversation, keyed by session id or "free:<cwd>")
    curId: null,          // id of the thread currently shown in the canvas
    liveRuns: new Map(),  // sessionId → /chat/status run (live runs on the server)
    liveRunsAt: 0,        // when that snapshot was taken
    liveAdopting: new Set(), // session ids whose attach is in flight (no double adopt)
  };

  // ─── Per-session threads ──────────────────────────────────────────────────
  // Every conversation the user can chat in is an independent THREAD with its
  // own pi subprocess on the server (keyed by its session id) and its own
  // message list, busy state and live stream. One thread is visible at a time
  // (the canvas); the others keep RUNNING in the background — their streams
  // still arrive and update their messages, they just don't touch the DOM
  // until you switch back, at which point live streaming resumes. Typing in a
  // busy thread queues the message within that thread; typing in an idle
  // thread starts a fresh turn there. Nothing waits on another session.
  function makeThread(id, kind, sid) {
    return {
      id,                // map key: the session id, or "free:" + workspace
      kind,              // "free" (new conversation) | "session" (recorded session)
      sid: sid || null,  // recorded session id (free threads adopt one once recorded)
      workspace: CH.workspace,
      key: null,         // server subprocess key (the session id for session threads)
      resumeFile: null,  // pi session file to continue
      firstPrompt: null, // first user prompt text (free thread — matches its recorded row)
      adopted: false,    // free thread already matched to its recorded session row
      history: [],       // [{role, text, thinking, tools, usage, model, ts, streaming}]
      busy: false,       // a turn is streaming on this thread
      gen: 0,            // turn generation guard (a newer turn supersedes an older finalize)
      live: null,        // { m, isFirst, queue, after } while busy
      liveAt: 0,         // last streamed event (stale-run heal, see healStaleRunThreads)
      liveRun: null,     // session id of a run ADOPTED from the server (not sent by this page)
      suppressed: false, // busy but not visible — events update the model only
      dialogs: new Map(),// open extension_ui dialogs for this thread
      pendingCustom: null,
      openSid: null,     // recorded session shown (== sid for session threads)
      lastOpenCount: null,
      loadingSid: null,
      loadGen: 0,        // transcript-load generation (a newer load supersedes an older response)
    };
  }
  function curThread() {
    return CH.threads.get(CH.curId) || null;
  }
  function freeThreadId() {
    return "free:" + (CH.workspace || "");
  }
  // Get or create the workspace's "new conversation" thread.
  function freeThread(ws) {
    const id = "free:" + (ws || "");
    let t = CH.threads.get(id);
    if (!t) {
      t = makeThread(id, "free", null);
      t.workspace = ws || null;
      CH.threads.set(id, t);
    }
    return t;
  }
  // Get or create a recorded-session thread.
  function sessionThread(sid, resumeFile, workspace) {
    let t = CH.threads.get(sid);
    if (!t) {
      t = makeThread(sid, "session", sid);
      t.workspace = workspace || CH.workspace;
      t.resumeFile = resumeFile || null;
      t.openSid = sid;
      CH.threads.set(sid, t);
    }
    return t;
  }
  // Bind the visible canvas to a thread: mirror its state into the singleton
  // CH fields the rest of the UI reads, so rendering/persistence keep working
  // unchanged on the current thread.
  function bindThread(t) {
    if (!t) return;
    CH.curId = t.id;
    CH.chatHistory = t.history;
    CH.chatSessionId = t.key;
    CH.resumeFile = t.resumeFile;
    CH.chatBusy = t.busy;
    CH.suppressLive = t.suppressed;
    CH.openSid = t.openSid;
    CH.loadingSid = t.loadingSid;
    CH.lastOpenCount = t.lastOpenCount;
  }
  // Keep the singleton mirrors in sync after a thread's state changed in place.
  function syncCurThread() {
    const t = curThread();
    if (!t) return;
    CH.chatHistory = t.history;
    CH.chatSessionId = t.key;
    CH.chatBusy = t.busy;
    CH.suppressLive = t.suppressed;
    CH.openSid = t.openSid;
    CH.loadingSid = t.loadingSid;
    CH.lastOpenCount = t.lastOpenCount;
  }
  // How far a recorded session's start may sit from a live conversation's first
  // message for it to still count as that conversation's recording. A session
  // that began much earlier cannot be the one a prompt typed just now belongs
  // to, even if it shares the opening line.
  const ADOPT_FRESH_MS = 60 * 60 * 1000;
  // While a turn is still streaming, its row must be the conversation's OWN
  // recording — and that row is created by the conversation's first prompt, so
  // its first event can never sit meaningfully before the send. A small
  // tolerance absorbs event/clock jitter; an older same-prompt session is
  // rejected. Idle adoption keeps the looser ADOPT_FRESH_MS window because a
  // restored conversation's in-memory start can sit well before its row.
  const ADOPT_NOT_OLDER_MS = 5000;
  // The opening prompt of a free thread (the text pi records as first_msg).
  function threadFirstPrompt(t) {
    return (t.history.find((m) => m.role === "user")?.text || t.firstPrompt || "")
      .slice(0, 200).trim();
  }
  // The recorded row that IS a free thread's conversation: same workspace, not
  // a subagent, same opening prompt — and when several sessions share that
  // prompt, whichever STARTED closest to when this conversation was sent.
  // Matching by list order alone could adopt an unrelated same-prompt session,
  // which then showed the live conversation as that session's transcript (and
  // sent its prompts to the wrong session file).
  //
  // `requireNotOlder` is the streaming-turn mode: a live thread may only bind a
  // row that did not start before the conversation (see ADOPT_NOT_OLDER_MS),
  // which is exactly its own recording. Without it, a streaming turn could be
  // aliased to an older same-prompt session because the real row had not been
  // polled in yet.
  function matchRecordedRow(t, requireNotOlder = false) {
    const want = threadFirstPrompt(t);
    if (!want) return null;
    const started = t.history[0]?.ts || 0;
    let best = null;
    let bestScore = Infinity;
    for (const s of CH.sessions) {
      if (s.cwd !== t.workspace || s.parent_session_id) continue;
      if (String(s.first_msg || "").slice(0, 200).trim() !== want) continue;
      // A row already serving another thread is taken.
      const claimed = CH.threads.get(s.session_id);
      if (claimed && claimed !== t) continue;
      const ft = Date.parse(s.first_ts || "") || 0;
      if (requireNotOlder) {
        // No timestamps means we cannot prove this row belongs to the live
        // conversation, so it is left to a dedicated session thread.
        if (!started || !ft || ft < started - ADOPT_NOT_OLDER_MS) continue;
      } else if (started && ft && Math.abs(ft - started) > ADOPT_FRESH_MS) {
        // A session that clearly predates this conversation cannot be its
        // recording, even when it opens with the same prompt.
        continue;
      }
      const score = started && ft ? Math.abs(ft - started) : 0;
      if (score < bestScore) { best = s; bestScore = score; }
    }
    return best;
  }
  // Find the thread serving a recorded session: an existing session thread, or
  // a free thread whose conversation got recorded under that id. Only aliases
  // when THIS row is genuinely the recording of that conversation (see
  // matchRecordedRow) — otherwise the caller builds a dedicated session thread.
  function threadForSid(sid) {
    if (!sid) return null;
    if (CH.threads.has(sid)) return CH.threads.get(sid);
    const row = CH.sessions.find((s) => s.session_id === sid);
    if (!row) return null;
    // A subagent session is never a free thread's own conversation — the
    // match below is by first prompt, and a subagent can share it. Return null
    // so the caller creates a dedicated session thread instead of aliasing
    // (and overwriting) a workspace conversation.
    if (row.parent_session_id) return null;
    if (!String(row.first_msg || "").trim()) return null;
    for (const t of CH.threads.values()) {
      // A streaming thread may still be aliased to the row pi just recorded for
      // it — but ONLY that row. This is what keeps the Stop button (and the live
      // turn) attached when the user opens the streaming session's row: the
      // thread's own row sits at/after its first prompt, while an older
      // same-prompt session is rejected (see matchRecordedRow).
      if (t.kind !== "free" || t.adopted) continue;
      if (t.workspace !== row.cwd) continue;
      if (matchRecordedRow(t, t.busy)?.session_id !== sid) continue;
      t.adopted = true;
      t.sid = sid;
      t.resumeFile = row.session_file || t.resumeFile;
      CH.threads.set(sid, t);
      return t;
    }
    return null;
  }
  // Called on every poll: match un-adopted free threads to the session row pi
  // recorded for them, so opening that row continues the SAME thread/subprocess
  // instead of spawning a second pi on the same session file. A busy thread is
  // matched strictly (its own row only) so its live stream and Stop button stay
  // reachable from the row while the turn is still running.
  function adoptFreeThreads() {
    const seen = new Set();
    for (const t of CH.threads.values()) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (t.kind !== "free" || t.adopted) continue;
      const row = matchRecordedRow(t, t.busy);
      if (!row) continue;
      if (CH.threads.has(row.session_id)) continue;
      t.adopted = true;
      t.sid = row.session_id;
      t.resumeFile = row.session_file || t.resumeFile;
      CH.threads.set(row.session_id, t);
    }
  }
  // Drop the session-id aliases a free thread picked up (see threadForSid /
  // adoptFreeThreads). pi records a free conversation under a session id and
  // the rail maps BOTH keys to this ONE thread, so once the thread is reset to a
  // brand-new conversation the stale session key still points at it: reopening
  // that session row showed the new conversation, and prompts sent to either
  // appeared in both. The session row then rebuilds as its own thread.
  function dropThreadAliases(t) {
    if (!t) return;
    for (const [key, val] of [...CH.threads]) {
      if (val === t && key !== t.id) CH.threads.delete(key);
    }
  }
  // (Re)resolve the live DOM pointers of an attached busy thread after the
  // canvas was rendered: children[i] ↔ history[i] by index parity.
  function attachLiveDom(t) {
    if (!t || !t.live || !el.msg) return;
    const mIdx = t.history.indexOf(t.live.m);
    const row = mIdx >= 0 ? el.msg.children[mIdx] : null;
    t.live.body = row ? row.querySelector(".chat-msg-body") : null;
    for (const q of t.live.queue || []) {
      const qi = t.history.indexOf(q.msg);
      q.node = qi >= 0 ? el.msg.children[qi] : null;
    }
    if (t.live.after) {
      const ai = t.history.indexOf(t.live.after.msg);
      t.live.after.node = ai >= 0 ? el.msg.children[ai] : null;
    }
  }
  // Leave a busy thread: freeze its DOM preview, decline any on-screen
  // question (pi must not hang on an invisible card) and keep updating its
  // model in the background.
  function detachThread(t) {
    if (!t || !t.busy) return;
    t.suppressed = true;
    for (const dlg of [...t.dialogs.values()]) {
      if (dlg && dlg.id) void postUiAnswer(dlg.id, { cancelled: true }, t);
    }
    t.dialogs.clear();
    t.pendingCustom = null;
    if (t.live) t.live.body = null;
  }
  // Return to a busy thread (via a workspace or session click): resume live
  // DOM streaming. Mirrors detachThread — clears the freeze so handleChatEvent
  // treats the thread as attached again. Call after renderChat() so the DOM
  // pointers resolve against the freshly rendered rows.
  function attachThread(t) {
    if (!t) return;
    t.suppressed = false;
    if (t.busy && t.live) attachLiveDom(t);
  }

  const el = {};
  // Workspaces whose saved conversation has already been considered for
  // restore. A fresh page load starts with NO workspace selected (the user
  // picks one from the rail), so the snapshot is restored when they pick the
  // workspace it belongs to — never for a different one.
  const restoreTried = new Set();

  function cache() {
    el.ws = $("#chat-workspaces");
    el.wsAdd = $("#chat-ws-add");
    el.agents = $("#chat-agents");
    el.msg = $("#chat-messages");
    el.canvas = document.querySelector(".chat-canvas");
    el.name = $("#chat-name");
    el.sub = $("#chat-sub");
    el.avatar = $("#chat-avatar");
    el.state = $("#chat-header-state");
    el.model = $("#chat-model");
    el.harness = $("#chat-harness");
    el.mode = $("#chat-mode");
    el.modeWrap = $("#chat-mode-wrap");
    el.input = $("#chat-input");
    el.send = $("#chat-send");
    el.hint = $("#chat-composer-hint");
    el.agentCount = $("#chat-agent-count");
    el.headerModel = $("#chat-header-model");
    el.liveDot = $("#chat-live-dot");
    el.scrollDown = $("#chat-scroll-down");
    el.btnNew = $("#chat-new");
    el.btnOpen = $("#chat-open-session");
    el.toggleRight = $("#chat-toggle-right");
    el.composer = $("#chat-composer");
    el.footer = $("#chat-composer-footer");
    el.thinking = $("#chat-thinking");
    el.steer = $("#chat-steer");
    el.stop = $("#chat-stop");
    el.extRun = $("#chat-ext-run");
    el.listen = $("#chat-listen");
    el.attach = $("#chat-attach");
    el.attachInput = $("#chat-attach-input");
    el.attachments = $("#chat-attachments");
    el.slash = $("#chat-slash");
  }

  // ─── Selectors / data ─────────────────────────────────────────────────────
  // pi's background memory summarizer spawns a fresh session for every
  // orchestrator turn; it isn't a user conversation, so keep it out of the
  // workspace session list and agent rails.
  function isChatSession(s) {
    return (s.agent_name || "").toLowerCase() !== "memory-summarizer";
  }

  function workspaces() {
    // Null-prototype map: a cwd literally named "__proto__" must be a normal key,
    // not a prototype write (rail.js already uses Object.create(null)).
    const map = Object.create(null);
    for (const s of CH.sessions) {
      const cwd = s.cwd || "(unknown)";
      (map[cwd] = map[cwd] || []).push(s);
    }
    // Custom (session-less) workspaces: the union of every project's list we've
    // seen, minus removals — stable across workspace switches and reloads.
    const custom = (CH.customWs?.list || []).filter((cwd) => !(CH.customWs?.removed || []).includes(cwd));
    for (const cwd of custom) if (!map[cwd]) map[cwd] = [];
    return Object.keys(map)
      .sort((a, b) => (a === "(unknown)" ? 1 : b === "(unknown)" ? -1 : a.localeCompare(b)));
  }

  function wsSessions(cwd) {
    return CH.sessions.filter((s) => (s.cwd || "(unknown)") === cwd);
  }

  // ─── Public hooks (called from app.js) ────────────────────────────────────
  // Cheap signature of the session list + active team, used to skip full rail
  // rebuilds when the poll has nothing new to show.
  let railSig = null;
  // Last markup written to each rail — a re-render that produces identical HTML
  // is skipped entirely (an innerHTML swap re-creates every node for nothing).
  let wsRailHtml = null;
  let agentsRailHtml = null;
  // The 30s footer tick interval, owned by the view lifecycle (startFooterTicker).
  let footerTimer = null;
  function chatRailSig() {
    const ss = CH.sessions;
    let h = ss.length;
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i];
      h = ((h * 31 + (s.event_count || 0)) | 0);
      h = ((h * 31 + (s.last_ts || 0)) | 0);
    }
    return h + ":" + (CH.teamData?.activeTeam || "");
  }

  function onSessions() {
    CH.sessions = (state.sessions || []).filter(isChatSession);
    // A free conversation's recorded row may have just appeared — match it to
    // the free thread so opening it continues the same subprocess.
    adoptFreeThreads();
    loadAgentTeam();
    renderComposerModel();
    // Rebuild the workspace + agent rails only when their data actually changed
    // (new sessions, new events, team switch). The poll fires every few seconds
    // and full rail rebuilds are expensive DOM churn otherwise.
    const sig = chatRailSig();
    if (sig !== railSig) {
      railSig = sig;
      renderWorkspaces();
      renderAgents();
    }
    // Header state reflects the CURRENT thread's busy flag (background threads
    // don't affect the visible one). The message list itself only changes
    // through explicit actions / streams, which re-render on their own.
    updateHeader();
    updateScrollDown();
    attemptRestore();
    // A run can be live on the server without this page knowing (a reload just
    // lost it, or another tab started it) — recover it on every poll.
    void syncLiveRuns();
    refreshOpenSession();
  }

  // True only for the boot-time delivery of this view's missed `onShow`
  // (plugins.js `ready`): that is not a user switching views.
  let bootShow = false;

  function onView() {
    CH.sessions = (state.sessions || []).filter(isChatSession);
    adoptFreeThreads();
    // The header's sidebar toggle is the chat view's collapse control; label it
    // for the rail's current state (other views relabel it for the aside).
    window.__chatSyncSidebarToggle?.();
    syncHarnessChrome();
    loadAgentTeam();
    renderWorkspaces();
    renderAgents();
    renderComposerModel();
    renderChat();
    attemptRestore();
    // Coming back to the view: re-attach to a run that is still live (the page
    // was reloaded, or the run outlived this thread's stream).
    void syncLiveRuns();
    refreshOpenSession();
    startFooterTicker();
    // Returning to the Chat view should land ready to type: the view switch is
    // an explicit user action, and the composer is the primary surface here.
    // Not for the boot delivery though — a reload must not yank focus away
    // (the caret-repaint cycle blurs the document first).
    if (CH.workspace && !bootShow) focusComposer();
  }

  // Elapsed / branch / go-usage keep ticking while Chat is on screen: a full
  // footer re-render + refresh every 30s, skipping a hidden tab. Bound to the
  // view lifecycle (started on show, cleared on hide) so the timer never fires
  // network requests while the user is on another view.
  function startFooterTicker() {
    if (footerTimer) return;
    footerTimer = setInterval(() => {
      if (document.hidden) return;
      renderChatFooter();
      fetchChatFooter();
    }, 30000);
  }
  function stopFooterTicker() {
    if (footerTimer) { clearInterval(footerTimer); footerTimer = null; }
  }

  // ─── Workspace rail (left) ────────────────────────────────────────────────
  // pi status helpers + the workspace/session markup live in rail.js
  // (SCOPE.WorkspaceRail.*) and are shared with the global sidebar rail.
  function renderWorkspaces() {
    if (!el.ws) return;
    const ws = workspaces();
    const canBrowse = typeof window.scopeNative?.pickDirectory === "function";
    let html = "";
    if (CH.adding) html += Rail.renderAddRow("chat", canBrowse);
    if (!ws.length && !CH.adding) {
      const empty =
        '<div class="chat-rail-empty">No workspaces yet.<br>Add a directory or run a pi agent to start streaming.</div>' +
        html;
      if (wsRailHtml === empty) return;
      wsRailHtml = empty;
      el.ws.innerHTML = empty;
      return;
    }
    for (const cwd of ws) {
      const sessions = wsSessions(cwd);
      const expanded = CH.expandedWs.has(cwd);
      html += Rail.renderWorkspaceRow({ cwd, sessions, active: CH.workspace === cwd, expanded });
      // Build the parent/child tree straight from the workspace's sessions.
      // No pre-nesting pass: ordering children after a parent that sorts
      // earlier in the poll (active subagents have newer last_ts than the
      // orchestrator) used to emit each child TWICE — once in its own right
      // and again under the parent — doubling the fold rows while a run
      // streamed. buildSessionTree groups by parent id itself.
      const tree = Rail.buildSessionTree(sessions);
      html += `<div class="chat-ws-children"${expanded ? "" : ' style="display:none"'}>` +
        Rail.renderSessionTree(tree, { subOpen: CH.subOpen }) + `</div>`;
    }
    // Skip the write when the markup is identical (the poll re-renders the
    // rail every 10s): an innerHTML swap would throw away every node — and
    // with it the focus ring on the inline add-row input — for nothing.
    if (wsRailHtml === html) return;
    // The add-row's typed value lives only in the DOM (not in the markup), so
    // carry it across the swap — a background session event changing the rail
    // while the user types a path used to wipe what they had entered.
    const prevAdd = CH.adding ? document.getElementById("chat-ws-add-input")?.value : null;
    wsRailHtml = html;
    el.ws.innerHTML = html;
    if (CH.adding) {
      const inp = document.getElementById("chat-ws-add-input");
      if (inp) {
        if (prevAdd) inp.value = prevAdd;
        inp.focus();
      }
    }
  }

  // Expand/collapse a workspace's session list (its caret).
  function toggleWs(cwd) {
    if (CH.expandedWs.has(cwd)) CH.expandedWs.delete(cwd);
    else CH.expandedWs.add(cwd);
    saveExpandedWs();
    renderWorkspaces();
  }

  // Expand/collapse a main session's subagent group (default: collapsed).
  function toggleSubs(sid) {
    if (!sid) return;
    if (CH.subOpen.has(sid)) CH.subOpen.delete(sid);
    else CH.subOpen.add(sid);
    saveSubOpen();
    renderWorkspaces();
  }

  // Drop a thread's recorded-session view so the canvas shows that thread's own
  // conversation instead of a transcript. pi records a free conversation under a
  // session id, and the rail aliases both keys to this ONE thread — so a
  // workspace click could rebind a thread still sitting in "viewing session S"
  // mode and reopen that transcript, which is exactly what selecting a
  // workspace must never do. The messages and the resume file are kept: an
  // adopted free thread IS the recorded conversation, and the next prompt has to
  // keep continuing it rather than fork a second pi on the same session file.
  // Returns whether a session view was actually dropped.
  function clearSessionView(t) {
    if (!t || t.openSid == null) return false;
    t.openSid = null;
    t.loadingSid = null;
    t.lastOpenCount = null;
    return true;
  }

  // Replace a hint left over from a transcript ("N messages from session")
  // with one that describes the conversation now on screen.
  function setConversationHint(t) {
    if (!el.hint) return;
    const n = t.history.length;
    setHint(n ? `${n} message${n === 1 ? "" : "s"} in this conversation — type to continue` : "", "");
  }

  // Return the canvas to a workspace's own conversation (its free thread) —
  // e.g. after browsing a recorded session, clicking the active workspace row
  // brings you back to the chat you were having there, resuming its live
  // stream if it's still running.
  function showFreeConversation(cwd) {
    const prev = curThread();
    const t = freeThread(cwd);
    if (prev && prev !== t) detachThread(prev);
    const wasSessionView = clearSessionView(t);
    bindThread(t);
    renderAgents(); // the open-session highlight follows the canvas
    updateHeader();
    renderChat();
    attachThread(t); // resume live streaming if this thread is still running
    if (wasSessionView) setConversationHint(t);
    // Clicking a workspace is a request to chat there — including when it is
    // already the active row. Make sure a pi session is armed: the workspace's
    // session may have been dropped (e.g. its recorded session was deleted from
    // the Single view), and without this the box showed with nothing behind it
    // until the user clicked "New session". Idempotent while one is live.
    ensureChatSession();
    focusComposer();
  }

  // Ask the host file manager for a directory (Electron only).
  async function browseForWorkspace() {
    if (typeof window.scopeNative?.pickDirectory !== "function") return;
    try {
      const dir = await window.scopeNative.pickDirectory();
      if (dir) submitAddWorkspace(dir);
    } catch { /* dialog failed — fall back to manual entry */ }
  }

  // ─── Rail interaction (event delegation) ──────────────────────────────────
  // Both rails are rebuilt whenever their data changes. Wiring per-node
  // listeners on every rebuild allocated a closure per row and ran a
  // querySelector pass per selector, and had to be re-run on each write; one
  // delegated listener per rail container does the same dispatch and is
  // attached exactly once, so a rail render is a single innerHTML write.
  // Most specific target first — session rows and the fold row sit inside the
  // children container, and the remove/caret affordances inside the workspace
  // row (previously guarded with stopPropagation).
  function wireRailDelegation() {
    if (el.ws) {
      el.ws.addEventListener("click", (e) => {
        const del = e.target.closest(".ws-sess-del");
        if (del) { deleteChatSession(del.dataset.del); return; }
        const sess = e.target.closest(".ws-sess");
        if (sess) { loadSessionChat(sess.dataset.sid); return; }
        const fold = e.target.closest(".ws-sess-fold");
        if (fold) { toggleSubs(fold.dataset.fold); return; }
        const remove = e.target.closest(".chat-ws-remove");
        if (remove) { removeWorkspace(remove.dataset.remove); return; }
        const caret = e.target.closest(".chat-ws-caret");
        if (caret) { toggleWs(caret.closest(".chat-ws")?.dataset.cwd); return; }
        if (e.target.closest("#chat-ws-browse")) { void browseForWorkspace(); return; }
        const row = e.target.closest(".chat-ws");
        if (!row) return;
        const cwd = row.dataset.cwd;
        if (CH.workspace !== cwd) selectWorkspace(cwd);
        else showFreeConversation(cwd);
      });
      el.ws.addEventListener("keydown", (e) => {
        if (!e.target.closest("#chat-ws-add-input")) return;
        if (e.key === "Enter") { e.preventDefault(); submitAddWorkspace(); }
        else if (e.key === "Escape") { e.preventDefault(); CH.adding = false; renderWorkspaces(); }
      });
    }
    if (el.agents) {
      el.agents.addEventListener("click", (e) => {
        const head = e.target.closest(".at-sec-head");
        if (head) { toggleSection(head.dataset.sec); return; }
        const team = e.target.closest(".at-chip[data-team]");
        if (team) { CH.team = team.dataset.team; postTeam({ action: "setTeam", team: team.dataset.team }); return; }
        // The card wraps a decorative toggle button; either hit toggles it.
        const card = e.target.closest(".at-card[data-action]");
        if (card) { postTeam({ action: card.dataset.action }); return; }
        const tool = e.target.closest(".at-chip[data-tool]");
        if (tool) { postTeam({ action: "toggleTool", tool: tool.dataset.tool }, { liveConfig: true }); return; }
        const skill = e.target.closest(".at-chip[data-dir]");
        if (skill) { postTeam({ action: "toggleSkill", dir: skill.dataset.dir }); return; }
        const sub = e.target.closest(".at-chip.sub[data-agent]");
        if (sub) {
          const name = sub.dataset.agent || "";
          const off = new Set(CH.teamData?.disabledAgents || []).has(name.toLowerCase());
          // Duty is per team: the rail lists the active team's subagents, so
          // its toggle names that team (and leaves the same-named member of
          // every other team alone).
          postTeam({ action: "toggleAgent", agent: name, team: CH.teamData?.activeTeam || "", disabled: !off });
          return;
        }
        const sidChip = e.target.closest(".at-chip[data-sid]");
        if (sidChip) loadSessionChat(sidChip.dataset.sid);
      });
    }
  }

  // Navigate to a session's timeline (single view) — mirrors the pi session
  // tree. selectSession is exposed by app.js; setView switches out of chat.
  function openSession(sid) {
    if (!sid) return;
    if (typeof window.SCOPE?.selectSession === "function") window.SCOPE.selectSession(sid);
    if (typeof window.setView === "function") window.setView("single");
  }

  // Delete a session from the workspace rail. The actual delete (confirm +
  // DELETE + main-sidebar re-render) lives in the app; on success the app calls
  // __chatOnSessionDeleted, which runs forgetChatSession below.
  function deleteChatSession(sid) {
    if (typeof window.SCOPE?.deleteSession !== "function") return;
    void window.SCOPE.deleteSession(sid);
  }

  // Forget a recorded session that was deleted anywhere in the UI (the rail
  // here, or the Single view's sidebar). Idempotent — safe to run twice.
  // Clears any open transcript, kills the session's pi subprocess and drops its
  // thread so a deleted conversation can't keep streaming into the UI.
  function forgetChatSession(sid) {
    if (!sid) return;
    const cur = curThread();
    const visible = !!cur && cur.openSid === sid;
    const dead = CH.threads.get(sid);
    killChatKey(dead?.key);
    CH.threads.delete(sid);
    // A workspace conversation can be aliased to this row (pi recorded it under
    // this id). Unbind it instead of leaving it stuck on a session that no
    // longer exists: it is the workspace's own conversation again, with no
    // subprocess and no resume target, so it can re-adopt to the next row pi
    // records for it rather than forking a second pi on the same file.
    if (dead && dead.kind === "free") {
      dead.sid = null;
      dead.adopted = false;
      dead.key = null;
      dead.resumeFile = null;
      if (curThread() === dead) syncCurThread();
    }
    if (visible) {
      // The deleted session was on screen: drop the canvas back to the
      // workspace's blank conversation and re-arm a fresh pi session so the
      // composer is immediately usable instead of pointed at a dead key.
      killChatKey(cur.key);
      CH.threads.delete(cur.id);
      bindThread(freeThread(CH.workspace));
      renderChat();
      updateHeader();
      ensureChatSession();
    }
    CH.sessions = (state.sessions || []).filter(isChatSession);
    railSig = chatRailSig();
    renderWorkspaces();
    renderAgents();
  }

  // Every recorded session was just wiped from the store (the Single view's
  // "Clear all agents"). Chat holds its own thread/subprocess state, so the
  // streaming turn's stuck "busy" flag and its now-orphaned subprocess key used
  // to keep the composer hostage — New disabled and every message queued to a
  // conversation that no longer existed. Kill the subprocesses, forget every
  // thread and re-arm the open workspace's own fresh conversation.
  function forgetAllChatSessions() {
    for (const t of new Set(CH.threads.values())) killChatKey(t.key);
    CH.threads.clear();
    clearSnapshot();
    if (CH.workspace) {
      const t = freeThread(CH.workspace);
      bindThread(t);
      ensureChatSession();
      renderChat();
      updateHeader();
      renderChatFooter();
      focusComposer();
    } else {
      CH.curId = null;
      CH.chatHistory = [];
      CH.chatSessionId = null;
      CH.resumeFile = null;
      CH.chatBusy = false;
      CH.suppressLive = false;
      CH.openSid = null;
      CH.loadingSid = null;
      CH.lastOpenCount = null;
      renderChat();
      updateHeader();
    }
    CH.sessions = (state.sessions || []).filter(isChatSession);
    railSig = chatRailSig();
    renderWorkspaces();
    renderAgents();
  }

  async function submitAddWorkspace(picked) {
    const input = document.getElementById("chat-ws-add-input");
    const err = document.getElementById("chat-ws-add-err");
    const p = (picked ?? (input?.value || "")).trim();
    if (!p) { CH.adding = false; renderWorkspaces(); return; }
    try {
      const before = new Set(CH.customWs?.list || []);
      const { res, data } = await window.SCOPE.api("/agent-team", {}, { action: "addWorkspace", path: p, cwd: CH.workspace || "" });
      if (res.ok && data) {
        CH.teamData = data;
        // Re-adding un-hides the workspace in the local union (the server also
        // clears chatWorkspacesRemoved in the project configs it writes).
        CH.customWs.removed = (CH.customWs.removed || []).filter((w) => w !== p);
        if (!CH.customWs.list.includes(p)) CH.customWs.list.push(p);
        saveCustomWs();
        mergeCustomWs(data);
        CH.adding = false;
        renderWorkspaces();
        // Prefer the exact path the user typed when the server echoed it back
        // (the config stores the canonical resolved path, so a relative/symlink
        // input falls back to the first workspace in the response we hadn't
        // seen before, then the typed path). This avoids selecting a random
        // pre-existing workspace that merely sorts first in the response.
        const added = (data.chatWorkspaces || []).find((c) => !before.has(c));
        selectWorkspace((data.chatWorkspaces || []).includes(p) ? p : (added || p));
      } else if (err) {
        err.textContent = data?.error || `HTTP ${res.status}`;
      } else {
        // Added from the native picker (no typed row on screen): re-open the row
        // so the failure is visible instead of a silent no-op.
        CH.adding = true;
        renderWorkspaces();
        const box = document.getElementById("chat-ws-add-err");
        if (box) box.textContent = data?.error || `HTTP ${res.status}`;
      }
    } catch (e) {
      if (err) err.textContent = String(e?.message || e);
    }
  }

  async function removeWorkspace(cwd) {
    const sessions = wsSessions(cwd);
    const name = (cwd || "").split("/").filter(Boolean).pop() || cwd;
    // Removing a workspace also deletes its sessions + events from the store
    // (the server does it in the same request), so confirm the destructive part
    // once up front.
    if (sessions.length && !confirm(
      `Remove "${name}"?\n\n` +
      `This permanently deletes its ${sessions.length} recorded session${sessions.length === 1 ? "" : "s"} ` +
      `and events from the database. This cannot be undone.`
    )) return;
    try {
      const { res, data } = await window.SCOPE.api("/agent-team", {}, { action: "removeWorkspace", path: cwd, cwd: CH.workspace || "" });
      if (res.ok && data) {
        CH.teamData = data;
        mergeCustomWs(data);
      }
      // Drop the removed workspace from the local union regardless of the
      // server response so the sidebar hides it immediately and forever.
      CH.customWs.list = (CH.customWs.list || []).filter((w) => w !== cwd);
      if (!CH.customWs.removed.includes(cwd)) CH.customWs.removed.push(cwd);
      saveCustomWs();
    } catch { /* server unreachable — re-render from local state below */ }
    // Stop any pi subprocesses that were running here and forget their threads,
    // so a session that was just deleted can't keep streaming into the UI.
    for (const s of sessions) {
      killChatKey(CH.threads.get(s.session_id)?.key);
      CH.threads.delete(s.session_id);
    }
    killChatKey(CH.threads.get("free:" + cwd)?.key);
    CH.threads.delete("free:" + cwd);
    // The workspace's sessions are gone from the DB — drop them from the local
    // snapshot and forget a saved conversation that belonged to this cwd.
    CH.sessions = CH.sessions.filter((s) => (s.cwd || "(unknown)") !== cwd);
    try {
      const snap = JSON.parse(localStorage.getItem(SNAP_KEY) || "null");
      if (snap && snap.cwd === cwd) clearSnapshot();
    } catch {}
    const wasActive = CH.workspace === cwd;
    if (wasActive) {
      // Back to the "Select a workspace" state — the user picks the next one
      // rather than having one loaded for them.
      CH.workspace = null;
      CH.curId = null;
      CH.chatHistory = [];
      clearAttachments();
      CH.chatSessionId = null;
      CH.resumeFile = null;
      CH.chatBusy = false;
      CH.suppressLive = false;
      CH.openSid = null;
      CH.loadingSid = null;
      CH.lastOpenCount = null;
      persistWorkspace();
      updateHeader();
      renderChat();
    }
    // Keep the app-wide snapshot (breadcrumb, other views) in step too: the
    // workspace's sessions are gone from the DB even though the next poll would
    // not arrive for a few seconds.
    if (state && Array.isArray(state.sessions)) {
      state.sessions = state.sessions.filter((s) => (s.cwd || "(unknown)") !== cwd);
    }
    renderWorkspaces();
    renderAgents();
    window.SCOPE.renderSessions?.();
    // The shared working directory followed the removed workspace. Clear it
    // rather than leave Files/Git/Terminal pointed at a directory the app no
    // longer lists — and do it in place. A full document reload here used to
    // reset the app's window/rail geometry for what is just a list change.
    if ((wasActive || state?.cwd === cwd) && typeof window.__setCwd === "function") window.__setCwd("");
  }

  // ─── Agent-team rail (right) ─────────────────────────────────────────────
  let teamFetchedAt = 0;
  // The team snapshot object the rails were last rendered from. Comparing the
  // reference is O(1); this used to JSON.stringify the whole snapshot on every
  // poll just to detect a replacement that the assignment sites already know
  // about.
  let teamDataRef = null;
  async function loadAgentTeam() {
    // The /agent-team snapshot changes rarely; throttle the fetch so the poll
    // doesn't hammer the server.
    const now = Date.now();
    if (teamFetchedAt && now - teamFetchedAt < 15000) {
      // A writer replaced the snapshot since the last render (add/remove
      // workspace, a team toggle) — refresh the rails without re-fetching.
      if (CH.teamData && CH.teamData !== teamDataRef) {
        teamDataRef = CH.teamData;
        renderAgents();
        renderWorkspaces();
      }
      return;
    }
    teamFetchedAt = now;
    // agent-team config is per project: fetch the currently open chat
    // workspace's .pi/settings (the server falls back to the last project
    // when no workspace is selected yet).
    const params = CH.workspace ? { cwd: CH.workspace } : {};
    const { res, data } = await window.SCOPE.api("/agent-team", params);
    if (res.ok && data) {
      CH.teamData = data;
      mergeCustomWs(data);
    }
    teamDataRef = CH.teamData || null;
    renderAgents();
    renderWorkspaces();
  }

  // Persist a sidebar toggle via POST /agent-team, then reload the snapshot.
  // Toggles write the CURRENT chat workspace's project config (cwd) — pi's
  // agent-team config is per project now.
  async function postTeam(body, opts) {
    let ok = false;
    try {
      const { res, data } = await window.SCOPE.api("/agent-team", {}, { ...body, cwd: CH.workspace || "" });
      if (res.ok && data) {
        CH.teamData = data;
        mergeCustomWs(data);
        ok = true;
      }
    } catch { /* server unreachable — keep last snapshot */ }
    renderAgents();
    if (ok) rearmChatAfterConfigChange(opts);
  }

  // Team/mode/memory/skills toggles only affect a pi subprocess that boots
  // AFTER the change — a running `pi --mode rpc` read the agent-team config at
  // startup and never re-reads it. So a successful toggle re-arms the chat
  // session the same way the model dropdown does:
  //   • idle pre-spawn (no conversation yet): kill it and re-pre-spawn so the
  //     very next prompt runs under the freshly written config;
  //   • live conversation in progress: push the current model/thinking into the
  //     running subprocess via RPC (set_model / set_thinking_level) so those
  //     settings apply in place without killing the thread — harness-level
  //     settings (mode/memory/team) that pi only reads at boot still land on
  //     the next new session, which we surface in the hint.
  // Tool toggles are the exception: the agent-team extension inside the running
  // pi subprocess watches agent-team-config.json and re-applies its active tool
  // allowlist when skipOrchestratorTools changes (opts.liveConfig), so they
  // apply in place on the next turn — no respawn, no new session.
  function rearmChatAfterConfigChange(opts) {
    opts = opts || {};
    if (!CH.workspace) return;
    if (CH.chatBusy || CH.chatHistory.length) {
      if (CH.chatSessionId) {
        if (opts.liveConfig) {
          // Tools are re-applied by the extension inside the running
          // subprocess; nothing to push or restart.
          if (el.hint) setHint("⚙ tools updated — applies on the next turn", "");
        } else {
          // Refresh the composer footer first (it re-reads settings.json's new
          // default model/thinking), so the push reflects the freshly written
          // default when the user hasn't overridden it in the composer.
          void (async () => {
            await fetchChatFooter(true);
            renderComposerThinking();
            await pushLivePrefs(CH.chatModel, CH.thinkingLevel);
          })();
          if (el.hint) setHint("⚙ model/thinking applied to this chat; mode/team settings land on a new session", "");
        }
      } else if (el.hint) {
        setHint("⚙ team settings apply to a new chat session", "");
      }
      return;
    }
    if (!CH.chatSessionId) return; // nothing pre-spawned — next send spawns fresh anyway
    if (opts.liveConfig) return; // idle pre-spawn picks the change up live too — no respawn needed
    void (async () => {
      await killCurrentChatSession();
      ensureChatSession();
    })();
  }

  // Push the composer's model + thinking into the running pi subprocess so a
  // Settings change takes effect on the live agent (no respawn, context intact).
  // Falls back to the composer's current selection when either is unset so the
  // live session never gets a blank pref.
  async function pushLivePrefs(model, thinkingLevel) {
    const sid = CH.chatSessionId;
    if (!sid) return;
    const effModel = model || CH.chatModel || "";
    const effLevel = thinkingLevel || CH.thinkingLevel || CH.footer?.thinking || "";
    try {
      await fetch(window.apiUrl("/chat/prefs"), {
        method: "POST",
        headers: { ...window.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: sid,
          model: effModel,
          thinkingLevel: effLevel,
        }),
      });
    } catch { /* server unreachable — prefs re-push on the next prompt anyway */ }
  }

  function atSection(key, title, bodyHtml, opts) {
    opts = opts || {};
    const collapsed = CH.collapsedSecs.has(key);
    const caret = collapsed ? "▸" : "▾";
    return (
      `<div class="at-sec${collapsed ? " collapsed" : ""}" data-sec="${key}">` +
      `<div class="at-sec-head" data-sec="${key}" title="${opts.hint ? esc(opts.hint) : "Click to collapse"}">` +
      `<span class="at-caret">${caret}</span>` +
      `<span class="at-sec-title">${title}</span>` +
      (opts.count != null ? `<span class="at-sec-count">${opts.count}</span>` : "") +
      `</div>` +
      `<div class="at-sec-body"${collapsed ? ' style="display:none"' : ""}>${bodyHtml}</div>` +
      `</div>`
    );
  }

  function toggleSection(key) {
    if (CH.collapsedSecs.has(key)) CH.collapsedSecs.delete(key);
    else CH.collapsedSecs.add(key);
    saveCollapsedSecs();
    renderAgents();
  }

  // The whole agent-team view (orchestrator, teams, subagents, mode & memory)
  // is driven by pi's agent-team extension. It only shows when that extension
  // is available (its file exists on disk) AND enabled in settings.json, and
  // the harness "agent team enabled" master switch (agent-team-config.json
  // `enabled`, default on) is on. Anything less and the sidebar falls back to
  // the plain session list instead of showing team UI that isn't running.
  function teamHarnessOn(td) {
    if (!td) return true; // snapshot not loaded yet — keep the default until we know
    if (td.enabled === false) return false;
    return (td.extensions || []).some((ex) =>
      ex.available && ex.enabled && (ex.name === "agent-team" || /agent-team/.test(ex.path || ""))
    );
  }

  // The right rail's header chrome is agent-team specific — the "Agent Team"
  // label and its collapse toggle. When the team harness is off the rail just
  // lists sessions, so drop the toggle and retitle it.
  function applyRailHeader(teamsOn) {
    if (el.toggleRight) el.toggleRight.style.display = teamsOn ? "" : "none";
    const title = document.querySelector("#chat-agent-rail .chat-rail-title");
    if (title) title.textContent = teamsOn ? "Agent Team" : "Agents";
  }

  function renderAgents() {
    if (!el.agents) return;
    const td = CH.teamData;
    const teamsOn = teamHarnessOn(td);
    applyRailHeader(teamsOn);
    // The dictation mic is gated on the speech-to-text extension's enable
    // state, which lives in this same snapshot.
    renderSttButton();
    if (!td || !teamsOn || !td.teamsOrder || !td.teamsOrder.length) {
      renderAgentSessions();
      return;
    }

    const teams = td.teams || {};
    const teamNames = td.teamsOrder || Object.keys(teams);
    const activeTeam = td.activeTeam && teams[td.activeTeam] ? td.activeTeam : teamNames[0];
    const viewedTeam = CH.team && teams[CH.team] ? CH.team : activeTeam;
    const mode = td.mode || "standard";
    const memModel = td.memoryModel;
    const memActive = td.memoryActive;
    const disabled = new Set(td.disabledAgents || []);
    const wsSessionsArr = CH.workspace ? wsSessions(CH.workspace) : CH.sessions;
    const orch = wsSessionsArr.find((s) => (s.agent_name || "").toLowerCase() === "orchestrator") || wsSessionsArr[0];
    if (el.agentCount) el.agentCount.textContent = wsSessionsArr.length;

    let html = "";

    const orchSt = orch ? S.subagentStatus(orch) : "gray";

    // The orchestrator's skills: membership is persisted in
    // agent-team-config.json `orchestratorSkills`. A subagent's skills are its
    // own `agents/*.md` `skills:` key — the single source of truth, edited in
    // Settings → Skills / SubAgent — so the Subagents section below has no skill
    // list of its own.
    const skills = td.skills || [];
    const skillItem = (sk, on) =>
      `<div class="at-chip${on ? " on" : ""}" data-dir="${esc(sk.dir)}" title="${esc(sk.name)}${sk.description ? " — " + esc(sk.description) : ""}">` +
      `<span class="at-chip-dot"></span>` +
      `<span class="at-chip-name">${esc(sk.name)}</span>` +
      `</div>`;
    // Skills preceded by a single "skills" separator row (label + rule + count).
    const skillGroupsBody = () => {
      if (!skills.length) return "";
      const onCount = skills.filter((sk) => !!sk.orchestrator).length;
      return (
        `<div class="at-group-label"><span>skills</span><span class="at-group-line"></span><span class="at-group-n">${onCount}/${skills.length}</span></div>` +
        skills.map((sk) => skillItem(sk, !!sk.orchestrator)).join("")
      );
    };

    html += atSection("orch", "Agent Team",
      `<div class="at-orch">` +
      `<span class="at-orch-icon"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a4 4 0 0 1 4 4c0 1.1-.45 2.1-1.17 2.83A4 4 0 0 1 18 12.5V14H6v-1.5a4 4 0 0 1 3.17-3.67A3.99 3.99 0 0 1 8 6a4 4 0 0 1 4-4z"/><path d="M6 14v3a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-3"/></svg></span>` +
      `<span class="at-orch-meta"><span class="at-orch-name">Orchestrator</span>` +
      `<span class="at-orch-status status-dot ${orchSt}"></span></span></div>` +
      (skills.length ? `<div class="at-chips">` + skillGroupsBody() + `</div>` : "")
    );

    // Orchestrator tools (what the orchestrator may call), mirroring the pi
    // sidebar's Tools section. Each chip toggles membership in the
    // skipOrchestratorTools denylist (agent-team-config.json); the list itself
    // is rebuilt server-side from captured llm_request tool lists + the denylist.
    const skipTools = new Set((td.skipOrchestratorTools || []).map((t) => String(t).toLowerCase()));
    const tools = td.tools || [];
    const toolItem = (name) => {
      const on = !skipTools.has(String(name).toLowerCase());
      return (
        `<div class="at-chip${on ? " on" : ""}" data-tool="${esc(name)}" title="${esc(name)} — ${on ? "enabled for orchestrator" : "skipped by orchestrator"}">` +
        `<span class="at-chip-dot"></span>` +
        `<span class="at-chip-name">${esc(name)}</span>` +
        `</div>`
      );
    };
    const toolsBody = tools.length
      ? `<div class="at-chips">` + tools.map(toolItem).join("") + `</div>`
      : `<div class="at-dim">No tools observed yet — run a chat to build the list</div>`;
    html += atSection("tools", "Tools", toolsBody, {
      count: tools.length,
      hint: "Tools the orchestrator may call. Click to toggle on/off.",
    });

    html += atSection("mode", "Mode & Memory",
      `<div class="at-mm">` +
      `<div class="at-card mode" data-action="toggleMode" title="Click to toggle mode" role="button" tabindex="0">` +
      `<span class="at-card-ava">${mode === "creative" ? "◆" : "◇"}</span>` +
      `<span class="at-card-body"><span class="at-card-name">Mode</span>` +
      `<span class="at-card-sub">${mode === "creative" ? "Creative" : "Standard"}</span></span>` +
      `<button class="at-toggle${mode === "creative" ? " on" : ""}" type="button" data-mode-toggle title="Toggle mode" aria-pressed="${mode === "creative"}"><span class="at-toggle-knob"></span></button>` +
      `</div>` +
      `<div class="at-card mode" data-action="toggleMemory" title="Click to toggle memory" role="button" tabindex="0">` +
      `<span class="at-card-ava${memActive ? " mem-on" : ""}">⌾</span>` +
      `<span class="at-card-body"><span class="at-card-name">Memory</span>` +
      `<span class="at-card-sub">${memActive ? esc(memModel || "on") : "off"}</span></span>` +
      `<button class="at-toggle${memActive ? " on" : ""}" type="button" data-memory-toggle title="Toggle memory" aria-pressed="${memActive}"><span class="at-toggle-knob"></span></button>` +
      `</div>` +
      `</div>`
    );

    let teamBody = "";
    if (!teamNames.length) teamBody = `<div class="at-dim">No teams defined</div>`;
    else {
      for (const tn of teamNames) {
        const members = teams[tn] || [];
        // Duty is per team: this team's own rows decide, and the running
        // session's off-list only silences the team that is actually active.
        const live = tn === activeTeam;
        const activeCount = members.filter((m) => m.active !== false && !(live && disabled.has((m.name || "").toLowerCase()))).length;
        const isActive = tn === activeTeam;
        const isViewed = tn === viewedTeam;
        teamBody +=
          `<div class="at-chip team${isViewed ? " on" : ""}" data-team="${esc(tn)}" title="${esc(tn)} — ${activeCount}/${members.length} active">` +
          `<span class="at-chip-dot"></span>` +
          `<span class="at-chip-name">${esc(tn)}</span>` +
          `<span class="at-chip-count">${activeCount}/${members.length}</span>` +
          `${isActive ? `<span class="at-card-pill">active</span>` : ""}` +
          `</div>`;
      }
    }
    html += atSection("teams", "Teams", teamBody, { count: teamNames.length });

    const members = teams[viewedTeam] || [];
    let subBody = "";
    if (!members.length) subBody = `<div class="at-dim">No agents loaded</div>`;
    else {
      for (const m of members) {
        const lname = (m.name || "").toLowerCase();
        // A role can own several sessions (repeated dispatches). The chip speaks
        // for the most recently active one, and is highlighted when ANY of them
        // is the transcript on screen — binding to the first name match used to
        // miss the open session whenever an older same-role session sorted
        // first in the poll.
        const roleSessions = wsSessionsArr.filter((s) => (s.agent_name || "").toLowerCase() === lname);
        const sess = roleSessions
          .slice()
          .sort((a, b) => (Date.parse(b.last_ts) || 0) - (Date.parse(a.last_ts) || 0))[0];
        const isDisabled = m.active === false || (viewedTeam === activeTeam && disabled.has(lname));
        const enabled = !isDisabled;
        const st = sess ? S.subagentStatus(sess) : "gray";
        // The subagent whose transcript is on screen. (This used to read
        // CH.agentId, which was never assigned — so it never highlighted.)
        const isActive = roleSessions.some((s) => CH.openSid === s.session_id);
        const statusLabel = st === "green" ? "running" : st === "orange" ? "waiting" : st === "red" ? "stopped" : "idle";
        subBody +=
          `<div class="at-chip sub${enabled ? " on" : ""}${isActive ? " active" : ""}" data-agent="${esc(m.name)}" title="${esc(m.name)} — ${statusLabel}${enabled ? "" : " (disabled)"}">` +
          `<span class="status-dot ${st}"></span>` +
          `<span class="at-chip-name">${esc(m.name)}</span>` +
          (isDisabled ? `<span class="at-off">off</span>` : `<span class="at-on">on</span>`) +
          `</div>`;
      }
    }
    // Wrap member chips in the flex-wrap container so several share a row.
    subBody = `<div class="at-chips">` + subBody + `</div>`;
    html += atSection("subagents", "Subagents", subBody, { count: members.length });

    if (agentsRailHtml === html) return; // same markup — keep the live DOM
    agentsRailHtml = html;
    el.agents.innerHTML = html;
  }

  // Fallback: plain session list for the workspace (no agent-team config).
  function renderAgentSessions() {
    let sessions = CH.workspace ? wsSessions(CH.workspace) : CH.sessions;
    sessions = sessions.slice().sort((a, b) => new Date(b.last_ts) - new Date(a.last_ts));
    if (el.agentCount) el.agentCount.textContent = sessions.length;
    if (!sessions.length) {
      const empty = '<div class="chat-rail-empty">No agents in this workspace</div>';
      if (agentsRailHtml === empty) return;
      agentsRailHtml = empty;
      el.agents.innerHTML = empty;
      return;
    }
    let html = "";
    for (const s of sessions) {
      // Highlight the session whose transcript is open in the canvas.
      const active = CH.openSid === s.session_id ? " on active" : "";
      const name = s.agent_name ?? s.cwd?.split("/").pop() ?? S.shortId(s.session_id);
      const st = S.subagentStatus(s);
      const statusLabel = st === "green" ? "running" : st === "orange" ? "waiting" : st === "red" ? "stopped" : "idle";
      html +=
        `<div class="at-chip sub${active}" data-sid="${s.session_id}" title="${esc(name)} — ${statusLabel}">` +
        `<span class="status-dot ${st}"></span>` +
        `<span class="at-chip-name">${esc(name)}</span>` +
        `</div>`;
    }
    const full = `<div class="at-chips">` + html + `</div>`;
    if (agentsRailHtml === full) return;
    agentsRailHtml = full;
    el.agents.innerHTML = full;
  }

  // ─── Selection ────────────────────────────────────────────────────────────
  async function selectWorkspace(cwd) {
    CH.workspace = cwd;
    clearAttachments(); // staged files belonged to the previous workspace
    CH.team = null;
    CH.expandedWs.add(cwd);
    saveExpandedWs();
    // Switching workspaces never kills or resets other sessions' threads — it
    // just shows this workspace's own conversation (its free thread), which
    // keeps running in the background when you're elsewhere. Recorded sessions
    // keep running too; their transcripts reopen only from their own row.
    const prev = curThread();
    const t = freeThread(cwd);
    t.workspace = cwd;
    // Selecting a workspace always lands on the workspace's OWN conversation —
    // never on a recorded session (see clearSessionView: the rail aliases a
    // recorded session onto this same thread, so the old code could reopen that
    // transcript here).
    const wasSessionView = clearSessionView(t);
    if (prev && prev !== t) detachThread(prev); // freeze the old preview, decline its open questions
    bindThread(t);
    renderWorkspaces();
    renderAgents();
    // Agent-team config (teams, workspaces, skills) is PER PROJECT now — force
    // a reload so the rails immediately reflect the newly selected workspace's
    // own .pi/settings instead of the previous project's (stale for ≤15s).
    teamFetchedAt = 0;
    void loadAgentTeam();
    persistWorkspace();
    // The chat workspace is the project you're working on — mirror it into the
    // shared session directory (STATE.cwd) so Files / Git / Checkpoints /
    // Terminal (and Settings, which already reads the chat workspace key) all
    // follow the switch instead of keeping a stale directory.
    if (typeof window.__setCwd === "function" && cwd) window.__setCwd(cwd);
    CH.footer = null;
    CH.footerFetchedAt = 0;
    CH.footerGoRetry = false;
    fetchChatFooter(true);
    // Give the composer a sensible model the first time a workspace is opened
    // (nothing is auto-selected, so this can't happen before a click).
    ensureChatModel();
    renderComposerModel();
    renderChat();
    attachThread(t); // re-attach this workspace's thread if it's still streaming
    if (wasSessionView) setConversationHint(t);
    // The user picked this workspace from the rail — bring back the workspace's
    // OWN conversation (never a recorded session: transcripts open only when
    // their session row is clicked). Nothing is restored before a selection.
    attemptRestore();
    ensureChatSession();
    // The workspace's own conversation may still be working on the server (this
    // page is a reload): recover its live run AFTER the snapshot restore, so the
    // adoption wraps the restored history instead of replacing it.
    void syncLiveRuns();
    // Selecting a workspace is a request to type here: put the caret in the
    // composer so the keyboard works immediately, without an extra click. The
    // click target is a plain div (not focusable), so without this focus stays
    // wherever it was before the view switch — e.g. a now-hidden Single-view
    // button — and keystrokes go nowhere.
    focusComposer();
    // NB: no clearSnapshot() here — attemptRestore() validates the stored
    // snapshot's workspace and restores the conversation, so wiping it here
    // would defeat reload persistence.
  }

  function persistWorkspace() {
    try {
      if (CH.workspace) localStorage.setItem("scope-chat-workspace", CH.workspace);
      else localStorage.removeItem("scope-chat-workspace");
    } catch {}
  }

  // ─── Conversation persistence (last workspace + its chat thread) ─────────
  // The visible conversation — live replies or a session transcript — is kept
  // as a lightweight per-workspace snapshot, so a page reload brings it back
  // verbatim and ready to type in (never a read-only replay).
  const SNAP_KEY = "scope-chat-snapshot";
  // Bumped when the snapshot shape changes. A snapshot written by an older
  // build can't be trusted to describe the workspace's own live conversation
  // (before v2 it carried no "was a session on screen" flag), so it is ignored
  // once rather than risk reopening a recorded session on a workspace click.
  const SNAP_VERSION = 2;
  const SNAP_MAX = 80;
  const SNAP_CAP = 8000;
  // In-memory cap for the live conversation. The visible thread is bounded so a
  // long-running chat can't accumulate every full message + thinking block in
  // RAM forever (the snapshot already caps at SNAP_MAX for reload).
  const CHAT_HISTORY_MAX = 300;
  // localStorage writes are synchronous and block the main thread; debounce the
  // snapshot so rapid consecutive turns don't each pay a multi-hundred-KB write.
  let persistTimer = null;
  function persistConversation() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    if (!CH.workspace || !CH.chatHistory.length) { clearSnapshot(); return; }
    persistTimer = setTimeout(() => {
      persistTimer = null;
      try {
        const msgs = CH.chatHistory
          .slice(-SNAP_MAX)
          .filter((m) => !m.streaming)
          .map((m) => ({
            role: m.role,
            text: m.text ? String(m.text).slice(0, SNAP_CAP) : "",
            thinking: m.thinking ? String(m.thinking).slice(0, SNAP_CAP) : "",
            tools: (m.tools || []).map((t) => ({ name: t.name, state: t.state })),
            asks: (m.asks || []).slice(-16),
            model: m.model || "",
            // Which CLI produced the reply: without it a restored Claude Code
            // answer came back labelled pi (the composer's current choice is
            // not evidence of who answered an earlier turn).
            harness: m.role === "assistant" ? messageHarness(m) : "",
            ts: m.ts,
          }));
        // Store the workspace, its messages, the thread they belong to, the pi
        // session file to continue, and — crucially — whether a recorded
        // session was on screen when this was written. attemptRestore() refuses
        // any snapshot that isn't the workspace's OWN live conversation, so a
        // snapshot taken while browsing a session transcript is never restored
        // as if it were the workspace's chat (see attemptRestore).
        localStorage.setItem(SNAP_KEY, JSON.stringify({
          v: SNAP_VERSION,
          cwd: CH.workspace,
          msgs,
          resumeFile: CH.resumeFile || "",
          threadId: CH.curId || "",
          openSid: CH.openSid || "",
          // The server subprocess key this conversation runs on. Persisting it
          // lets a reloaded page bind the SAME conversation (and, when it is
          // still working, adopt its live run) instead of treating the restored
          // messages as an unrelated new conversation.
          key: CH.chatSessionId || "",
        }));
      } catch {}
    }, 800);
  }
  function clearSnapshot() {
    try { localStorage.removeItem(SNAP_KEY); } catch {}
  }

  // Restore the workspace's own conversation as editable history. Runs when the
  // workspace is selected (nothing is auto-selected on a fresh page load), and
  // is attempted at most once per workspace. A snapshot that was written while
  // a recorded session was on screen belongs to that SESSION, not to the
  // workspace, and is deliberately not restored — selecting a workspace shows
  // the workspace's own conversation until the user clicks a session row.
  function attemptRestore() {
    if (CH.chatBusy || !CH.workspace || restoreTried.has(CH.workspace)) return;
    if (CH.chatHistory.length) { restoreTried.add(CH.workspace); return; } // keep the live thread
    restoreTried.add(CH.workspace);
    let snap = null;
    try { snap = JSON.parse(localStorage.getItem(SNAP_KEY) || "null"); } catch {}
    // A legacy (unversioned) snapshot can't be trusted to be the workspace's
    // own conversation, and the snapshot belongs to ONE workspace — selecting a
    // different workspace must neither restore it nor discard it, so both
    // mismatches just bail.
    if (!snap || snap.v !== SNAP_VERSION || snap.cwd !== CH.workspace ||
        !Array.isArray(snap.msgs) || !snap.msgs.length) {
      return;
    }
    // Only the workspace's free thread qualifies. Two checks guard against
    // re-opening a session on a plain workspace click:
    //   • snap.openSid — the snapshot was written while a session transcript
    //     was on screen (the thread was in session view), so its messages and
    //     resume file belong to that session, not to the workspace's chat.
    //     This is the case that slipped through before: pi records a free
    //     conversation under a session id and the rail aliases both keys onto
    //     ONE thread, so threadId could equal freeThreadId() even while a
    //     transcript was visible.
    //   • snap.threadId must be this workspace's free thread — a snapshot
    //     carrying a recorded-session thread id was taken elsewhere.
    // Clicking a workspace therefore leaves the canvas on the workspace's own
    // conversation; the transcript comes back only via its own session row
    // (loadSessionChat, which refetches it from the server).
    if (snap.openSid) return;
    if (snap.threadId !== freeThreadId()) return;
    const t = CH.threads.get(snap.threadId) || freeThread(CH.workspace);
    t.history = snap.msgs;
    t.openSid = null; // a free conversation never has a recorded session on screen
    t.resumeFile = snap.resumeFile || t.resumeFile || null;
    // Re-bind the subprocess this conversation was running on. Without it the
    // restored conversation looked idle while a run for it was still in flight
    // (and the next prompt would spawn a SECOND pi beside that run).
    if (!t.key && snap.key) t.key = snap.key;
    t.loadingSid = null;
    t.lastOpenCount = null; // point-in-time copy — refetch on next poll
    bindThread(t);
    persistConversation();
    renderChat();
    if (el.hint) setHint(`${t.history.length} message${t.history.length === 1 ? "" : "s"} restored — type to continue`, "");
    ensureChatSession();
  }

  // ─── Refreshing an open session transcript ────────────────────────────────
  // The poll calls onSessions every few seconds; if the session currently on
  // screen recorded new events since it was loaded, silently re-fetch it so the
  // transcript keeps up with an agent that's still working — and so a page
  // reload (which restores the stale snapshot) picks up the latest messages.
  function refreshOpenSession() {
    const t = curThread();
    if (!t || !t.openSid || t.busy || t.loadingSid) return;
    // A free thread shows its OWN live conversation, not a transcript (see
    // loadSessionChat), so refetching its recorded events every poll would be a
    // discarded round-trip.
    if (t.kind === "free") return;
    const s = CH.sessions.find((x) => x.session_id === t.openSid);
    if (!s) return;
    const count = s.event_count ?? 0;
    if (t.lastOpenCount != null && count <= t.lastOpenCount) return;
    // Do NOT advance lastOpenCount here: loadSessionChat records it only after a
    // successful render (and re-clicking already refetches). Advancing it up
    // front meant a transient fetch failure permanently skipped the refresh —
    // the count was already "seen", so the next poll saw nothing new to load —
    // leaving a stale transcript until the session gained another event.
    void loadSessionChat(t.openSid, true);
  }

  // ─── Recovering a LIVE run (reload, view switch, second tab) ──────────────
  // Every page load starts from scratch, but pi does not: a run keeps going on
  // the server when the page that started it is gone (clicking Chat hard-reloads
  // the page, and the poll/`fetchSessions` abort is not a cancellation). Without
  // this the returning page looked idle — no "working" badge, no animated pill,
  // no Stop button — while the agent was still mid-turn, and a new prompt could
  // be queued onto a session that was already working.
  //
  // GET /chat/status lists the live runs; GET /chat/attach replays a run from
  // its start and then streams it live, so the thread picks the turn back up
  // exactly where the previous page stopped reading it.
  const LIVE_RUNS_TTL = 2500; // ms a /chat/status snapshot stays fresh
  // Grace before an adopted run is declared dead by the poll. A run that really
  // ended delivers its `done` within milliseconds, so this window only ever
  // covers a stream that is genuinely gone (the server restarted, the
  // subprocess was killed) — exactly the case the heal exists for.
  const LIVE_HEAL_GRACE_MS = 3000;
  let liveFetch = null; // in-flight /chat/status request (one at a time)

  async function fetchLiveRuns(force) {
    if (liveFetch) return liveFetch;
    if (!force && Date.now() - CH.liveRunsAt < LIVE_RUNS_TTL) return;
    liveFetch = (async () => {
      try {
        const { res, data } = await window.SCOPE.api("/chat/status");
        if (!res.ok || !Array.isArray(data?.runs)) return;
        const runs = new Map();
        for (const r of data.runs) if (r && r.sessionId) runs.set(r.sessionId, r);
        CH.liveRuns = runs;
        CH.liveRunsAt = Date.now();
      } catch { /* server unreachable — keep the last snapshot */ }
    })();
    try { await liveFetch; } finally { liveFetch = null; }
  }
  // Load a fresh snapshot before a decision that depends on it (opening a
  // session) so a live run is never mistaken for an idle one.
  async function ensureLiveRuns() {
    await fetchLiveRuns(false);
  }
  async function syncLiveRuns() {
    await fetchLiveRuns(false);
    reconcileLiveRuns();
  }

  // The thread a live run belongs to: a thread already bound to the run's
  // subprocess key, or — for a workspace's own conversation (fresh) — that
  // workspace's free thread. A recorded-session run whose row was never opened
  // has no thread yet; opening it later adopts it (loadSessionChat).
  function threadForRun(run) {
    for (const t of CH.threads.values()) if (t.key === run.sessionId) return t;
    const direct = CH.threads.get(run.sessionId);
    if (direct) return direct;
    if (run.fresh && (CH.threads.has(freeThreadIdFor(run.cwd)) || CH.workspace === run.cwd)) return freeThread(run.cwd);
    return null;
  }
  function freeThreadIdFor(cwd) {
    return "free:" + (cwd || "");
  }
  // A live run belonging to a workspace's OWN conversation (its pre-spawned
  // "new conversation" subprocess), if any. Used so a reloaded page adopts that
  // run instead of pre-spawning a second one beside it.
  function liveRunForFreeThread(cwd) {
    for (const run of CH.liveRuns.values()) {
      if (run.active && run.fresh && run.cwd === cwd) return run;
    }
    return null;
  }

  function reconcileLiveRuns() {
    for (const run of CH.liveRuns.values()) {
      if (!run.active) continue;
      const t = threadForRun(run);
      if (t && !t.busy) void adoptLiveRun(t, run);
    }
    healStaleRunThreads();
  }

  // A thread that adopted a run whose session the server no longer reports live
  // would otherwise stay "working" forever (the transcript refresh is skipped
  // for a busy thread): the attach stream died before its `done` (server
  // restart, killed subprocess, dropped connection), so settle it here.
  function healStaleRunThreads() {
    const now = Date.now();
    for (const t of CH.threads.values()) {
      if (!t.busy || !t.liveRun) continue;
      if (CH.liveAdopting.has(t.liveRun)) continue; // attach still being opened
      if (now - (t.liveAt || 0) < LIVE_HEAL_GRACE_MS) continue; // the stream is live
      const run = CH.liveRuns.get(t.liveRun);
      if (run && run.active) continue; // still ours
      settleAdoptedRun(t, true);
    }
  }

  // Settle a thread whose adopted run is over: clear the busy flag (and with it
  // the Stop button), then pick up the recorded transcript. A SESSION thread's
  // earlier turns were deliberately not fetched while a run was live (the
  // replayed stream would have duplicated the recorded part), so its
  // authoritative transcript is loaded once the turn is over.
  function settleAdoptedRun(t, bumpGen) {
    if (bumpGen) t.gen++;
    const gen = t.gen;
    if (t.liveRun) CH.liveAdopting.delete(t.liveRun);
    t.liveRun = null;
    finalizeChatTurn(t, gen);
    if (t.kind === "free") return;
    const sid = t.openSid || t.sid;
    if (!sid) return;
    t.lastOpenCount = null;
    void loadSessionChat(sid, t !== curThread());
  }

  // ─── A run we can only WATCH (a pi started in the user's terminal) ────────
  // Pi Scope observes such a session through the events its own extension posts
  // (that is why its transcript shows up in Chat), but there is no channel back
  // into that pi process — so the view must show that it is working AND surface
  // its errors, while the Stop button stays out of reach (it cannot be stopped
  // from here; it is stopped in the terminal).
  //
  // The recorded turn lifecycle is the source of truth: the extension emits
  // turn_start when the agent starts working and turn_end when it settles, which
  // subagentStatus() reads as green (= working) vs orange (= waiting).
  function visibleSessionRow() {
    const t = curThread();
    if (!t) return null;
    const sid = t.openSid || (t.kind === "session" ? t.sid : null);
    if (!sid) return null;
    return CH.sessions.find((s) => s.session_id === sid) || null;
  }
  // A turn that never recorded its end (the pi process was killed, or the
  // session is simply old) must not read as "working now" forever: the turn
  // lifecycle is only evidence while it is recent. Generous, because a single
  // non-streaming tool call (a build, a test run) can be silent for minutes.
  const EXTERNAL_RUN_STALE_MS = 10 * 60 * 1000;
  function externalRunLive() {
    if (CH.chatBusy) return false; // an in-app run owns the indicator (and Stop)
    const row = visibleSessionRow();
    if (!row || S.subagentStatus(row) !== "green") return false;
    // A session a chat SUBPROCESS of ours serves is never "external": its
    // working state is `CH.chatBusy` (and /chat/status knows the session), so
    // the recency heuristic must not re-light the terminal indicator the moment
    // one of our own turns ends.
    if (CH.liveRuns.has(row.session_id)) return false;
    // Tolerate either an ISO string (what the DB serves) or an epoch number.
    const ts = Date.parse(row.last_ts || "") || Number(row.last_ts) || 0;
    return Date.now() - ts <= EXTERNAL_RUN_STALE_MS;
  }

  // A terminal run we CAN stop: the server learned its pid from the events its
  // extension posts (`pid` on GET /sessions). Without one (an older extension,
  // or a server that restarted since the last event) the run stays watch-only —
  // see the terminal marker in updateHeader.
  function externalStopSid() {
    if (CH.chatBusy) return null;
    const row = visibleSessionRow();
    return row && row.pid && externalRunLive() ? row.session_id : null;
  }

  // Settle the row after a terminal kill: the process is gone and the server
  // recorded a closing turn_end, so clear the (now dangling) pid and flip the
  // turn to ended locally — the header and rail settle now instead of after the
  // next poll.
  function patchStoppedExternalRow(sid) {
    const ts = new Date().toISOString();
    for (const list of [CH.sessions, state.sessions || []]) {
      const row = list.find((s) => s.session_id === sid);
      if (!row) continue;
      row.pid = undefined;
      row.turn_live = false;
      row.last_turn_event = "turn_end";
      row.last_ts = ts;
    }
    updateHeader();
    renderWorkspaces();
    renderAgents();
  }

  // Take over a run that is already in flight: show the working state, then
  // stream the run's events (replayed from its start) into a live bubble.
  async function adoptLiveRun(t, run) {
    if (!t || t.busy || CH.liveAdopting.has(run.sessionId)) return;
    CH.liveAdopting.add(run.sessionId);
    // A transcript fetch started before the status snapshot landed must not
    // render on top of the replayed run (it is partial during a run, and the
    // replay would then show the same content twice).
    t.loadGen++;
    t.loadingSid = null;
    t.key = run.sessionId;
    t.liveRun = run.sessionId;
    const before = t.history.length;
    const gen = ++t.gen;
    t.busy = true;
    // The prompt that started the turn is not part of the stream (the client
    // renders it), so restore it unless the thread already ends with it — a
    // restored free conversation keeps its own snapshot bubble.
    const lastUser = [...t.history].reverse().find((m) => m.role === "user");
    if (run.prompt && (!lastUser || lastUser.text !== run.prompt)) {
      t.history.push({ role: "user", text: run.prompt, ts: run.startedAt || Date.now() });
    }
    const aiMsg = {
      role: "assistant", text: "", thinking: "", tools: [], usage: null,
      model: run.model || CH.chatModel, harness: run.harness || currentHarness(),
      ts: Date.now(), streaming: true,
    };
    t.history.push(aiMsg);
    t.live = { body: null, m: aiMsg, isFirst: true, queue: [], after: null };
    t.liveAt = Date.now();
    const visible = t === curThread();
    t.suppressed = !visible;
    syncCurThread();
    if (visible) {
      renderChat();
      attachLiveDom(t);
      setComposerEnabled(true);
      updateHeader();
      setHint("reconnected to the running turn — live again", "busy");
      scrollToBottom(true);
      renderChatFooter();
    }
    try {
      const res = await fetch(window.apiUrl("/chat/attach", { sessionId: run.sessionId }), { headers: window.authHeaders() });
      const ct = res.headers.get("content-type") || "";
      if (!res.ok || !ct.includes("ndjson")) {
        // The run settled between the status snapshot and the attach (or the
        // server never had it): drop the placeholder and show what was recorded
        // instead of waiting on a stream that will not produce anything. The
        // snapshot is now KNOWN stale for this session — forget the run, or the
        // transcript load below would see it again and adopt in a loop.
        CH.liveRuns.delete(run.sessionId);
        t.history.length = before;
        t.busy = false;
        t.suppressed = false;
        t.live = null;
        CH.liveAdopting.delete(run.sessionId);
        t.liveRun = null;
        t.gen++; // supersede this adoption: nothing else may finalize it
        if (t === curThread()) {
          syncCurThread();
          renderChat();
          updateHeader();
          setComposerEnabled(true);
          setHint("that turn finished before it could be reconnected", "");
        }
        if (t.kind !== "free") {
          const sid = t.openSid || t.sid;
          if (sid) { t.lastOpenCount = null; void loadSessionChat(sid, t !== curThread()); }
        }
        return;
      }
      CH.liveAdopting.delete(run.sessionId); // attached — progress now guards it
      await consumeChatStream(res, t);
    } catch (err) {
      CH.liveAdopting.delete(run.sessionId);
      if (t.live) streamError(t.live.body, t.live.m, (err && err.message) || String(err));
    }
    settleAdoptedRun(t, false);
  }

  // ─── Interactive chat with the pi coding agent ────────────────────────────

  function currentWorkspaceName() {
    if (!CH.workspace) return "";
    return CH.workspace.split("/").filter(Boolean).pop() || CH.workspace;
  }

  // Build a provider-qualified model id (provider/model) that pi can resolve
  // unambiguously; some providers expose the same model name (e.g. deepseek).
  function qualifiedModel(s) {
    if (!s) return "";
    const m = s.model || "";
    if (!m) return "";
    const p = s.provider || "";
    // A model id is only provider-qualified when it ALREADY begins with the
    // provider's own prefix (e.g. "kilo/inclusionai/..."). A bare "/" is not a
    // provider separator: "inclusionai/ling-3.0-flash-fin:free" is a single
    // model whose org/name contains a slash. Passing it unqualified makes pi
    // reject it as ambiguous when several providers expose the same model, which
    // kills the subprocess and surfaces as "process closed".
    if (p && m.startsWith(p + "/")) return m;
    return p ? `${p}/${m}` : m;
  }

  function defaultChatModel() {
    const ws = wsSessions(CH.workspace);
    const orch = ws.find((s) => (s.agent_name || "").toLowerCase() === "orchestrator");
    const q = qualifiedModel(orch);
    if (q) return q;
    if (ws.length) { const q2 = qualifiedModel(ws[0]); if (q2) return q2; }
    const all = CH.teamData?.enabledModels || [];
    const d = CH.teamData?.defaultModel;
    if (d) {
      if (all.includes(d)) return d;
      const qd = all.find((m) => m.endsWith("/" + d));
      if (qd) return qd;
    }
    return all[0] || "google/gemini-2.5-flash-lite";
  }

  // Give the composer a model whenever a chat workspace is open and none has
  // been chosen yet. The model is normally seeded when the user clicks a rail
  // workspace (selectWorkspace), but the workspace is also established without
  // a click when a recorded session is opened from the global sidebar
  // (window.__chatOpenSession → loadSessionChat). Without this the pill kept
  // whatever the boot fallback / first enabled model happened to be, so it
  // visibly "changed" (fallback → enabled[0]) and disagreed with the model the
  // server actually ran — hence it is called from renderComposerModel too, so
  // the pill self-heals on the next render no matter how the workspace was set.
  function ensureChatModel() {
    // Only Pi takes the app's catalogue default. An external harness keeps ""
    // (its CLI's configured model); seeding a pi model here made a harness
    // remembered from the last visit show "google/gemini-…" the moment a
    // workspace was clicked.
    if (!CH.chatModel && CH.workspace && isPiHarness()) CH.chatModel = defaultChatModel();
  }

  // Reset the CURRENT workspace's free conversation to a brand-new chat: kill
  // its pi subprocess (context is gone anyway), wipe the thread and re-arm a
  // fresh pre-spawn. Other sessions' threads are untouched and keep running.
  async function resetChat() {
    const t = freeThread(CH.workspace);
    // Forget any recorded-session alias this thread was adopted into: the reset
    // makes it a NEW conversation, and keeping the alias would leave the old
    // session row bound to it (showing the new chat, and sharing prompts).
    dropThreadAliases(t);
    if (t.key) {
      try {
        await fetch(window.apiUrl("/chat/kill"), {
          method: "POST",
          headers: { ...window.authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({ sessionId: t.key }),
        });
      } catch { /* server unreachable — fine */ }
    }
    t.key = null;
    t.resumeFile = null;
    t.busy = false;
    t.suppressed = false;
    t.gen = 0;
    t.live = null;
    t.liveRun = null;
    t.dialogs.clear();
    t.pendingCustom = null;
    t.history = [];
    t.openSid = null;
    t.lastOpenCount = null;
    t.loadingSid = null;
    t.firstPrompt = null;
    t.adopted = false;
    t.sid = null;
    CH.chatModel = isPiHarness() ? defaultChatModel() : "";
    bindThread(t);
    renderComposerModel();
    renderChat();
    ensureChatSession();
  }

  // Pre-start the workspace's free pi session (POST /chat/start) so
  // `pi --mode rpc` is already running before the first prompt is typed.
  async function ensureChatSession() {
    if (!CH.workspace) return;
    // Only Pi has a subprocess worth pre-spawning; an external harness CLI is
    // launched when a prompt actually arrives, so there is nothing idle to arm.
    if (!isPiHarness()) return;
    const t = freeThread(CH.workspace);
    if (t.key || t.busy) return;
    // A run is already in flight for this workspace's conversation: pre-spawning
    // a second subprocess would leave the live one unreachable (the adoption
    // binds its session id instead).
    await ensureLiveRuns();
    if (liveRunForFreeThread(CH.workspace)) return;
    try {
      const { res, data } = await window.SCOPE.api("/chat/start", {}, { cwd: CH.workspace, model: CH.chatModel || defaultChatModel(), harness: currentHarness() });
      if (res.ok && data?.sessionId) {
        t.key = data.sessionId;
        syncCurThread();
        if (el.hint && !t.history.length) setHint("session ready", "");
      } else if (el.hint && !t.history.length) {
        setHint(`⚠ ${data?.error || `HTTP ${res.status}`}`, "err");
      }
    } catch {
      // server unreachable — first prompt will spawn instead
      if (el.hint && !t.history.length) setHint("server offline — retry on your next message", "err");
    }
    updateHeader();
    renderChatFooter();
    // The spawn/response settled after the workspace click; re-assert focus so
    // the caret is painted even if the pane only finished laying out meanwhile.
    // Only when nothing else has deliberately taken focus (don't yank the user
    // out of another field if they moved on during the round-trip).
    if (document.body.classList.contains("layout-chat")) {
      const ae = document.activeElement;
      if (!ae || ae === document.body || ae === el.input) focusComposer();
    }
  }

  // ─── Rendering helpers: markdown-lite ─────────────────────────────────────
  // The parser itself lives in helpers.js (S.markdownHtml) so the phone layout
  // shares it. Chat supplies its own fenced-code block — the language label and
  // the Copy button — while the block/inline grammar stays identical.

  function chatCodeBlock(lang, code) {
    return (
      `<div class="chat-code">` +
      `<div class="chat-code-head"><span class="chat-code-lang">${esc(lang || "code")}</span>` +
      `<button type="button" class="chat-copy-btn" data-copy="${esc(code)}" title="Copy code">${ico(ICON_COPY, 12)} Copy</button></div>` +
      `<pre><code>${esc(code)}</code></pre></div>`
    );
  }

  // Bounded memo for the shared formatter. The canvas re-renders the WHOLE transcript on
  // a workspace switch, on every session re-fetch (the poll refetches a viewed
  // session as it grows), and on each turn's finalize — without this, every
  // unchanged message pays the full regex + block-parse cost again. Keyed by
  // the raw text, which is all the formatter reads; the map is dropped
  // wholesale once it gets large, so memory stays bounded with no bookkeeping.
  const MD_CACHE_MAX = 512;
  const mdCache = new Map();

  // A local path pi printed ("saved to tmp/chart.png") is not under public/, so
  // the browser cannot load it on its own. The server serves it from the same
  // sandbox as the Files view (see GET /media), keyed by this chat's workspace;
  // the token rides in the query because an <img> cannot send an Authorization
  // header. Only media extensions are turned into URLs — anything else is left
  // as plain text.
  const LOCAL_MEDIA_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|mp4|webm|ogv|ogg|mov|m4v)$/i;
  function localMediaSrc(p) {
    const rel = String(p == null ? "" : p).trim();
    if (!rel || !CH.workspace) return "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(rel)) return ""; // a URL, not a filesystem path
    if (!LOCAL_MEDIA_EXT_RE.test(rel.split(/[?#]/)[0])) return "";
    const q = new URLSearchParams({ cwd: CH.workspace, path: rel });
    const token = window.__SCOPE_STATE && window.__SCOPE_STATE.token;
    if (token) q.set("token", token);
    return `/media?${q.toString()}`;
  }
  const mediaOpts = { resolve: localMediaSrc };

  function markdownHtml(raw) {
    // Keyed by the raw text AND the workspace: a resolved local path embeds the
    // workspace's cwd, so the same text read in another workspace must not reuse
    // the previous workspace's URL.
    const source = String(raw == null ? "" : raw);
    const key = (CH.workspace || "") + "\u0000" + source;
    const hit = mdCache.get(key);
    if (hit !== undefined) return hit;
    const html = S.markdownHtml(source, { codeBlock: chatCodeBlock, dropImages: true, resolve: localMediaSrc });
    if (mdCache.size >= MD_CACHE_MAX) mdCache.clear();
    mdCache.set(key, html);
    return html;
  }

  // ─── Markdown / Raw message view ──────────────────────────────────────────
  // The assistant's text is drawn one of two ways (CH.view). Both keep the
  // `.chat-text` wrapper so the live stream and the tool-row refresh keep
  // resolving their anchor selectors. Markdown renders pi's markdown; raw shows
  // the plain text with line breaks preserved (see the `.chat-view-raw` style).
  function viewTextClass() {
    if (CH.view === "raw") return " chat-view-raw";
    return "";
  }
  // A finished assistant message's text in the current view. Any pictures the
  // reply references are held OUT of the prose (dropImages) and drawn in a
  // dimension table underneath, largest first.
  function msgTextHtml(m) {
    const raw = m.text || "";
    const cls = "chat-text" + viewTextClass();
    const text = CH.view === "markdown" ? markdownHtml(raw) : esc(raw);
    return `<div class="${cls}">${text}</div>${S.mediaTableHtml(S.mediaInText(raw, mediaOpts))}`;
  }
  // The IN-FLIGHT bubble's text: always plain escaped text so streamed deltas
  // can be appended to it, whatever the view (markdown parses on the final render).
  function liveTextHtml(m) {
    const cls = "chat-text chat-stream-text" + viewTextClass();
    return `<div class="${cls}">${esc(m.text || "")}</div>`;
  }

  // Inline line icons (24px viewBox, stroke = currentColor) so every icon on
  // the chat canvas renders crisply in the theme and never falls back to a
  // platform font. `ico(paths, size, sw)` wraps a set of paths in an <svg>.
  function ico(paths, size, sw) {
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${sw || 2}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  }
  const ICON_COPY =
    `<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`;
  const ICON_THOUGHT =
    `<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/>`;
  // "Follow the newest line" — paired chevrons pointing down, the conventional
  // scroll-to-bottom mark. A single arrow onto a baseline read as *download*, so
  // the baseline is gone and the two chevrons keep it clearly a scroll affordance.
  const ICON_SCROLL_DOWN =
    `<polyline points="7 6 12 11 17 6"/><polyline points="7 12 12 17 17 12"/>`;
  const TOOL_ICONS = {
    file: `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>`,
    edit: `<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>`,
    terminal: `<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>`,
    search: `<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>`,
    globe: `<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>`,
    branch: `<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>`,
    flask: `<path d="M10 2v7.5a1.5 1.5 0 0 1-.4 1L4.5 19.6A1 1 0 0 0 5.4 21h13.2a1 1 0 0 0 .9-1.4l-5.1-9.1a1.5 1.5 0 0 1-.4-1V2"/><line x1="8" y1="2" x2="16" y2="2"/><path d="M7 16h10"/>`,
    camera: `<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>`,
    clipboard: `<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/>`,
    trash: `<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>`,
    sliders: `<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>`,
  };

  // Deterministic line icon for a tool name.
  function toolIcon(name) {
    const n = String(name || "").toLowerCase();
    let key = "sliders";
    if (/read|view|cat|head|tail|open|ls|find|locate/.test(n)) key = "file";
    else if (/write|edit|patch|append|create|mkdir|touch|apply|rename/.test(n)) key = "edit";
    else if (/bash|shell|exec|run|sh|zsh|command|terminal|python|node|npm|pip/.test(n)) key = "terminal";
    else if (/search|grep|ripgrep|ack|ag/.test(n)) key = "search";
    else if (/web|http|fetch|curl|request|api|browser|url/.test(n)) key = "globe";
    else if (/git|commit|branch|checkout|merge|rebase|stash|push|pull/.test(n)) key = "branch";
    else if (/test|assert|spec/.test(n)) key = "flask";
    else if (/screenshot|image|png|snapshot|screen/.test(n)) key = "camera";
    else if (/plan|todo|task|thinking|brainstorm|note/.test(n)) key = "clipboard";
    else if (/delete|remove|rm|kill|clear|discard/.test(n)) key = "trash";
    return ico(TOOL_ICONS[key], 12);
  }

  function copyText(text) {
    if (!text) return;
    const done = () => {};
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text));
    } else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    } catch { /* ignore */ }
  }

  // ─── Message rendering ────────────────────────────────────────────────────

  // Format a tool-call's arguments for display. Tool payloads arrive as either
  // a JSON object or a string; normalize to a readable block.
  function fmtArgs(args) {
    if (args == null || args === "") return "";
    if (typeof args === "object") {
      try { return JSON.stringify(args, null, 2); } catch { return String(args); }
    }
    return String(args);
  }

  function toolStateMeta(state) {
    if (state === "live") return { cls: "live", word: "running" };
    if (state === "err") return { cls: "err", word: "error" };
    return { cls: "ok", word: "done" };
  }

  // One tool call as an expandable block (used in "show tool calls with
  // result"). Rows render FOLDED so a long tool loop stays scannable — a click
  // on the summary reveals that call's args + result. `openTools[ti]` remembers
  // the rows the user opened so a re-render (turn end, view switch) keeps them.
  function toolCallHtml(t, ti, open) {
    const st = toolStateMeta(t.state);
    const args = fmtArgs(t.args);
    const hasResult = t.result != null && t.result !== "";
    const resultCls = st.cls === "err" ? "err" : "ok";
    const body =
      `<div class="chat-tool-call-body">` +
      (args ? `<div class="chat-tool-call-args"><div class="chat-tool-call-k">Args</div><pre>${esc(args)}</pre></div>` : "") +
      (hasResult
        ? `<div class="chat-tool-call-result ${resultCls}"><div class="chat-tool-call-k">Result</div><pre>${esc(t.result)}</pre>${S.resultMediaHtml(t.result, mediaOpts)}</div>`
        : (st.cls === "live" ? `<div class="chat-tool-call-live"><span class="chat-tool-call-k">Running…</span></div>` : "")) +
      `</div>`;
    return (
      `<details class="chat-tool-call ${st.cls}" data-name="${esc(t.name)}" data-ti="${ti}"${open ? " open" : ""}>` +
      `<summary>` +
      `<span class="chat-tool-icon">${toolIcon(t.name)}</span>` +
      `<span class="chat-tool-name">${esc(t.name)}</span>` +
      `<span class="chat-tool-dot"></span>` +
      `<span class="chat-tool-call-state">${st.word}</span>` +
      `</summary>` +
      body +
      `</details>`
    );
  }

  // Render a message's tool activity in the current display mode. Folded mode
  // shows compact chips; expanded mode shows each call as a FOLDED row (args +
  // result hide behind a click) unless the user opened that row.
  function renderToolsHtml(m) {
    const tools = m.tools;
    if (!tools || !tools.length) return "";
    if (!CH.expandTools) {
      // data-name lets the live stream resolve a chip after a mid-run re-render
      // (streamToolEnd looks it up by name) — without it, a chip already drawn
      // from history stayed "running" for the rest of the turn.
      return `<div class="chat-tools">` + tools.map((t) =>
        `<span class="chat-tool ${esc(t.state || "")}" data-name="${esc(t.name)}"><span class="chat-tool-icon">${toolIcon(t.name)}</span>` +
        `<span class="chat-tool-name">${esc(t.name)}</span><span class="chat-tool-dot"></span></span>`
      ).join("") + `</div>`;
    }
    const open = m.openTools || {};
    return `<div class="chat-tools chat-tools-expanded">` + tools.map((t, ti) => toolCallHtml(t, ti, !!open[ti])).join("") + `</div>`;
  }

  // ─── View toggles: fold/unfold thinking, show/fold tool calls ─────────────
  function updateToggleButtons() {
    const t = document.getElementById("chat-toggle-thinking");
    const tl = document.getElementById("chat-toggle-tools");
    if (t) {
      t.classList.toggle("on", CH.showThinking);
      t.setAttribute("aria-pressed", CH.showThinking ? "true" : "false");
      t.title = CH.showThinking ? "Fold thinking" : "Show thinking";
    }
    if (tl) {
      tl.classList.toggle("on", CH.expandTools);
      tl.setAttribute("aria-pressed", CH.expandTools ? "true" : "false");
      tl.title = CH.expandTools
        ? "Tool call rows — click one to see its args & result"
        : "Tool call chips — click for expandable rows";
    }
  }

  // The Markdown / Raw switch: which drawing the assistant's replies use.
  // Keeps the header buttons showing the active mode.
  function updateViewToggle() {
    const box = document.getElementById("chat-view-toggle");
    if (!box) return;
    box.querySelectorAll("[data-view]").forEach((b) => {
      const on = b.dataset.view === CH.view;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  function setChatView(view) {
    if (!CHAT_VIEWS.includes(view) || view === CH.view) return;
    CH.view = view;
    try { localStorage.setItem(CHAT_VIEW_KEY, view); } catch { /* private mode */ }
    updateViewToggle();
    // Re-render the transcript in the new mode. renderChat re-attaches a live
    // stream to the rebuilt DOM, so a running turn keeps streaming into it.
    renderChat();
  }

  function updateSteerToggle() {
    if (!el.steer) return;
    el.steer.classList.toggle("on", CH.steer);
    el.steer.setAttribute("aria-pressed", CH.steer ? "true" : "false");
    el.steer.title = CH.steer
      ? "Steer is on — your next message reaches pi immediately, mid-run"
      : "Steer is off — your next message is queued until pi finishes the current turn";
  }

  // "⏹ stopped" chip appended to a live assistant message body when the user
  // aborts the agent mid-run. Kept in sync across the final re-render via m.stopped.
  function addStoppedNote(body, m) {
    m.stopped = true;
    if (!body) return;
    let n = body.querySelector(".chat-stopped-note");
    if (!n) {
      n = document.createElement("div");
      n.className = "chat-stopped-note";
      n.textContent = "⏹ stopped by you";
      body.appendChild(n);
    }
  }

  // A queued steer/follow-up that was cleared by the stop action gets a small
  // "cancelled" chip so the user knows their message won't be answered.
  function addCancelledNote(node, m) {
    m.cancelled = true;
    if (!node) return;
    let n = node.querySelector(".chat-msg-cancelled");
    if (!n) {
      n = document.createElement("div");
      n.className = "chat-msg-cancelled";
      n.textContent = "cancelled";
      node.querySelector(".chat-bubble-user")?.appendChild(n);
    }
  }

  function applyThinkingState() {
    if (!el.msg) return;
    el.msg.querySelectorAll("details.chat-thinking").forEach((d) => {
      d.open = CH.showThinking;
      if (d.open) scrollThoughtToBottom(d);
    });
    updateToggleButtons();
  }

  function toggleThinking() {
    CH.showThinking = !CH.showThinking;
    try { localStorage.setItem("scope-chat-show-thinking", CH.showThinking ? "1" : "0"); } catch {}
    applyThinkingState();
  }

  // ─── Thought block auto-scroll ────────────────────────────────────────────
  // A streaming Thought block scrolls its own <pre> (which caps at 320px and
  // scrolls internally) to reveal the newest line as the agent thinks. The
  // button in the block's header switches that follow on/off; the choice is
  // remembered across reloads. Scrolling the wrong element (the <details>, which
  // never overflows) used to leave the text stuck at the top.
  function thoughtScrollBtn() {
    const on = CH.thoughtAutoScroll;
    return `<button type="button" class="chat-th-autoscroll${on ? " on" : ""}"` +
      ` data-th-autoscroll="1" aria-pressed="${on ? "true" : "false"}"` +
      ` title="Auto-scroll thought ${on ? "on" : "off"} — click to turn ${on ? "off" : "on"}">` +
      `${ico(ICON_SCROLL_DOWN, 13)}</button>`;
  }
  function scrollThoughtToBottom(det) {
    if (!CH.thoughtAutoScroll || !det) return;
    const pre = det.querySelector("pre");
    if (pre) pre.scrollTop = pre.scrollHeight;
  }
  // Keep every toggle in the transcript showing the current state (a render can
  // happen while the pref is flipped from the header button). When turning it ON
  // the open blocks jump to their newest line right away.
  function applyThoughtAutoScroll() {
    if (!el.msg) return;
    el.msg.querySelectorAll("details.chat-thinking").forEach((det) => {
      const btn = det.querySelector(".chat-th-autoscroll");
      if (btn) {
        btn.classList.toggle("on", CH.thoughtAutoScroll);
        btn.setAttribute("aria-pressed", CH.thoughtAutoScroll ? "true" : "false");
        btn.title = `Auto-scroll thought ${CH.thoughtAutoScroll ? "on" : "off"} — click to turn ${CH.thoughtAutoScroll ? "off" : "on"}`;
      }
      if (det.open) scrollThoughtToBottom(det);
    });
  }
  function toggleThoughtAutoScroll() {
    CH.thoughtAutoScroll = !CH.thoughtAutoScroll;
    try { localStorage.setItem("scope-chat-thought-autoscroll", CH.thoughtAutoScroll ? "1" : "0"); } catch {}
    applyThoughtAutoScroll();
  }

  // Re-render each message's tool activity in the current display mode without
  // rebuilding the whole list (which would disrupt an in-flight stream).
  function refreshToolDisplay() {
    if (!el.msg) return;
    el.msg.querySelectorAll(".chat-msg").forEach((node) => {
      const i = node.dataset.i;
      const m = CH.chatHistory[Number(i)];
      if (!m || m.role !== "assistant") return;
      const body = node.querySelector(".chat-msg-body");
      if (!body) return;
      body.querySelectorAll(".chat-tools").forEach((t) => t.remove());
      const toolsHtml = renderToolsHtml(m);
      if (toolsHtml) {
        const wrap = document.createElement("div");
        wrap.innerHTML = toolsHtml;
        const toolsEl = wrap.firstElementChild;
        const ref = body.querySelector(".chat-text, .chat-usage, .chat-live-run");
        if (ref) body.insertBefore(toolsEl, ref);
        else body.appendChild(toolsEl);
      }
    });
    updateToggleButtons();
    S.hydrateMediaTables(el.msg);
  }

  function toggleTools() {
    CH.expandTools = !CH.expandTools;
    try { localStorage.setItem("scope-chat-expand-tools", CH.expandTools ? "1" : "0"); } catch {}
    refreshToolDisplay();
  }

  // Per-message usage row: input / output / cache tokens + the message's cost.
  // Two shapes carry it — pi's live usage object is camelCase (`cacheRead`,
  // `cost.total`, `cost.cacheRead`) while a recorded assistant_message payload is
  // snake_case (`cache_read`, `cost_total`) — so every field accepts both.
  // A provider without prompt caching reports 0 (or omits) the cache fields:
  // those chips are dropped instead of printed as zeros, and a message with no
  // usage at all (a capture that missed the response) renders no row.
  function usageRowHtml(m) {
    const u = m.usage;
    if (!u) return "";
    const num = (a, b) => { const v = a ?? b; return v == null ? null : (Number(v) || 0); };
    const input = num(u.input), output = num(u.output);
    const cRead = num(u.cache_read, u.cacheRead), cWrite = num(u.cache_write, u.cacheWrite);
    // The cost tooltip itemizes the call when pi priced its token classes.
    const parts = [
      ["input", num(u.cost?.input)], ["output", num(u.cost?.output)],
      ["cache read", num(u.cost?.cacheRead, u.cost?.cache_read)],
      ["cache write", num(u.cost?.cacheWrite, u.cost?.cache_write)],
    ].filter(([, v]) => v);
    const partsSum = parts.reduce((a, [, v]) => a + v, 0);
    let cost = num(u.cost_total, u.cost?.total);
    // pi always ships a total, but a payload carrying only the per-class prices
    // (or a total left at 0) must not claim "$0.00000" beside real part costs.
    if (parts.length && !cost) cost = partsSum;
    const chip = (cls, title, text) =>
      `<span class="chat-badge${cls}" title="${esc(title)}">${esc(text)}</span>`;
    const costTitle = parts.length
      ? `cost: $${cost.toFixed(5)} — ${parts.map(([k, v]) => `${k} $${v.toFixed(5)}`).join(" · ")}`
      : `cost for this message: $${(cost || 0).toFixed(5)}`;
    // Nothing recorded at all (a capture that missed the response, or no usage
    // event yet): no row beats a row of zeros. Once anything was measured, every
    // field that was reported is shown — including a 0 the provider really sent.
    if (![input, output, cRead, cWrite].some((v) => v) && !cost) return "";
    const chips = [
      input != null ? chip("", `${input.toLocaleString()} input tokens`, `in ${S.fmtTokens(input)}`) : "",
      output != null ? chip("", `${output.toLocaleString()} output tokens`, `out ${S.fmtTokens(output)}`) : "",
      cRead ? chip("", `cache read: ${cRead.toLocaleString()} tokens`, `cache ${S.fmtTokens(cRead)} r`) : "",
      cWrite ? chip("", `cache write: ${cWrite.toLocaleString()} tokens`, `cache ${S.fmtTokens(cWrite)} w`) : "",
      cost != null ? chip(" cost", costTitle, `$${cost.toFixed(5)}`) : "",
    ].filter(Boolean);
    return chips.length ? `<div class="chat-usage">${chips.join("")}</div>` : "";
  }

  // Keep the LIVE bubble's usage row current: pi emits a usage snapshot per LLM
  // call, and the per-message breakdown should be readable while the run is
  // still going rather than only once the turn finalizes and the list re-renders.
  function updateLiveUsage(body, m) {
    const html = usageRowHtml(m);
    const cur = body.querySelector(".chat-usage");
    if (!html) { cur?.remove(); return; }
    const wrap = document.createElement("div");
    wrap.innerHTML = html;
    const node = wrap.firstElementChild;
    if (cur) cur.replaceWith(node);
    else livePrependTextNode(body, node, ".chat-live-run");
  }

  function renderChatMsg(m, i) {
    if (m.role === "user") {
      const copyAttr = esc(m.text || "");
      const atts = (m.attachments && m.attachments.length)
        ? `<div class="chat-bubble-atts">` + m.attachments.map((p) =>
            `<span class="chat-bubble-att" title="${esc(p)}">${attachIcon(attachKind(p))}<span class="chat-bubble-att-name">${esc(attachBasename(p))}</span></span>`
          ).join("") + `</div>`
        : "";
      return (
        `<div class="chat-msg chat-user" data-i="${i}">` +
        `<div class="chat-msg-body">` +
        `<div class="chat-bubble chat-bubble-user"><div class="chat-bubble-text">${esc(m.text || "")}</div>` +
        atts +
        (m.cancelled ? `<div class="chat-msg-cancelled">cancelled</div>` : "") +
        `</div>` +
        `<div class="chat-msg-top">` +
        `<span class="chat-msg-name">you</span>` +
        `<span class="chat-msg-time">${esc(fmtTs(m.ts))}</span>` +
        `<span class="chat-msg-actions"><button type="button" class="chat-act" data-copy="${copyAttr}" title="Copy message">${ico(ICON_COPY, 13)}</button></span>` +
        `</div></div></div>`
      );
    }
    const usageRow = usageRowHtml(m);
    const tools = renderToolsHtml(m);
    const thinking = m.thinking
      ? `<details class="chat-thinking"${CH.showThinking ? " open" : ""}><summary><span class="chat-th-label">${ico(ICON_THOUGHT, 13)} Thought</span>${thoughtScrollBtn()}</summary><pre>${esc(m.thinking)}</pre></details>`
      : "";
    const body = m.text
      ? msgTextHtml(m)
      : (!m.streaming && !m.thinking && !(m.tools || []).length && !m.errorNote
          ? `<div class="chat-msg-time">(no text response)</div>`
          : "");
    // Answered questions (ask_user_question cards answered live in this bubble)
    // survive the stream as a compact Q&A recap in the final transcript.
    const asksHtml = (m.asks && m.asks.length)
      ? `<div class="chat-asks">` +
        m.asks.map((a) => {
          const declined = a.a === "declined";
          return `<div class="chat-asks-i${declined ? " declined" : ""}">` +
            `<span class="chat-asks-q">${esc(a.q || "")}</span>` +
            `<span class="chat-asks-a">${declined ? esc("declined") : esc(a.a || "")}</span>` +
            `</div>`;
        }).join("") +
        `</div>`
      : "";
    const errNote = m.errorNote ? `<div class="chat-error-note">${esc(m.errorNote)}</div>` : "";
    const stoppedNote = m.stopped ? `<div class="chat-stopped-note">⏹ stopped by you</div>` : "";
    const copyAttr = esc((m.text || "") + (m.thinking ? "\n\n" + m.thinking : ""));
    // The harness that produced THIS reply — not whichever one the composer is
    // set to now (see messageHarness).
    const harness = messageHarness(m);
    return (
      `<div class="chat-msg chat-ai" data-i="${i}">` +
      `<div class="chat-msg-avatar" title="${esc(harnessName(harness))}">${esc(harnessMark(harness))}</div>` +
      `<div class="chat-msg-body">` +
      `<div class="chat-msg-top">` +
      `<span class="chat-msg-name" title="${esc(harness === "pi" ? "Pi (built-in)" : harnessLabel(harness))}">${esc(harnessName(harness))}</span>` +
      (m.model ? `<span class="chat-msg-model" title="${esc(m.model)}">${esc(m.model)}</span>` : "") +
      `<span class="chat-msg-time">${esc(fmtTs(m.ts))}</span>` +
      `<span class="chat-msg-actions"><button type="button" class="chat-act" data-copy="${copyAttr}" title="Copy message">${ico(ICON_COPY, 13)}</button></span>` +
      `</div>` +
      thinking +
      tools +
      body +
      usageRow +
      asksHtml +
      errNote +
      stoppedNote +
      `</div></div>`
    );
  }

  function renderChat() {
    if (!el.msg) return;
    updateHeader();
    // The composer is free whenever a workspace is selected: a prompt always
    // targets the CURRENT thread (queuing within it when it's busy), so other
    // sessions streaming in the background never lock the input. With no
    // workspace there is nowhere to send a prompt, so the box is hidden
    // entirely (the canvas hero tells the user to pick one).
    setComposerEnabled(!!CH.workspace);
    if (el.composer) el.composer.style.display = CH.workspace ? "" : "none";
    // Preserve the user's reading position across re-renders (session polls
    // call renderChat every few seconds). When pinned near the bottom we stay
    // stuck to the newest message; otherwise we keep the relative offset.
    const prevTop = el.msg.scrollTop;
    const prevHeight = el.msg.scrollHeight || 1;
    const stickBottom = nearBottom();
    if (!CH.workspace) {
      el.msg.innerHTML =
        `<div class="chat-hero">` +
        `<div class="chat-hero-orb"><img src="logo.png" alt="Pi Scope" /></div>` +
        `<div class="chat-hero-title">Chat with your coding agent</div>` +
        `<div class="chat-hero-sub">Pick a workspace on the left — or add a directory — then ask the pi agent working there anything: explain code, plan changes, fix bugs.</div>` +
        `<div class="chat-hero-cta"><button type="button" class="chat-chip" id="chat-hero-add">＋ Add a workspace</button></div>` +
        `</div>`;
      scrollToBottom(true);
      return;
    }
    // Fetching a session transcript into an empty window.
    if (CH.loadingSid && !CH.chatHistory.length) {
      el.msg.innerHTML =
        `<div class="chat-hero">` +
        `<div class="chat-hero-orb"><img src="logo.png" alt="Pi Scope" /></div>` +
        `<div class="chat-hero-title">Loading session…</div>` +
        `<div class="chat-hero-sub">Fetching the recorded conversation.</div>` +
        `<div class="chat-typing"><span></span><span></span><span></span></div></div>`;
      setHint("loading session…", "busy");
      scrollToBottom(true);
      updateScrollDown();
      return;
    }
    if (!CH.chatHistory.length) {
      const chips = [
        { icon: "⚡", text: "Build a new feature — plan it, then bring it to life" },
        { icon: "🚀", text: "Spin up a working prototype from a fresh idea" },
        { icon: "🐞", text: "Hunt down bugs in the latest changes and crush them" },
        { icon: "🛡", text: "Armor the codebase with tests and make them pass" },
      ];
      el.msg.innerHTML =
        `<div class="chat-hero">` +
        `<div class="chat-hero-orb"><img src="logo.png" alt="Pi Scope" /></div>` +
        `<div class="chat-hero-title">${esc(currentWorkspaceName())}</div>` +
        `<div class="chat-hero-sub">pi is online and the forge is hot — every idea you have is one prompt away from code. Tell me what you want to build, or fire up a starter below.</div>` +
        `<div class="chat-hero-chips">` +
        chips.map((c) => `<button type="button" class="chat-chip" data-prompt="${esc(c.text)}"><span class="chat-chip-icon" aria-hidden="true">${c.icon}</span><span>${esc(c.text)}</span></button>`).join("") +
        `</div>` +
        `</div>`;
      scrollToBottom(true);
      return;
    }
    let html = "";
    const curT = curThread();
    const showLive = !!(curT && curT.busy && curT.live);
    for (let idx = 0; idx < CH.chatHistory.length; idx++) {
      const m = CH.chatHistory[idx];
      // A busy thread's in-flight assistant message renders as the live
      // placeholder so incoming deltas stream into it (also after switching
      // back to a session that is still running).
      if (showLive && m === curT.live.m) html += renderChatMsgLivePlaceholder(m, idx);
      else html += renderChatMsg(m, idx);
    }
    // A session working OUTSIDE this page (its pi runs in the user's terminal)
    // gets the same motion the in-app run pill gives: a strip pinned under the
    // transcript, since there is no in-flight bubble here to carry it.
    if (!showLive && externalRunLive()) {
      html +=
        `<div class="chat-ext-live">` +
        // The avatar column every message row reserves. It has to be rendered,
        // not just styled: `.chat-ext-live-av` is what puts the pill on the
        // message column — with the element missing the pill started at the
        // strip's own 8px padding and sat 42px (30px box + 12px gap) left of
        // the messages at every width.
        `<span class="chat-ext-live-av" aria-hidden="true">π</span>` +
        `<span class="chat-ext-live-pill">` +
        `<span class="chat-live-run-dots"><i></i><i></i><i></i></span>` +
        `<span class="chat-ext-live-label">working in your terminal…</span>` +
        `</span></div>`;
    }
    el.msg.innerHTML = html;
    S.hydrateMediaTables(el.msg);
    if (stickBottom) scrollToBottom(true);
    else if (prevHeight > 1) el.msg.scrollTop = Math.round((prevTop / prevHeight) * el.msg.scrollHeight);
    // Rebuilding the canvas detaches every node the live stream was writing
    // into. Re-resolve the body pointer so deltas keep landing in the new DOM
    // (previously the stream kept writing into removed nodes — invisible until
    // the turn finalized — e.g. after switching away from and back to Chat).
    if (showLive) attachLiveDom(curT);
    // Rebuilding the canvas resets each Thought block's internal scroll. For the
    // live bubble that is mid-thought, put it back on its newest line when the
    // follow is on (historical blocks are left where the reader had them).
    if (showLive && CH.thoughtAutoScroll) {
      el.msg.querySelectorAll(".chat-ai-live details.chat-thinking[open]").forEach((d) => scrollThoughtToBottom(d));
    }
    updateScrollDown();
  }

  function renderChatMsgLivePlaceholder(m, idx) {
    // The in-flight assistant bubble that streaming events fill in-place. It
    // renders whatever has already arrived (thinking / tools / text) as well as
    // the typing dots, because the canvas is rebuilt from history on re-render
    // (view switch, workspace toggle). Without this, a mid-run re-render drew an
    // empty bubble and the text streamed so far vanished until the turn ended.
    // The shapes match what the streaming helpers look for, so they extend
    // these nodes rather than creating duplicates.
    const dataIdx = idx != null ? idx : CH.chatHistory.length - 1;
    const copyAttr = esc(m.text || "");
    const thinking = m.thinking
      ? `<details class="chat-thinking"${CH.showThinking ? " open" : ""}><summary><span class="chat-th-label">${ico(ICON_THOUGHT, 13)} Thought</span>${thoughtScrollBtn()}</summary><pre>${esc(m.thinking)}</pre></details>`
      : "";
    const tools = renderToolsHtml(m);
    const text = m.text ? liveTextHtml(m) : "";
    const harness = messageHarness(m);
    return (
      `<div class="chat-msg chat-ai chat-ai-live" data-i="${dataIdx}">` +
      `<div class="chat-msg-avatar" title="${esc(harnessName(harness))}">${esc(harnessMark(harness))}</div>` +
      `<div class="chat-msg-body">` +
      `<div class="chat-msg-top">` +
      `<span class="chat-msg-name" title="${esc(harness === "pi" ? "Pi (built-in)" : harnessLabel(harness))}">${esc(harnessName(harness))}</span>` +
      (m.model ? `<span class="chat-msg-model" title="${esc(m.model)}">${esc(m.model)}</span>` : "") +
      `<span class="chat-msg-time">${esc(fmtTs(m.ts))}</span>` +
      `<span class="chat-msg-actions"><button type="button" class="chat-act" data-copy="${copyAttr}" title="Copy message">${ico(ICON_COPY, 13)}</button></span>` +
      `</div>` +
      thinking +
      tools +
      text +
      usageRowHtml(m) +
      liveRunHtml(m) +
      `</div></div>`
    );
  }

  // ─── Live streaming into the active assistant message ─────────────────────
  // Live-stream state lives on the THREAD (t.live = { m, isFirst, queue, after }
  // plus the resolved DOM body while attached). Streaming helpers take the DOM
  // body as a parameter: when the thread is not visible (running in the
  // background) the body is null and only the message model is updated.

  // Coalesce footer re-renders to one per animation frame. The composer footer
  // (token/cost chips + context gauge) is re-derived from the live usage stream,
  // and pi can emit many `usage` events per turn. Rebuilding el.footer.innerHTML
  // for each one stamps the DOM and makes the context bar blink on/off; rAF
  // batching keeps it to a single paint per frame.
  let footerRenderFrame = 0;
  function scheduleFooterRender() {
    if (footerRenderFrame) return;
    footerRenderFrame = requestAnimationFrame(() => {
      footerRenderFrame = 0;
      renderChatFooter();
    });
  }

  // Same coalescing for the follow-the-bottom pin. A turn emits hundreds of
  // deltas and `nearBottom()` reads scrollHeight (a forced layout), so pinning
  // on every event thrashed layout + paint for no visible gain: one frame of
  // latency is imperceptible, a per-token reflow is not.
  let scrollFrame = 0;
  function scheduleScrollToBottom() {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (nearBottom()) scrollToBottom(true);
    });
  }

  // ─── Persistent "agent is running" indicator ─────────────────────────────
  // One animated pill lives at the bottom of the in-flight assistant bubble for
  // the WHOLE turn (the old typing dots were removed the moment any delta
  // arrived, so a long tool call or a long reply showed no motion at all). Every
  // streaming helper inserts its node BEFORE this element (see
  // livePrependTextNode), so the pill always stays pinned last and its label
  // tracks the current phase — "thinking…", "running bash…", "responding…".
  function liveRunLabelFor(m) {
    const tool = (m?.tools || []).find((t) => t.state === "live");
    if (tool && tool.name) return `running ${tool.name}…`;
    if (m?.text) return "responding…";
    if (m?.thinking) return "thinking…";
    return "working…";
  }
  function liveRunHtml(m) {
    return (
      `<div class="chat-live-run" aria-hidden="true">` +
      `<span class="chat-live-run-dots"><i></i><i></i><i></i></span>` +
      `<span class="chat-live-run-label">${esc(liveRunLabelFor(m))}</span></div>`
    );
  }
  function setLiveRunLabel(body, label) {
    if (!body) return;
    const l = body.querySelector(".chat-live-run-label");
    if (l && l.textContent !== label) l.textContent = label;
  }
  function removeLiveRun(body) {
    if (!body) return;
    body.querySelector(".chat-live-run")?.remove();
  }

  function livePrependTextNode(body, node, beforeSelector) {
    const ref = beforeSelector ? body.querySelector(beforeSelector) : null;
    if (ref) body.insertBefore(node, ref);
    else {
      // Keep the run indicator pinned last: content that has no explicit anchor
      // goes above it, never below.
      const run = body.querySelector(".chat-live-run");
      if (run) body.insertBefore(node, run);
      else body.appendChild(node);
    }
  }

  function streamThinking(body, m, delta) {
    m.thinking = (m.thinking || "") + delta;
    if (!body) return; // background thread — model only
    setLiveRunLabel(body, "thinking…");
    let det = body.querySelector("details.chat-thinking");
    if (!det) {
      det = document.createElement("details");
      det.className = "chat-thinking";
      det.open = CH.showThinking;
      det.innerHTML = `<summary><span class="chat-th-label">${ico(ICON_THOUGHT, 13)} Thought</span>${thoughtScrollBtn()}</summary><pre></pre>`;
      livePrependTextNode(body, det, ".chat-tools, .chat-text, .chat-usage");
    }
    det.querySelector("pre").textContent = m.thinking;
    // Follow the newest line: the scrollable element is the <pre>, not the
    // <details> wrapper. Respects the header toggle.
    scrollThoughtToBottom(det);
  }

  function streamText(body, m, delta) {
    m.text = (m.text || "") + delta;
    if (!body) return; // background thread — model only
    setLiveRunLabel(body, "responding…");
    let t = body.querySelector(".chat-text.chat-stream-text");
    if (!t) {
      t = document.createElement("div");
      t.className = "chat-text chat-stream-text" + viewTextClass();
      // Above the usage row and the run pill, so a bubble whose usage snapshot
      // arrived early still reads text-then-usage (as the final render does).
      livePrependTextNode(body, t, ".chat-usage, .chat-live-run");
    }
    // Append the delta to ONE text node instead of re-assigning textContent:
    // re-copying the whole message on every token is O(n²) over a long reply
    // (and re-created the node, dropping the caret position mid-stream).
    let tn = t.firstChild;
    if (!tn || tn.nodeType !== 3) tn = t.appendChild(document.createTextNode(""));
    tn.appendData(delta);
  }

  function toolChip(body, name) {
    if (!body) return null;
    return body.querySelector(`.chat-tool[data-name="${CSS.escape(name)}"]`);
  }

  function streamToolStart(body, m, name, args) {
    m.tools = m.tools || [];
    // Recorded ONCE: this used to push a second time after the DOM branch, so
    // every attached tool call was duplicated — the final re-render drew the
    // chip twice and the extra copy stayed "live" forever (tool_end only
    // resolves the first match).
    m.tools.push({ name, args, state: "live" });
    if (!body) return; // background thread — model only
    setLiveRunLabel(body, `running ${name}…`);
    let toolsEl = body.querySelector(".chat-tools");
    if (!toolsEl) {
      toolsEl = document.createElement("div");
      toolsEl.className = CH.expandTools ? "chat-tools chat-tools-expanded" : "chat-tools";
      livePrependTextNode(body, toolsEl, ".chat-text, .chat-usage");
    }
    if (CH.expandTools) {
      const det = document.createElement("details");
      det.className = "chat-tool-call live";
      det.dataset.name = name;
      det.dataset.ti = String(m.tools.length - 1);
      // Folded like the replayed rows: the summary already carries the live
      // state (blinking dot + "running"), and streamToolEnd only mutates its
      // children — so an open row is never required for the stream to work.
      det.innerHTML =
        `<summary>` +
        `<span class="chat-tool-icon">${toolIcon(name)}</span>` +
        `<span class="chat-tool-name">${esc(name)}</span>` +
        `<span class="chat-tool-dot"></span>` +
        `<span class="chat-tool-call-state">running</span>` +
        `</summary>` +
        `<div class="chat-tool-call-body">` +
        (args ? `<div class="chat-tool-call-args"><div class="chat-tool-call-k">Args</div><pre>${esc(fmtArgs(args))}</pre></div>` : "") +
        `<div class="chat-tool-call-live"><span class="chat-tool-call-k">Running…</span></div>` +
        `</div>`;
      toolsEl.appendChild(det);
    } else {
      const chip = document.createElement("span");
      chip.className = "chat-tool live";
      chip.dataset.name = name;
      chip.innerHTML =
        `<span class="chat-tool-icon">${toolIcon(name)}</span>` +
        `<span class="chat-tool-name">${esc(name)}</span>` +
        `<span class="chat-tool-dot"></span>`;
      toolsEl.appendChild(chip);
    }
  }

  function streamToolEnd(body, m, name) {
    const t = m.tools?.find((x) => x.name === name && x.state === "live");
    if (t) t.state = "ok";
    if (!body) return; // background thread — model only
    // Derive the phase from the model so a still-running parallel tool keeps
    // its own label instead of being masked by "thinking…".
    setLiveRunLabel(body, liveRunLabelFor(m));
    const chip = toolChip(body, name);
    if (chip) { chip.classList.remove("live"); chip.classList.add("ok"); }
    const det = body.querySelector(`.chat-tool-call[data-name="${CSS.escape(name)}"]`);
    if (det) {
      det.classList.remove("live");
      det.classList.add("ok");
      const state = det.querySelector(".chat-tool-call-state");
      if (state) state.textContent = "done";
      det.querySelector(".chat-tool-call-live")?.remove();
    }
  }

  function streamError(body, m, msg) {
    m.errorNote = msg;
    if (!body) return; // background thread — model only
    const n = document.createElement("div");
    n.className = "chat-error-note";
    n.textContent = "⚠ " + msg;
    body.appendChild(n);
    removeLiveRun(body);
  }

  // ─── Interactive host dialogs (ask_user_question & friends) ───────────────
  // pi's RPC dialog sub-protocol: an extension (e.g. ask_user_question) calls
  // ui.select()/ui.input(), and pi streams the dialog as an extension_ui_request
  // that the HOST must render and answer. If we did nothing the tool would hang
  // invisibly — instead we show an answerable card in the live bubble and POST
  // the reply (extension_ui_response) via /chat/ui so pi's tool resolves and the
  // agent keeps going. Dialogs are sequential (pi waits for each answer), so one
  // card is on screen at a time; answered cards are summarized into m.asks so
  // the final transcript still shows the Q&A.
  const ICON_ASK = `<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>`;
  // Dialogs live on the THREAD (t.dialogs / t.pendingCustom) so each session's
  // question cards are tracked independently and get declined when the user
  // switches away mid-question.

  function cleanUiTitle(title) {
    return String(title || "").replace(/\s+/g, " ").trim();
  }

  // An option line from a ui.select request is "1. Label — description". The ask
  // questionnaire maps a picked option back to the original list by its leading
  // number, so the raw line is what must be sent back when the user picks it.
  function parseOptionLine(line) {
    const raw = String(line == null ? "" : line);
    const m = raw.match(/^\s*(\d+)\.\s+(.*)$/);
    if (!m) return { num: "", label: raw.trim(), desc: "", raw };
    const dm = m[2].match(/^(.*?)(?:\s+—\s+(.*))?$/);
    return { num: m[1], label: (dm ? dm[1] : m[2]).trim(), desc: dm && dm[2] ? dm[2].trim() : "", raw };
  }

  // The questionnaire appends a "N. Type something." sentinel row that switches
  // to free text; it must never be answered as a regular option.
  function isSentinelLine(line) {
    return /type something/i.test(String(line || ""));
  }

  function recordAsk(m, title, answer) {
    if (!m) return;
    m.asks = m.asks || [];
    m.asks.push({
      q: cleanUiTitle(title).slice(0, 400),
      a: String(answer || "").slice(0, 400),
      ts: Date.now(),
    });
    if (m.asks.length > 24) m.asks.splice(0, m.asks.length - 24);
  }

  async function postUiAnswer(dialogId, payload, t) {
    const sid = (t && t.key) || CH.chatSessionId || "";
    if (!sid) return { ok: false, error: "no live chat session" };
    try {
      const { res, data } = await window.SCOPE.api("/chat/ui", {}, { sessionId: sid, id: dialogId, ...payload });
      return res.ok ? { ok: true } : { ok: false, error: (data && data.error) || `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }

  function askNote(card, text) {
    if (!card) return;
    let note = card.querySelector(".chat-ask-note");
    if (!note) {
      note = document.createElement("div");
      note.className = "chat-ask-note";
      card.appendChild(note);
    }
    note.textContent = text;
  }

  function setAskStatus(card, text, isErr) {
    if (!card) return;
    let st = card.querySelector(".chat-ask-status");
    if (!st) {
      st = document.createElement("div");
      st.className = "chat-ask-status";
      card.appendChild(st);
    }
    st.hidden = false;
    st.className = "chat-ask-status" + (isErr ? " err" : "");
    st.textContent = text;
  }

  // Disable a question card once it has been answered / declined.
  function markAskAnswered(card, label, declined) {
    if (!card) return;
    card.classList.add("answered");
    card.querySelectorAll(".chat-ask-opt").forEach((b) => { b.disabled = true; });
    const row = card.querySelector(".chat-ask-custom-row");
    if (row) row.remove();
    const x = card.querySelector(".chat-ask-x");
    if (x) x.remove();
    const note = card.querySelector(".chat-ask-note");
    if (note) note.remove();
    if (label != null) setAskStatus(card, declined ? "declined" : "✓ " + label, declined);
  }

  // ui.select: an option list. The sentinel row opens an inline "type your own
  // answer" box instead of answering.
  function showUiSelect(body, m, ev, t) {
    const opts = Array.isArray(ev.options) ? ev.options : [];
    let sentinelIdx = -1;
    opts.forEach((raw, i) => { if (isSentinelLine(parseOptionLine(raw).label)) sentinelIdx = i; });
    const dlg = { mode: "select", id: ev.id, opts, sentinelIdx, m, title: cleanUiTitle(ev.title), t };
    if (t) t.dialogs.set(ev.id, dlg);

    const card = document.createElement("div");
    card.className = "chat-ask";
    card.dataset.id = ev.id;
    let optHtml = "";
    opts.forEach((raw, i) => {
      if (isSentinelLine(parseOptionLine(raw).label)) {
        optHtml +=
          `<button type="button" class="chat-ask-opt chat-ask-opt-other" data-i="${i}">` +
          `<span class="chat-ask-opt-l">✏️ Type your own answer</span>` +
          `<span class="chat-ask-opt-d">Answer in your own words instead of the options</span></button>`;
      } else {
        const p = parseOptionLine(raw);
        optHtml +=
          `<button type="button" class="chat-ask-opt" data-i="${i}">` +
          (p.num ? `<span class="chat-ask-opt-num">${esc(p.num)}</span>` : "") +
          `<span class="chat-ask-opt-b"><span class="chat-ask-opt-l">${esc(p.label)}</span>` +
          (p.desc ? `<span class="chat-ask-opt-d">${esc(p.desc)}</span>` : "") +
          `</span></button>`;
      }
    });
    card.innerHTML =
      `<div class="chat-ask-head"><span class="chat-ask-ic">${ico(ICON_ASK, 13)}</span>` +
      `<div class="chat-ask-q">${esc(dlg.title)}</div>` +
      `<button type="button" class="chat-ask-x" title="Decline — pi is told you dismissed the question">&times;</button></div>` +
      (opts.length ? `<div class="chat-ask-opts">${optHtml}</div>` : "") +
      `<div class="chat-ask-custom-row" hidden>` +
      `<input class="chat-ask-input" type="text" placeholder="Type your own answer…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />` +
      `<button type="button" class="chat-ask-send">Send</button></div>` +
      `<div class="chat-ask-note">pi is waiting for your answer</div>`;
    // The question card belongs above the run pill, and the pill (which stays
    // pinned last) now reports the honest phase — the agent is blocked on the
    // user, not working.
    const runPill = body.querySelector(".chat-live-run");
    if (runPill) body.insertBefore(card, runPill);
    else body.appendChild(card);
    setLiveRunLabel(body, "waiting for your answer…");

    card.querySelector(".chat-ask-x").addEventListener("click", (e) => {
      e.preventDefault();
      void declineUi(dlg, card);
    });
    card.querySelectorAll(".chat-ask-opt").forEach((b) =>
      b.addEventListener("click", () => {
        const raw = dlg.opts[Number(b.dataset.i)];
        if (raw == null) return;
        if (isSentinelLine(parseOptionLine(raw).label)) revealCustom(card);
        else void answerSelect(dlg, card, raw);
      })
    );
    const send = () => submitCustom(dlg, card, card.querySelector(".chat-ask-input").value);
    const sendBtn = card.querySelector(".chat-ask-send");
    const inp = card.querySelector(".chat-ask-input");
    if (sendBtn) sendBtn.addEventListener("click", send);
    if (inp) inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send(); } });
    if (nearBottom()) scrollToBottom();
  }

  function revealCustom(card) {
    const row = card.querySelector(".chat-ask-custom-row");
    if (!row) return;
    row.hidden = false;
    card.classList.add("custom");
    const inp = card.querySelector(".chat-ask-input");
    if (inp) inp.focus();
    askNote(card, "type your answer and press Enter — or pick one of the options above");
  }

  async function answerSelect(dlg, card, raw) {
    askNote(card, "sending your answer…");
    const r = await postUiAnswer(dlg.id, { value: raw }, dlg.t);
    if (!r.ok) { setAskStatus(card, "⚠ " + (r.error || "could not reach pi"), true); return; }
    const p = parseOptionLine(raw);
    recordAsk(dlg.m, dlg.title, p.label);
    markAskAnswered(card, p.label, false);
  }

  // "Type your own answer" on a select card: answer the select with the sentinel
  // row (so pi opens its free-text follow-up), then auto-answer that input with
  // the text the user typed — they answer once, pi sees one custom answer.
  function submitCustom(dlg, card, value) {
    const typed = String(value || "").trim();
    if (!typed) return;
    askNote(card, "sending your answer…");
    const sentinelRaw = dlg.sentinelIdx >= 0 ? dlg.opts[dlg.sentinelIdx] : "";
    if (sentinelRaw) {
      if (dlg.t) dlg.t.pendingCustom = { value: typed, title: dlg.title };
      void postUiAnswer(dlg.id, { value: sentinelRaw }, dlg.t).then((r) => {
        if (!r.ok) {
          if (dlg.t) dlg.t.pendingCustom = null;
          setAskStatus(card, "⚠ " + (r.error || "could not reach pi"), true);
        }
      });
    } else {
      void postUiAnswer(dlg.id, { value: typed }, dlg.t);
      recordAsk(dlg.m, dlg.title, typed);
    }
    markAskAnswered(card, typed, false);
  }

  // ui.input: a free-text dialog. Multi-select questionnaires arrive here too
  // (numbered list in the title, answers as "1,3" or plain custom text).
  function showUiInput(body, m, ev, t) {
    const title = cleanUiTitle(ev.title);
    // Free-text dialog that pi opened for a "type something" answer we already
    // collected — deliver it without making the user type it twice.
    if (t && t.pendingCustom) {
      const pending = t.pendingCustom;
      t.pendingCustom = null;
      void postUiAnswer(ev.id, { value: pending.value }, t);
      recordAsk(m, pending.title || title, pending.value);
      const note = document.createElement("div");
      note.className = "chat-ask chat-ask-auto";
      note.innerHTML =
        `<div class="chat-ask-head"><span class="chat-ask-ic">${ico(ICON_ASK, 13)}</span>` +
        `<div class="chat-ask-q">${esc(title)}</div></div>` +
        `<div class="chat-ask-note">✓ your answer was sent</div>`;
      body.appendChild(note);
      if (nearBottom()) scrollToBottom();
      return;
    }
    const dlg = { mode: "input", id: ev.id, m, title, placeholder: ev.placeholder || "", t };
    if (t) t.dialogs.set(ev.id, dlg);
    const card = document.createElement("div");
    card.className = "chat-ask";
    card.dataset.id = ev.id;
    card.innerHTML =
      `<div class="chat-ask-head"><span class="chat-ask-ic">${ico(ICON_ASK, 13)}</span>` +
      `<div class="chat-ask-q">${esc(title)}</div>` +
      `<button type="button" class="chat-ask-x" title="Decline — pi is told you dismissed the question">&times;</button></div>` +
      `<div class="chat-ask-input-row">` +
      `<textarea class="chat-ask-input" rows="2" placeholder="${esc(dlg.placeholder || "Type your answer…")}" spellcheck="false" autocorrect="off" autocapitalize="off" autocomplete="off"></textarea>` +
      `<button type="button" class="chat-ask-send">Send</button></div>` +
      `<div class="chat-ask-note">pi is waiting for your answer</div>`;
    const runPill = body.querySelector(".chat-live-run");
    if (runPill) body.insertBefore(card, runPill);
    else body.appendChild(card);
    setLiveRunLabel(body, "waiting for your answer…");

    const submit = () => submitInput(dlg, card, card.querySelector(".chat-ask-input").value);
    card.querySelector(".chat-ask-x").addEventListener("click", (e) => {
      e.preventDefault();
      void declineUi(dlg, card);
    });
    const sendBtn = card.querySelector(".chat-ask-send");
    const ta = card.querySelector(".chat-ask-input");
    if (sendBtn) sendBtn.addEventListener("click", submit);
    if (ta) {
      ta.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
      });
      ta.focus();
    }
    if (nearBottom()) scrollToBottom();
  }

  async function submitInput(dlg, card, value) {
    const typed = String(value || "").trim();
    if (!typed) return;
    askNote(card, "sending your answer…");
    const r = await postUiAnswer(dlg.id, { value: typed }, dlg.t);
    if (!r.ok) { setAskStatus(card, "⚠ " + (r.error || "could not reach pi"), true); return; }
    recordAsk(dlg.m, dlg.title, typed);
    markAskAnswered(card, typed, false);
  }

  async function declineUi(dlg, card) {
    if (!dlg) return;
    askNote(card, "declining…");
    const r = await postUiAnswer(dlg.id, { cancelled: true }, dlg.t);
    if (!r.ok) { setAskStatus(card, "⚠ " + (r.error || "could not reach pi"), true); return; }
    recordAsk(dlg.m, dlg.title, "declined");
    markAskAnswered(card, "", true);
  }

  // Append one live event into the in-flight assistant message of a thread.
  // Model updates ALWAYS happen (background threads keep their conversation
  // current); DOM streaming only runs when the thread is the visible one and
  // its live body is resolved. Always target t.live.m: after a msg_start the
  // in-flight message is a NEW bubble, not the aiMsg captured when the prompt
  // was sent.
  function handleChatEvent(ev, t) {
    if (!t || !t.busy || !t.live) return;
    t.liveAt = Date.now(); // feed the stale-run heal (see healStaleRunThreads)
    const attached = t === curThread() && !t.suppressed;
    const body = attached ? t.live.body : null;
    const m = t.live.m;
    switch (ev.type) {
      case "msg_start": {
        // A run can contain several assistant messages (one per LLM call in a
        // tool loop). The first fills the placeholder; each later one becomes
        // its own bubble so a per-message `final` snapshot can't overwrite the
        // text streamed so far — mirroring how session transcripts render.
        if (t.live.isFirst) { t.live.isFirst = false; break; }
        t.live.m.streaming = false;
        // The completed bubble is done — drop its run pill so only the new
        // in-flight bubble shows one (otherwise a tool loop leaves a stale
        // "responding…" pill on every finished message until the final render).
        removeLiveRun(body);
        const m2 = {
          role: "assistant", text: "", thinking: "", tools: [], usage: null,
          model: m.model || CH.chatModel, harness: m.harness || currentHarness(),
          ts: Date.now(), streaming: true,
        };
        // Place the new bubble relative to any queued steer/follow-up bubbles so
        // an earlier run's leftover tool-loop messages land before the queued
        // user message, and the queued run's own messages land right after it.
        let mIdx = t.history.length;
        if (t.live.queue.length) {
          const qi = t.history.indexOf(t.live.queue[0].msg);
          if (qi >= 0) mIdx = qi;
        } else if (t.live.after) {
          const ai = t.history.indexOf(t.live.after.msg);
          if (ai >= 0) mIdx = ai + 1;
        }
        t.history.splice(mIdx, 0, m2);
        if (body && el.msg) {
          const wrap = document.createElement("div");
          wrap.innerHTML = renderChatMsgLivePlaceholder(m2, mIdx);
          const node = wrap.firstElementChild;
          if (node) el.msg.insertBefore(node, el.msg.children[mIdx] || null);
        }
        // Keep the DOM row ↔ history index parity intact for the new live msg.
        const newBody = (body && el.msg && el.msg.children[mIdx])
          ? el.msg.children[mIdx].querySelector(".chat-msg-body")
          : null;
        t.live = { body: newBody || t.live.body, m: m2, isFirst: false, queue: t.live.queue, after: t.live.after };
        if (attached) scheduleScrollToBottom();
        break;
      }
      case "run_start": {
        // A new low-level agent run began. If the user queued a steer/follow-up
        // message, that run is now being processed — adopt its user bubble as
        // the anchor so the assistant response streams in right after it. This
        // is the moment the "waiting for its turn" status is dropped: pi has
        // moved on from queueing and is actually working the message now.
        if (t.live.queue.length) {
          t.live.after = t.live.queue.shift();
          if (attached) setHint("pi is responding to your message…", "busy");
        }
        break;
      }
      case "text":
        streamText(body, m, ev.delta || "");
        break;
      case "thinking":
        streamThinking(body, m, ev.delta || "");
        break;
      case "tool_start":
        streamToolStart(body, m, ev.name || "", ev.args || "");
        break;
      case "tool_end":
        streamToolEnd(body, m, ev.name || "");
        break;
      case "session_modes":
        // The ACP agent's modes (Gemini's plan/yolo, opencode's build/plan…).
        // Rendered as a third composer pill, so a mode is selectable in the app
        // instead of only at the CLI.
        CH.acpModes = Array.isArray(ev.modes) ? ev.modes.filter((m) => m && m.id) : [];
        CH.acpMode = typeof ev.mode === "string" ? ev.mode : CH.acpMode;
        CH.acpModeHarness = currentHarness();
        renderChatMode();
        break;
      case "session_commands": {
        // The live ACP session advertised its slash commands. Remember them for
        // this harness+workspace so a `/` menu opened later paints from the
        // session itself instead of starting a second CLI to re-ask.
        const id = String(ev.harness || m.harness || currentHarness());
        const key = `${id}\u0000${typeof ev.cwd === "string" ? ev.cwd : slashCwd()}`;
        const entry = {
          commands: Array.isArray(ev.commands) ? ev.commands.filter((c) => c && typeof c.command === "string") : [],
          source: typeof ev.source === "string" ? ev.source : "ACP session",
          error: "",
          at: Date.now(),
        };
        CH.slashCommands.set(key, entry);
        if (slash.open && slashKey() === key) updateSlash();
        break;
      }
      case "session":
        // The server announces the real subprocess session id at stream start
        // (it generates one when the request didn't carry one), so answers to
        // extension dialogs can target the right session. It also names the
        // harness that is answering: adopt it onto this bubble, so a reply from
        // Claude Code (or any other CLI) never keeps pi's avatar/name.
        if (ev.sessionId) t.key = ev.sessionId;
        if (ev.harness) m.harness = String(ev.harness);
        if (body) setLiveHarness(body, m);
        if (t === curThread()) syncCurThread();
        break;
      case "ui_open": {
        // A page that attached to a run already in flight: the question pi is
        // BLOCKED on, re-emitted so it can be rendered (and answered) here. An
        // answered dialog is never replayed — its id can no longer be answered,
        // so it would leave a dead card on screen.
        const inner = ev.dlg || {};
        if (!body) break;
        if (inner.type === "ui_input") showUiInput(body, m, inner, t);
        else showUiSelect(body, m, inner, t);
        break;
      }
      case "ui_select":
        // Attached: render an answerable card. Background thread: decline so
        // pi never hangs on an invisible question.
        if (body) showUiSelect(body, m, ev, t);
        else if (t.key) void postUiAnswer(ev.id, { cancelled: true }, t);
        break;
      case "ui_input":
        if (body) showUiInput(body, m, ev, t);
        else if (t.key) void postUiAnswer(ev.id, { cancelled: true }, t);
        break;
      case "ui_notify":
        // Surface non-info notifications (warnings/errors) as a composer hint.
        if (attached && ev.kind && ev.kind !== "info" && el.hint) setHint("ℹ " + (ev.message || ""), ev.kind === "error" ? "err" : "busy");
        break;
      case "usage":
        m.usage = ev.usage || m.usage;
        if (body) updateLiveUsage(body, m);
        break;
      case "final": {
        // Authoritative snapshot (some providers only deliver it on message_end).
        // Only a NON-EMPTY snapshot is applied: message_end for a provider whose
        // content array is empty arrives as text:"" and used to wipe the text
        // that already streamed into this bubble.
        if (typeof ev.text === "string" && ev.text) {
          m.text = ev.text;
          if (body) {
            const elt = body.querySelector(".chat-text.chat-stream-text");
            if (elt) elt.textContent = m.text;
          }
        }
        if (typeof ev.thinking === "string" && ev.thinking) {
          m.thinking = ev.thinking;
          if (body) {
            const det = body.querySelector("details.chat-thinking");
            if (det) det.querySelector("pre").textContent = m.thinking;
          }
        }
        break;
      }
      case "error":
        streamError(body, m, ev.message || "error");
        break;
      default:
        break;
    }
    if (attached) scheduleScrollToBottom();
    // Keep the composer footer in lockstep with the VISIBLE live turn — the
    // usage / final snapshots are exactly what its token + cost numbers are
    // derived from. Coalesced to one render per frame so a burst of usage
    // events doesn't stampede the DOM and make the context gauge blink.
    if (attached && (ev.type === "usage" || ev.type === "final")) scheduleFooterRender();
  }

  function setHint(text, kind) {
    if (!el.hint) return;
    el.hint.textContent = text || "";
    el.hint.classList.toggle("busy", kind === "busy");
    el.hint.classList.toggle("err", kind === "err");
  }

  // True while an IME composition is in flight in the composer. focusComposer()
  // must not blur the field then — blur would commit/abort the composition.
  let inputComposing = false;

  // Focus the message box and put the caret at the end. The extra passes matter
  // after a view switch / session clear: the composer becomes visible in the
  // same task the focus is requested, and some engines only paint the blinking
  // caret once the newly-shown pane has laid out. Without the retry the box
  // looked normal but had no text cursor until the user clicked it (or reloaded).
  function focusComposer() {
    let cycled = false;
    const apply = () => {
      if (!el.input || el.input.disabled) return;
      // A native confirm()/alert() (the delete / clear dialogs) can hand the
      // window back with the composer STILL the activeElement but its blinking
      // caret desynced: the box shows its focus ring yet no caret, and a second
      // focus() is a no-op. Blur first (a no-op when it isn't focused) so the
      // following focus() is always a real focus transition that repaints the
      // caret. Skipped mid-IME composition (blur() would abort it).
      if (!cycled && !inputComposing) {
        cycled = true;
        try { el.input.blur(); } catch { /* ignore */ }
      }
      try { el.input.focus({ preventScroll: true }); } catch { try { el.input.focus(); } catch {} }
      try {
        const n = el.input.value.length;
        el.input.setSelectionRange(n, n);
      } catch { /* setSelectionRange unsupported — focus alone is enough */ }
    };
    apply();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(apply);
  }

  function setComposerEnabled(on) {
    if (!el.input || !el.send || !el.model) return;
    el.input.disabled = !on;
    el.model.disabled = !on;
    if (el.harness) el.harness.disabled = !on;
    // Thinking levels are a Pi concept; an external CLI has no equivalent flag
    // here, so the control is shown disabled rather than pretending it applies.
    if (el.thinking) el.thinking.disabled = !on || !isPiHarness();
    if (el.steer) el.steer.disabled = !on || !isPiHarness();
    if (el.attach) el.attach.disabled = !on;
    // Keep Send enabled while a turn streams so the user can steer / queue a
    // follow-up; the stop button appears in its place of action.
    el.send.disabled = !on;
    if (!on) closeSlash();
    // Losing the composer (workspace cleared) must not leave the host mic open.
    if (!on && CH.listening) void finishListening();
    updateListenButton();
    if (el.stop) el.stop.classList.toggle("show", CH.chatBusy || !!externalStopSid());
    if (el.input) {
      el.input.placeholder = isPiHarness()
        ? "Message the pi coding agent…"
        : `Message ${harnessLabel()}…`;
    }
  }

  function updateHeader() {
    // The Stop button serves the VISIBLE thread's stream AND a terminal run the
    // server gave us a pid for. It used to be toggled only inside
    // setComposerEnabled, which sendPrompt calls before CH.chatBusy is synced —
    // so the button never appeared during the first turn (nothing else re-ran it
    // mid-stream). Keep it in lockstep here; updateHeader runs at turn start and
    // on every poll.
    const extStop = externalStopSid();
    if (el.stop) {
      el.stop.classList.toggle("show", CH.chatBusy || !!extStop);
      el.stop.title = extStop ? "Stop the agent running in your terminal" : "Stop the agent";
      el.stop.setAttribute("aria-label", el.stop.title);
    }
    if (!el.name) return;
    const base = currentWorkspaceName();
    if (!CH.workspace) {
      el.name.textContent = "Select a workspace";
      el.sub.textContent = "";
      el.headerModel.textContent = "";
      if (el.state) el.state.hidden = true;
      if (el.liveDot) { el.liveDot.className = "chat-live-dot"; el.liveDot.title = ""; }
      if (el.btnNew) el.btnNew.disabled = true;
      if (el.btnOpen) el.btnOpen.disabled = true;
      return;
    }
    el.name.textContent = base;
    el.sub.textContent = CH.workspace;
    // Pi reads as just its model; an external harness names itself first, since
    // the same model id can mean different things to different CLIs.
    const headerText = isPiHarness()
      ? (CH.chatModel || "")
      : [harnessLabel(), CH.chatModel || "default"].filter(Boolean).join(" · ");
    el.headerModel.textContent = headerText;
    el.headerModel.title = headerText;
    const orch = wsSessions(CH.workspace).find((s) => (s.agent_name || "").toLowerCase() === "orchestrator");
    const st = orch ? S.activityStatus(orch) : "gray";
    // The visible session may be working somewhere this page does not drive (a
    // pi running in the user's terminal). Its recorded turn lifecycle says so,
    // and the header must show it — just without a Stop button that could not
    // work.
    const extLive = externalRunLive();
    const busy = CH.chatBusy || extLive;
    const stateTxt = busy ? "working" : (CH.chatSessionId ? "ready" : (st === "green" ? "active" : "idle"));
    const stateCls = busy ? "busy" : (CH.chatSessionId ? "" : "off");
    if (el.state) {
      el.state.hidden = false;
      el.state.textContent = stateTxt;
      el.state.className = "chat-header-state " + stateCls;
      el.state.title = extLive
        ? (extStop ? "this session runs in your terminal — Stop signals that pi" : "this session runs in your terminal — stop it there")
        : "";
    }
    if (el.liveDot) {
      el.liveDot.className = "chat-live-dot " + (busy ? "green" : st);
      el.liveDot.title = extLive
        ? "the agent is working in your terminal"
        : busy ? "pi is working…" : st === "green" ? "agent running" : "idle";
    }
    // Where the Stop button would be: an honest marker for a run this page
    // cannot stop (no pid from its events — see externalRunLive/externalStopSid).
    if (el.extRun) {
      el.extRun.hidden = !(extLive && !extStop);
      el.extRun.title = "This session runs in your own terminal — Pi Scope watches it and can stop it once its events carry a process id.";
    }
    if (el.btnNew) {
      // "Start a new session" is available whenever a workspace is open and no
      // turn is running. It used to also require existing history, which left
      // the button dead on an empty/freshly-cleared conversation exactly when
      // the user needed it to (re)arm a session.
      el.btnNew.disabled = busy;
      el.btnNew.title = "Start a new session";
    }
    if (el.btnOpen) {
      el.btnOpen.disabled = !wsSessions(CH.workspace).length;
      el.btnOpen.title = "Open this agent's full timeline (Single view)";
    }
  }

  // ─── Composer / harness + model chooser ──────────────────────────────────
  // The harness pill selects WHICH coding agent answers (Pi, Claude Code, Codex
  // CLI, opencode, …); the model pill next to it selects the model for that
  // harness. Pi's list is the app's enabled-model catalogue; an external CLI's
  // list is the curated aliases its own docs publish (an empty list means the
  // CLI's configured default, shown as "default").
  function harnessList() {
    return Array.isArray(CH.harnesses) ? CH.harnesses : [];
  }
  function harnessInfo(id) {
    const key = String(id || currentHarness());
    return harnessList().find((h) => h && h.id === key) || null;
  }
  function currentHarness() {
    return CH.harness || "pi";
  }
  function isPiHarness() {
    return currentHarness() === "pi";
  }
  function harnessLabel(id) {
    const key = String(id || currentHarness());
    const h = harnessInfo(key);
    if (h?.label) return h.label;
    return key === "pi" ? "Pi" : key;
  }

  // Every assistant message records which harness produced it, so the
  // transcript stays honest after the composer moves to another CLI: a reply
  // Claude Code wrote must not keep the pi avatar. `pi` keeps its familiar
  // glyph/name; an external harness gets a compact mark and its own label.
  const HARNESS_MARKS = {
    pi: "π", claude: "✳", codex: "⌘", gemini: "✦", opencode: "◍",
    cline: "▣", kilo: "K", aider: "A", cursor: "▮", custom: "⚙",
  };
  /** The harness a stored/live message came from ("pi" for legacy messages). */
  function messageHarness(m) {
    return String(m?.harness || "").trim() || "pi";
  }
  function harnessMark(id) {
    const key = String(id || "pi").toLowerCase();
    if (HARNESS_MARKS[key]) return HARNESS_MARKS[key];
    const label = harnessLabel(key);
    return (label.match(/[A-Za-z0-9]/) || ["◆"])[0].toUpperCase();
  }
  function harnessName(id) {
    return id === "pi" ? "pi" : harnessLabel(id);
  }
  /** Update a live bubble's avatar/name when the server names its harness. */
  function setLiveHarness(body, m) {
    if (!body) return;
    const id = messageHarness(m);
    const msg = body.closest(".chat-msg");
    const avatar = msg?.querySelector(".chat-msg-avatar");
    const name = msg?.querySelector(".chat-msg-name");
    const mark = harnessMark(id);
    const label = harnessName(id);
    if (avatar && avatar.textContent !== mark) avatar.textContent = mark;
    if (name && name.textContent !== label) name.textContent = label;
    if (name) name.title = id === "pi" ? "Pi (built-in)" : harnessLabel(id);
  }

  // Fetch the harness catalogue once at boot (and on demand when a picker is
  // opened after the server was unreachable). Five minutes is plenty: a CLI is
  // installed/removed far less often than a page is reloaded.
  async function fetchHarnesses(force) {
    if (!force && CH.harnesses && Date.now() - CH.harnessesAt < 300_000) return;
    try {
      const { res, data } = await window.SCOPE.api("/chat/harnesses");
      if (!res.ok || !Array.isArray(data?.harnesses)) return;
      CH.harnesses = data.harnesses;
      CH.harnessesAt = Date.now();
      // A remembered harness that this install no longer knows (or that was
      // removed) falls back to Pi instead of sending an id the server rejects.
      if (!harnessInfo(CH.harness)) CH.harness = "pi";
      // Ask BEFORE the first paint: the pill shows the wait until this harness's
      // CLI answers, so it must never paint the curated aliases first and swap
      // them out a moment later.
      void loadHarnessModels(CH.harness);
      renderComposerHarness();
      renderComposerModel();
      updateHeader();
    } catch { /* server unreachable — keep the single Pi fallback option */ }
  }

  // Settings → Models can force every harness CLI to be asked again (it shares
  // this page, and its server-side cache is already cleared by then). Drop this
  // page's own five-minute answers so the model pill shows the fresh lists
  // instead of waiting out its TTL.
  window.addEventListener("scope:models-refreshed", () => {
    CH.harnesses = null;
    CH.harnessesAt = 0;
    CH.harnessModelsEpoch += 1;
    CH.harnessModels.clear();
    CH.harnessModelFetches.clear();
    void fetchHarnesses(true);
  });

  // Ask a harness's own CLI for the models it is configured for. Cached in the
  // page (and on the server) for five minutes; a failure leaves the curated
  // aliases in place, so the picker is never empty. Repainting is skipped when
  // the user has already moved to another harness.
  const HARNESS_MODELS_TTL = 5 * 60 * 1000;
  async function loadHarnessModels(id, force) {
    if (!id || id === "pi") return;
    const cached = CH.harnessModels.get(id);
    if (!force && cached && Date.now() - cached.at < HARNESS_MODELS_TTL) return;
    if (CH.harnessModelFetches.has(id)) return CH.harnessModelFetches.get(id);
    const epoch = CH.harnessModelsEpoch;
    const pending = (async () => {
      try {
        const { res, data } = await window.SCOPE.api("/chat/harness-models", { harness: id });
        // A Settings refresh started while this request was in flight: its
        // bypass-the-cache answer is the one that must win.
        if (epoch !== CH.harnessModelsEpoch) return;
        // Every outcome is recorded, an empty or refused one included: the pill
        // shows a wait only until something has ANSWERED, so a failure must end
        // the wait too (and fall back to the curated aliases) rather than leave
        // it spinning forever.
        if (!res.ok || !data) {
          CH.harnessModels.set(id, { models: [], source: null, error: `HTTP ${res.status}`, at: Date.now() });
          return;
        }
        const models = Array.isArray(data.models)
          ? data.models.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim())
          : [];
        CH.harnessModels.set(id, {
          models,
          source: typeof data.source === "string" ? data.source : null,
          error: typeof data.error === "string" ? data.error : null,
          at: Date.now(),
        });
      } catch {
        if (epoch === CH.harnessModelsEpoch) {
          CH.harnessModels.set(id, { models: [], source: null, error: "could not reach the server", at: Date.now() });
        }
      }
      finally {
        CH.harnessModelFetches.delete(id);
        if (epoch === CH.harnessModelsEpoch && id === currentHarness()) {
          renderComposerModel();
          fitComposerSelects();
        }
      }
    })();
    CH.harnessModelFetches.set(id, pending);
    return pending;
  }

  // Paint the harness <select>. Runs before the catalogue arrives too: a single
  // Pi option keeps the pill honest and clickable on a cold boot.
  function renderComposerHarness() {
    if (!el.harness) return;
    const known = harnessList();
    // An empty list means the catalogue has not arrived yet — do NOT fall back to
    // Pi here, or a harness remembered from the last visit would be discarded
    // before its own entry was ever seen (see fetchHarnesses, which validates the
    // remembered id against the real list).
    if (known.length && !known.some((h) => h.id === CH.harness)) CH.harness = "pi";
    const list = known.length ? known : [{ id: "pi", label: "Pi (built-in)", available: true }];
    let html = "";
    for (const h of list) {
      const label = h.available === false ? `${h.label} · not installed` : h.label;
      // Native <option>s are text-only, so the harness glyph the transcript
      // avatars use doubles as the picker's icon (π, ✳, ⌘, ✦, ◍, …).
      const marked = `${harnessMark(h.id)} ${label}`;
      const title = h.available === false
        ? `${h.label} was not found on PATH — install it, or set ${h.bin ? `SCOPE_HARNESS_BIN_${String(h.id).toUpperCase().replace(/[^A-Z0-9]/g, "_")}` : "its binary"}`
        : h.user
          ? `${h.resolved || h.label} — custom harness (Settings → Plugins → Workflow)`
          : (h.resolved || h.label);
      html += `<option value="${esc(h.id)}"${h.id === CH.harness ? " selected" : ""} title="${esc(title)}">${esc(marked)}</option>`;
    }
    // Same no-churn rule as the model select: rewriting an open dropdown
    // closes it and drops focus.
    if (el.harness.innerHTML !== html) el.harness.innerHTML = html;
    syncHarnessChrome();
  }

  // Pi-only chrome: the Agent Team rail edits pi's agent-team configuration
  // (teams, models, tools, skills), which no external CLI reads. While another
  // harness drives the conversation the rail — and its drag handle — is hidden;
  // selecting Pi again brings it back with the layout state it had.
  function syncHarnessChrome() {
    const external = !isPiHarness();
    document.body.classList.toggle("chat-external-harness", external);
    // A command menu opened for the previous harness cannot apply to this one.
    if (external) closeSlash();
    // Modes belong to the harness that advertised them; the next ACP session
    // re-reports its own. Only a real harness change resets them (this function
    // also runs when the catalogue refreshes).
    if (CH.acpModeHarness !== currentHarness()) {
      CH.acpModeHarness = currentHarness();
      CH.acpModes = [];
      CH.acpMode = "";
      renderChatMode();
    }
  }

  // Reset the composer's model to the selected harness's own default. Pi keeps
  // the app's catalogue default; an external CLI starts at the first alias its
  // spec lists (or "" = let the CLI decide).
  function resetModelForHarness() {
    // Whatever model was chosen belongs to the PREVIOUS harness; the model pill
    // offers only the newly selected CLI's own list from here on.
    CH.modelHarness = currentHarness();
    if (isPiHarness()) {
      CH.chatModel = defaultChatModel();
      return;
    }
    // "default" (no --model) for an external CLI: its configured model is a
    // better choice than the first name in a list this app only curates.
    CH.chatModel = "";
  }

  // A provider-qualified model id is "<provider>/<model>". Only the FIRST slash
  // separates the two: "kilo/inclusionai/ling-3.0" is provider "kilo" with the
  // model name "inclusionai/ling-3.0". A bare alias (Claude's "sonnet", a CLI's
  // "default") has no provider, so it stays a single name.
  function modelParts(id) {
    const s = String(id || "");
    const i = s.indexOf("/");
    if (i <= 0 || i === s.length - 1) return { provider: "", name: s };
    return { provider: s.slice(0, i), name: s.slice(i + 1) };
  }

  // Provider first, then model name — the order the model picker lists options
  // in, so every provider's models stay together and providers read A→Z. Bare
  // aliases (a CLI's "sonnet", "opus") have no provider key to sort by, so they
  // keep the order the harness itself reported.
  function compareModelIds(a, b) {
    const A = modelParts(a), B = modelParts(b);
    if (!A.provider && !B.provider) return 0;
    if (!A.provider !== !B.provider) return A.provider ? -1 : 1;
    return A.provider.localeCompare(B.provider) ||
      A.name.localeCompare(B.name) ||
      String(a).localeCompare(String(b));
  }

  // Group model ids into one block per provider: providers read A→Z and the
  // models inside each block read A→Z. A bare alias (no provider, e.g. a
  // harness's "sonnet") has no group of its own and keeps the harness's order.
  function groupModelIds(ids) {
    const groups = new Map(); // provider -> model ids
    for (const id of ids) {
      const { provider } = modelParts(id);
      if (!groups.has(provider)) groups.set(provider, []);
      groups.get(provider).push(id);
    }
    return [...groups.entries()]
      .sort(([a], [b]) => (!a ? 1 : !b ? -1 : a.localeCompare(b)))
      .map(([provider, list]) => ({
        provider,
        ids: provider ? list.slice().sort(compareModelIds) : list,
      }));
  }

  // The option text is the model name alone — the provider is the <optgroup>
  // header, so it is not repeated on every row of the list.
  function modelOptionHtml(id, selected, suffix) {
    const { name } = modelParts(id);
    return `<option value="${esc(id)}"${selected ? " selected" : ""} title="${esc(id)}">${esc(name + (suffix || ""))}</option>`;
  }

  // One <optgroup> per provider, with the model ids under it. Ungrouped bare
  // aliases stay in the order their harness reported.
  function modelOptionsHtml(ids, selected, suffixFor) {
    return groupModelIds(ids).map(({ provider, ids: keys }) => {
      const options = keys
        .map((id) => modelOptionHtml(id, id === selected, suffixFor ? suffixFor(id) : ""))
        .join("");
      return provider ? `<optgroup label="${esc(provider)}">${options}</optgroup>` : options;
    }).join("");
  }

  function renderComposerModel() {
    if (!el.model) return;
    if (!isPiHarness()) {
      // An external harness: the models its own CLI reports (when it can list
      // them) or the curated aliases, always led by "default" — an empty model
      // string, which lets the CLI use the model it is configured for. That is
      // the only safe preselect for a list of hundreds of provider ids.
      const id = currentHarness();
      const h = harnessInfo(id);
      const found = CH.harnessModels.get(id);
      // Nothing has answered for this harness yet, and its own CLI CAN be asked
      // for a list: show the wait. The curated aliases are a suggestion, not a
      // list, and offering them as if they were the CLI's models is exactly the
      // lie this pill must not tell. A harness nothing can be asked about has no
      // wait to show — its aliases are the best knowledge there is.
      const canList = !!(h && (h.canListModels ?? h.modelsArgs));
      const loading = !found && canList;
      const list = loading ? [] : (found && found.models.length ? found.models : (h?.models || []));
      // A model chosen for ANOTHER harness is meaningless to this CLI (a pi
      // `provider/model` id, a Claude alias, …). Drop it back to this harness's
      // default instead of appending it to the list — the pill must only ever
      // offer the selected harness's models.
      if (CH.chatModel && CH.modelHarness !== id) CH.chatModel = "";
      // "default" (empty value) stays pinned first; the rest are grouped by
      // provider so the picker list reads provider → models.
      const models = new Set();
      for (const m of list) if (m) models.add(m);
      // Never silently drop a selection of THIS harness (e.g. one just
      // discovered, or an id the current CLI no longer lists): keep it
      // selectable.
      if (CH.chatModel) models.add(CH.chatModel);
      // Rebuilding thousands of <option>s on every poll is the expensive part,
      // so only touch the DOM when the list or the selection actually changed.
      const sig = `${id}\u0000${found?.at || 0}\u0000${loading ? "wait" : ""}\u0000${list.length}\u0000${list[0] || ""}\u0000${CH.chatModel || ""}`;
      if (CH.modelSig !== sig) {
        CH.modelSig = sig;
        if (loading) {
          // One greyed row: the pill says what it is waiting for instead of
          // offering models the CLI has not confirmed.
          el.model.innerHTML = `<option value="" selected disabled>Loading models…</option>`;
        } else {
          const title = `the ${harnessLabel(id)} default`;
          let html = `<option value=""${CH.chatModel ? "" : " selected"} title="${esc(title)}">default</option>`;
          html += modelOptionsHtml([...models], CH.chatModel || "");
          el.model.innerHTML = html;
        }
      }
      fitComposerSelects();
      renderComposerThinking();
      return;
    }
    CH.modelSig = "";
    // Seed a model when the workspace was opened without a rail click (see
    // ensureChatModel) so the pill always names the model the agent will run.
    ensureChatModel();
    const enabled = CH.teamData?.enabledModels || [];
    const used = new Set();
    for (const s of wsSessions(CH.workspace)) { const q = qualifiedModel(s); if (q) used.add(q); }
    if (CH.chatModel) used.add(CH.chatModel);
    // Enabled models + models this workspace has actually run with, grouped by
    // provider (then name) so the picker is not a mixed-order list.
    const ordered = Array.from(new Set([...enabled, ...used]));

    if (!ordered.length) ordered.push(CH.chatModel || "google/gemini-2.5-flash-lite");
    const html = modelOptionsHtml(ordered, CH.chatModel,
      (m) => (enabled.includes(m) ? "" : " · (session)"));
    // Avoid rewriting the <select> every poll — an innerHTML swap resets the
    // element and would drop an open dropdown. Only patch when the options
    // actually changed.
    if (el.model.innerHTML !== html) el.model.innerHTML = html;
    fitComposerSelects();
    renderComposerThinking();
  }

  // Size the model/thinking pills to the text currently selected rather than
  // letting the native <select> balloon to its widest option (or clip). Text is
  // measured exactly (hidden probe in the select's own font) and the pill
  // reserves room for the native dropdown chevron, so nothing is ever cut off
  // at the right edge. The bar wraps instead of overflowing when a full model
  // id is unusually long.
  let fitProbe = null; // reused hidden span used for text measurement
  function fitComposerSelects() {
    if (!el.model || !el.thinking) return;
    const box = el.composer ? el.composer.querySelector(".chat-composer-box") : null;
    const maxW = box ? Math.max(150, box.clientWidth - 32) : 560;
    for (const sel of [el.harness, el.model, el.thinking]) {
      if (!sel) continue;
      const o = sel.options[sel.selectedIndex];
      if (!o) { sel.style.width = ""; continue; }
      const cs = getComputedStyle(sel);
      // Measuring the label forces layout, and renderComposerModel() runs on
      // every poll — so skip the measurement + style write when the label, its
      // font and the available width are all unchanged (the common case).
      const fitKey = `${maxW}|${o.text}|${cs.fontFamily}|${cs.fontSize}|${cs.fontWeight}|${cs.letterSpacing}`;
      if (sel.dataset.fitKey === fitKey) continue;
      sel.dataset.fitKey = fitKey;
      if (!fitProbe) {
        fitProbe = document.createElement("span");
        fitProbe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;pointer-events:none;left:-9999px;top:0";
        document.body.appendChild(fitProbe);
      }
      fitProbe.style.fontFamily = cs.fontFamily;
      fitProbe.style.fontSize = cs.fontSize;
      fitProbe.style.fontWeight = cs.fontWeight;
      fitProbe.style.letterSpacing = cs.letterSpacing;
      fitProbe.textContent = o.text;
      const textW = fitProbe.getBoundingClientRect().width;
      const padL = parseFloat(cs.paddingLeft) || 10;
      const padR = parseFloat(cs.paddingRight) || 10;
      // Native selects draw their chevron inside the right padding area; keep
      // that space explicit plus a small breather so the label never kisses
      // the pill's rounded right edge.
      const want = Math.ceil(textW + padL + padR + 6);
      sel.style.width = Math.min(maxW, want) + "px";
    }
  }

  // Populate the thinking-level dropdown next to the model. Options come from
  // the current model's supported levels (thinkingLevelMap in the model store)
  // with the default set as fallback; the currently selected level is always
  // present. Persisting the choice (POST /agent-team setThinkingLevel) is wired
  // in the change handler; pi resolves the level at agent start, so the re-arm
  // after the toggle makes it take effect on the next prompt.
  // The ACP harness's own modes (Gemini's Plan/YOLO, opencode's build/plan…).
  // Hidden unless the live session advertised some; the choice is sent with the
  // next prompt, which applies it with `session/set_mode`.
  function renderChatMode() {
    if (!el.mode || !el.modeWrap) return;
    const modes = Array.isArray(CH.acpModes) ? CH.acpModes : [];
    if (!modes.length) {
      CH.acpMode = "";
      if (el.mode.innerHTML) el.mode.innerHTML = "";
      el.modeWrap.hidden = true;
      return;
    }
    if (CH.acpMode && !modes.some((m) => m.id === CH.acpMode)) CH.acpMode = modes[0].id;
    let html = "";
    for (const m of modes) {
      const label = m.name || m.id;
      html += `<option value="${esc(m.id)}"${m.id === CH.acpMode ? " selected" : ""} title="${esc(m.description || label)}">${esc(label)}</option>`;
    }
    if (el.mode.innerHTML !== html) el.mode.innerHTML = html;
    el.modeWrap.hidden = false;
  }

  function renderComposerThinking() {
    if (!el.thinking) return;
    el.thinking.disabled = !!el.input?.disabled || !isPiHarness();
    el.thinking.title = isPiHarness()
      ? "Thinking level — applied to the next session (pi resolves it at agent start)"
      : `${harnessLabel()} has no thinking-level flag here — the control applies to Pi only`;
    const meta = CH.chatModel ? footerModelMeta(CH.chatModel) : null;
    const current = CH.thinkingLevel || CH.footer?.thinking || "high";
    const opts = (meta?.thinkingLevels && meta.thinkingLevels.length ? meta.thinkingLevels : ["off", "low", "medium", "high"]).slice();
    if (!opts.includes(current)) opts.push(current);
    let html = "";
    for (const lvl of opts) {
      html += `<option value="${esc(lvl)}"${lvl === current ? " selected" : ""}>${esc(lvl)}</option>`;
    }
    // Same guard as the model select below: this runs on every poll, and an
    // unconditional innerHTML swap resets the element — closing an open
    // dropdown and dropping focus mid-interaction.
    if (el.thinking.innerHTML !== html) el.thinking.innerHTML = html;
  }

  // ─── Slash commands (composer) ───────────────────────────────────────────
  // A draft that starts with "/" opens the SELECTED harness's own command list.
  // Nothing is copied into this app: /chat/harness-commands asks that harness
  // for the commands IT advertises (ACP available_commands for gemini/opencode/
  // kilo/cline, Claude Code's initialize response, Codex's skill list, pi's
  // get_commands). A harness with no such interface shows no menu. Enter/Tab
  // inserts the command into the message, arrows move, Esc closes.
  const slash = { open: false, items: [], active: 0, query: null, loading: false, status: "", failed: false };
  const SLASH_TTL = 5 * 60 * 1000;

  /** Commands are directory scoped: a project's skills/custom commands only
   *  exist in its checkout. */
  function slashCwd() {
    return CH.workspace || "";
  }
  function slashKey(id = currentHarness()) {
    return `${id}\u0000${slashCwd()}`;
  }
  function slashEntry() {
    return CH.slashCommands.get(slashKey()) || null;
  }
  function slashCommands() {
    const entry = slashEntry();
    return entry && Array.isArray(entry.commands) ? entry.commands : [];
  }

  // Ask the selected harness for its commands. Cached in the page (and for five
  // minutes on the server); the request is deduplicated per harness+workspace
  // so opening the menu twice never starts two CLIs.
  async function loadSlashCommands(force) {
    const id = currentHarness();
    const key = slashKey(id);
    const cached = CH.slashCommands.get(key);
    if (!force && cached && Date.now() - cached.at < SLASH_TTL) return cached;
    if (CH.slashFetches.has(key)) return CH.slashFetches.get(key);
    const pending = (async () => {
      let entry = { commands: [], source: null, error: "", at: Date.now() };
      try {
        const { res, data } = await window.SCOPE.api("/chat/harness-commands", { harness: id, cwd: slashCwd() });
        if (res.ok && data) {
          entry = {
            commands: Array.isArray(data.commands)
              ? data.commands.filter((c) => c && typeof c.command === "string" && /^\/\S+$/.test(c.command))
                .map((c) => ({
                  command: c.command,
                  description: typeof c.description === "string" ? c.description : "",
                  // ACP calls it `input.hint`; the server normalizes it to this.
                  argumentHint: typeof c.argumentHint === "string" ? c.argumentHint : "",
                }))
              : [],
            source: typeof data.source === "string" ? data.source : null,
            error: typeof data.error === "string" ? data.error : "",
            at: Date.now(),
          };
        }
      } catch { /* server unreachable — the menu explains it below */ }
      CH.slashCommands.set(key, entry);
      return entry;
    })();
    CH.slashFetches.set(key, pending);
    try {
      return await pending;
    } finally {
      CH.slashFetches.delete(key);
    }
  }

  // Kick off discovery for the harness on screen; repaints the menu when it lands
  // if the user is still looking at the same draft.
  function ensureSlashCommands(force) {
    const id = currentHarness();
    const key = slashKey(id);
    const cached = CH.slashCommands.get(key);
    if (!force && cached && Date.now() - cached.at < SLASH_TTL) return;
    if (CH.slashFetches.has(key)) return;
    void loadSlashCommands(force).then(() => {
      if (slash.open && slashKey() === key) updateSlash();
    });
  }

  /** Text after the leading "/" while the whole draft is one command token. */
  function slashQuery() {
    if (!el.input) return null;
    const m = /^\/(\S*)$/.exec(el.input.value);
    return m ? m[1].toLowerCase() : null;
  }

  function closeSlash() {
    if (!slash.open) return;
    slash.open = false;
    slash.items = [];
    slash.active = 0;
    slash.query = null;
    slash.loading = false;
    slash.status = "";
    slash.failed = false;
    if (el.slash) {
      el.slash.hidden = true;
      el.slash.innerHTML = "";
    }
  }

  function paintSlash() {
    if (!el.slash) return;
    const rows = slash.items.map((c, i) =>
      `<button type="button" class="chat-slash-item${i === slash.active ? " active" : ""}"` +
      ` data-slash="${esc(c.command)}" role="option" aria-selected="${i === slash.active ? "true" : "false"}">` +
      `<span class="chat-slash-cmd">${esc(c.command)}</span>` +
      (c.argumentHint ? `<span class="chat-slash-hint">${esc(c.argumentHint)}</span>` : "") +
      `<span class="chat-slash-desc">${esc(c.description || "")}</span></button>`).join("");
    el.slash.innerHTML =
      `<div class="chat-slash-head"><span>Slash commands</span>` +
      `<span class="chat-slash-harness">${esc(harnessLabel())}` +
      `<button type="button" class="chat-slash-refresh" data-slash-refresh title="Ask ${esc(harnessLabel())} for its commands again" aria-label="Refresh commands">&#8635;</button>` +
      `</span></div>` +
      `<div class="chat-slash-list">${rows}</div>` +
      (slash.status ? `<div class="chat-slash-status${slash.failed ? " err" : ""}">${esc(slash.status)}</div>` : "");
    el.slash.hidden = false;
    slash.open = true;
  }

  /** Recompute the menu from the composer's draft (called on every input). */
  function updateSlash() {
    const q = slashQuery();
    if (q === null) { closeSlash(); return; }
    const id = currentHarness();
    const info = harnessInfo(id);
    // The harness publishes no command interface (Aider, Cursor Agent, a custom
    // Workflow CLI): no menu is more honest than an invented list.
    if (info && info.hasCommands === false) { closeSlash(); return; }
    if (!CH.slashCommands.has(slashKey(id))) ensureSlashCommands();
    const entry = slashEntry();
    const all = slashCommands();
    const loading = CH.slashFetches.has(slashKey(id));
    // Filtering is by command name only: matching descriptions too would keep
    // surprising rows in the list (typing "/co" matching "account status").
    const items = q ? all.filter((c) => c.command.toLowerCase().startsWith("/" + q)) : all;
    slash.loading = loading;
    slash.failed = !!(entry && entry.error);
    if (loading && !all.length) {
      slash.status = `Reading commands from ${harnessLabel(id)}…`;
    } else if (entry && entry.error) {
      slash.status = entry.error;
    } else if (entry && !all.length) {
      slash.status = `${harnessLabel(id)} did not advertise any commands.`;
    } else if (!items.length) {
      slash.status = q ? `No command matches /${q}.` : "";
    } else {
      slash.status = "";
    }
    // Nothing to show yet and nothing to say about it: keep the composer clean.
    if (!all.length && !slash.status) { closeSlash(); return; }
    // A changed query starts at the top; arrows moving within the same list keep
    // the highlighted row.
    if (q !== slash.query) slash.active = 0;
    slash.query = q;
    slash.items = items;
    if (slash.active >= items.length) slash.active = Math.max(0, items.length - 1);
    paintSlash();
  }

  function moveSlash(delta) {
    if (!slash.open || !slash.items.length) return;
    slash.active = (slash.active + delta + slash.items.length) % slash.items.length;
    paintSlash();
  }

  /** Put a command into the composer, ready for its arguments. */
  function insertSlash(item) {
    if (!item || !el.input) return;
    el.input.value = `${item.command} `;
    closeSlash();
    try { el.input.focus({ preventScroll: true }); } catch { /* ignore */ }
    try {
      const n = el.input.value.length;
      el.input.setSelectionRange(n, n);
    } catch { /* ignore */ }
    autoGrow(el.input);
    setHint(item.description || item.command, "");
  }

  // ─── Composer footer (pi custom-footer port) ────────────────────────────
  // Two status lines under the input mirroring the pi terminal's custom-footer
  // extension: model/thinking, token stats, cost, context bar, elapsed, cwd,
  // git branch (line 1); provider pricing + opencode-go rolling $ usage (line
  // 2). Model metadata (context window, max tokens, $/M) and branch/thinking
  // come from the server's /chat/footer endpoint; token/cost/context numbers
  // from the visible session's /stats.
  function cfFmt(n) {
    n = Number(n) || 0;
    if (n < 1000) return `${n}`;
    if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
    return `${(n / 1_000_000).toFixed(1)}M`;
  }

  function cfElapsed(firstTs) {
    if (!firstTs) return "";
    const t = typeof firstTs === "number" ? firstTs : Date.parse(firstTs);
    if (Number.isNaN(t)) return "";
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rs = s % 60;
    if (m < 60) return `${m}m${rs ? rs + "s" : ""}`;
    const h = Math.floor(m / 60);
    return `${h}h${m % 60 ? (m % 60) + "m" : ""}`;
  }

  function cfReset(sec) {
    const s = Math.max(0, Math.floor(sec));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return h > 0 ? `${d}d${h}h` : `${d}d`;
    if (h > 0) return m > 0 ? `${h}h${m}m` : `${h}h`;
    if (m > 0) return `${m}m`;
    return `${s}s`;
  }

  function footerModelMeta(model) {
    return CH.footer?.modelMeta?.[model] || null;
  }

  // Fetch the static footer data (branch, thinking, model metadata, go usage).
  // Throttled to once per 30s; `force` skips the throttle (workspace switch).
  async function fetchChatFooter(force) {
    if (!CH.workspace || document.hidden) return;
    const now = Date.now();
    if (!force && CH.footerFetchedAt && now - CH.footerFetchedAt < 30000) return;
    CH.footerFetchedAt = now;
    try {
      const { res, data } = await window.SCOPE.api("/chat/footer", { cwd: CH.workspace });
      if (res.ok && data) {
        CH.footer = data;
        renderComposerThinking();
        renderChatFooter();
        // The server's live go-usage fetch lands ~2s after the first request;
        // the first response carries DB fallback values (resetSec -1). Re-fetch
        // once shortly after so the real rolling percentages show up quickly.
        if (!CH.footerGoRetry && CH.footer?.goUsage && goUsageIsStale(CH.footer.goUsage)) {
          CH.footerGoRetry = true;
          setTimeout(() => { CH.footerGoRetry = false; fetchChatFooter(true); }, 5000);
        }
      }
    } catch { /* server unreachable — keep last snapshot */ }
  }

  // True while none of the windows carries a live reset boundary yet (the
  // server falls back to local $ sums until its API refresh completes).
  function goUsageIsStale(go) {
    return ["h5", "wk", "mo"].every((k) => !go[k] || (go[k].resetSec ?? -1) < 0);
  }

  // Aggregate the usage carried by the assistant messages currently on screen
  // (the same snapshots that feed each bubble's badges). Deriving the footer
  // numbers from the visible thread — instead of a server /stats round-trip —
  // means they always match what the user is looking at: they can't lag the DB
  // flush, point at the wrong session, or show stray zeros while a recorded
  // session is still being written to.
  function convUsage() {
    const agg = { input: 0, output: 0, cost: 0, count: 0, ctx: 0, model: "", firstTs: 0 };
    for (const m of CH.chatHistory) {
      const u = m.usage;
      if (m.role !== "assistant" || !u) continue;
      const n = (a, b) => Number(a ?? b ?? 0) || 0;
      agg.input += n(u.input);
      agg.output += n(u.output);
      agg.cost += n(u.cost_total, u.cost?.total);
      agg.count++;
      if (m.model) agg.model = m.model;
      if (!agg.firstTs) agg.firstTs = m.ts || 0;
      // Last-message context ≈ the full prefix sent this turn — input plus any
      // cache reads/writes — mirroring pi's terminal context bar.
      if (u.input != null || u.cache_read != null || u.cacheRead != null) {
        agg.ctx = n(u.input) + n(u.cache_read, u.cacheRead) + n(u.cache_write, u.cacheWrite);
      }
    }
    return agg;
  }

  // Footer line icons — inline stroke SVGs from the same lucide-style family
  // used across the chat canvas, so they render crisply on every platform
  // instead of fallback unicode glyphs.
  const CF_ICON = {
    up: `<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>`,
    down: `<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>`,
    clock: `<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>`,
    folder: `<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>`,
    branch: `<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>`,
    dollar: `<line x1="12" y1="2" x2="12" y2="22"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>`,
    gauge: `<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>`,
    wallet: `<path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4Z"/>`,
    repeat: `<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>`,
    activity: `<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>`,
  };
  function cfIco(name, size) {
    return `<svg viewBox="0 0 24 24" width="${size || 11}" height="${size || 11}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${CF_ICON[name] || ""}</svg>`;
  }

  // Slim rounded gauge bar used for the context window and the rolling usage
  // windows. Fill colour shifts green → amber → red as utilization climbs.
  function cfBar(pct, size) {
    const w = Math.max(0, Math.min(100, Number(pct) || 0));
    const cls = w > 90 ? "cf-err" : w > 70 ? "cf-warn" : "cf-success";
    return `<span class="cf-bar cf-bar-${size || "md"}"><span class="cf-fill ${cls}" style="width:${w.toFixed(2)}%"></span></span>`;
  }

  // Cost with precision that survives sub-cent spends (footer rounds up only
  // once the total is meaningful, instead of snapping tiny amounts to $0.00).
  function cfCost(n) {
    n = Number(n) || 0;
    if (n === 0) return "$0";
    if (n >= 0.01) return `$${n.toFixed(2)}`;
    return `$${n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  }

  let footerHtml = null; // last markup written to the composer footer
  function renderChatFooter() {
    if (!el.footer) return;
    if (!CH.workspace) {
      if (footerHtml === "") return;
      footerHtml = "";
      el.footer.innerHTML = "";
      return;
    }
    const sep = `<span class="cf-sep">·</span>`;
    const sid = CH.openSid || CH.chatSessionId;
    const s = CH.sessions.find((x) => x.session_id === sid);
    const conv = convUsage();

    // Two model scopes drive the footer:
    //  • the model that produced the visible thread (when a conversation is on
    //    screen) sets the context-window denominator — tokens can only be
    //    gauged against the window they actually ran in;
    //  • the composer-selected model drives the provider/pricing row, so
    //    changing the Model dropdown updates that UI immediately.
    const chatModel = CH.chatModel || "";
    const threadModel = conv.model || (s ? qualifiedModel(s) : "") || "";
    const winModel = threadModel || chatModel;
    const winMeta = winModel ? footerModelMeta(winModel) : null;
    const ctxWin = winMeta?.contextWindow || 0;
    const selModel = chatModel || threadModel;
    const selMeta = selModel ? footerModelMeta(selModel) : null;
    const provider = selMeta?.provider || (selModel ? selModel.split("/")[0] : "");

    // ── Row 1: conversation telemetry chips · right-aligned session meta ──
    // Cost and the context gauge are ALWAYS visible once a workspace is open:
    // cost reads $0 before any spend, and the context gauge reads 0% / window
    // before any tokens — so the spend + context readout never disappears. The
    // token in/out chips appear once a thread exists and stay mounted for the
    // whole thread (the live usage stream can briefly deliver all-zero input,
    // which previously dropped the count to 0 and made chips blink on/off).
    const hasThread = CH.chatHistory.some((m) => m.role === "assistant");
    const chips = [];
    // Cost chip — always present. The dollar glyph is already the chip's icon,
    // so the amount itself renders without a second currency symbol.
    chips.push(`<span class="cf-chip cf-cost" title="Total spent on this conversation">${cfIco("dollar", 10)}<span>${esc(cfCost(conv.cost).replace(/^\$/, ""))}</span></span>`);
    // Token in/out chips — shown once a thread exists, kept mounted for it.
    if (hasThread) {
      chips.push(
        `<span class="cf-chip" title="${esc(`${cfFmt(conv.input)} input tokens · ${cfFmt(conv.output)} output tokens across the conversation shown`)}">` +
        `<span class="cf-in">${cfIco("up", 9)}${cfFmt(conv.input)}</span>` +
        `<span class="cf-out">${cfIco("down", 9)}${cfFmt(conv.output)}</span>` +
        `</span>`
      );
    }
    // Context gauge — always shown once a workspace is open, so the context
    // readout never disappears. When the window is known it reads
    // `N% / window`; when a model has no declared window (rare) it still
    // renders the used-context figure with a neutral denominator.
    if (ctxWin > 0) {
      const pct = Math.min(100, (conv.ctx / ctxWin) * 100);
      chips.push(
        `<span class="cf-ctx" title="${esc(`context ${pct.toFixed(1)}% of the ${cfFmt(ctxWin)} window${winMeta?.maxTokens ? ` (max output ${cfFmt(winMeta.maxTokens)})` : ""}`)}">` +
        cfIco("gauge", 10) +
        `<span class="cf-ctx-l">ctx</span>` +
        cfBar(pct, "ctx") +
        `<span class="cf-ctx-p">${pct.toFixed(0)}%</span>` +
        `<span class="cf-ctx-cap">/${cfFmt(ctxWin)}</span>` +
        `</span>`
      );
    } else {
      // No declared context window — still surface the used tokens so the
      // indicator is permanently visible rather than blinking out.
      chips.push(
        `<span class="cf-ctx cf-ctx-unknown" title="Context window not known for the selected model; showing tokens used">` +
        cfIco("gauge", 10) +
        `<span class="cf-ctx-l">ctx</span>` +
        `<span class="cf-ctx-p">${cfFmt(conv.ctx)}</span>` +
        `<span class="cf-ctx-cap">tk</span>` +
        `</span>`
      );
    }

    const metaParts = [];
    const startTs = (s && s.first_ts) || conv.firstTs || 0;
    const elapsed = startTs ? cfElapsed(startTs) : "";
    if (elapsed) metaParts.push(`<span class="cf-meta-it cf-dim">${cfIco("clock", 10)}${esc(elapsed)}</span>`);
    const cwdShort = CH.workspace.split("/").filter(Boolean).slice(-2).join("/") || CH.workspace;
    metaParts.push(`<span class="cf-meta-it cf-muted">${cfIco("folder", 10)}${esc(cwdShort)}</span>`);
    if (CH.footer?.branch) metaParts.push(`<span class="cf-meta-it cf-accent">${cfIco("branch", 10)}${esc(CH.footer.branch)}</span>`);

    // ── Row 2: provider pricing · rolling go usage ──
    const sub = [];
    if (provider) {
      const mCost = selMeta?.cost || {};
      const hasPrice = mCost.input != null || mCost.output != null;
      const px = (v) => (Number(v) === 0 ? "free" : v == null ? null : `$${Number(v).toFixed(2)}/M`);
      let s2 = `${cfIco("wallet", 10)}<b>${esc(provider)}</b>`;
      if (hasPrice) {
        const pi = px(mCost.input);
        const po = px(mCost.output);
        if (pi != null) s2 += `<span class="cf-sub-dim">in ${pi}</span>`;
        if (po != null) s2 += `<span class="cf-sub-text">out ${po}</span>`;
        if (mCost.cacheRead) s2 += `<span class="cf-sub-cache">${cfIco("repeat", 9)}$${Number(mCost.cacheRead).toFixed(2)}/M read</span>`;
      }
      sub.push(`<span class="cf-pay">${s2}</span>`);
    }
    if (provider === "opencode-go" && CH.footer?.goUsage) {
      const go = CH.footer.goUsage;
      const win = (label, key) => {
        const w = go[key] || {};
        const pct = Number(w.pct) || 0;
        let h =
          `<span class="cf-go" title="${esc(`go ${label} window — ${pct.toFixed(0)}% of the rolling limit`)}">` +
          `<span class="cf-go-l">${label}</span>` +
          cfBar(pct, "go") +
          `<span class="cf-go-p cf-${pct > 75 ? "err" : pct > 50 ? "warn" : "success"}">${pct.toFixed(0)}%</span></span>`;
        if (w.resetSec != null && w.resetSec >= 0) {
          h += `<span class="cf-reset" title="resets in ${esc(cfReset(w.resetSec))}">${cfIco("clock", 9)}${esc(cfReset(w.resetSec))}</span>`;
        }
        return h;
      };
      sub.push(
        `<span class="cf-go-all">` +
        `<span class="cf-go-title">${cfIco("activity", 10)}go usage</span>` +
        win("5h", "h5") + win("wk", "wk") + win("mo", "mo") +
        `</span>`
      );
    }

    const html =
      `<div class="cf-row cf-main">` +
      `<span class="cf-chips">${chips.join("")}</span>` +
      (metaParts.length ? `<span class="cf-meta">${metaParts.join(sep)}</span>` : "") +
      `</div>` +
      (sub.length ? `<div class="cf-row cf-sub">${sub.join(sep)}</div>` : "");
    // The footer is rebuilt once per frame while a turn streams and on a 30s
    // tick otherwise; skip the DOM write when the rendered values are the same
    // (a usage event that doesn't move the formatted chips, an idle tick).
    if (footerHtml === html) return;
    footerHtml = html;
    el.footer.innerHTML = html;
  }

  function autoGrow(textarea) {
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = Math.min(200, textarea.scrollHeight) + "px";
  }

  // ─── Dictation (speech to text) ───────────────────────────────────────────
  // Dictation mirrors the pi `speech-to-text` extension: the SCOPE server
  // records the host microphone (sox/arecord/ffmpeg) and transcribes the clip
  // with Groq Whisper. The browser never speaks to a speech service itself, so
  // this needs no Web-Speech/Google connection. The mic is only shown while
  // that extension is enabled in the pi settings, since it is the pipeline the
  // button drives (`GROQ_API_KEY` + speech-to-text.json).
  function sttExtensionOn() {
    const exts = CH.teamData?.extensions || [];
    return exts.some((ex) =>
      ex.enabled && ex.available && /speech-to-text|stt/i.test(ex.name || ex.path || "")
    );
  }

  function updateListenButton() {
    if (!el.listen) return;
    const on = sttExtensionOn();
    el.listen.style.display = on ? "" : "none";
    el.listen.classList.toggle("on", CH.listening);
    el.listen.setAttribute("aria-pressed", CH.listening ? "true" : "false");
    if (CH.listening) {
      el.listen.disabled = false;
      el.listen.title = "Stop dictation and insert the transcript";
      return;
    }
    if (CH.sttInFlight) {
      el.listen.disabled = true;
      el.listen.title = "Transcribing…";
      return;
    }
    const info = CH.sttInfo;
    const noKey = !!info && !info.hasApiKey;
    const noRec = !!info && !info.recorderAvailable;
    el.listen.disabled = !on || !CH.workspace || noKey || noRec;
    el.listen.title = noKey
      ? "Speech to text needs GROQ_API_KEY — export it in your shell profile (~/.bashrc, ~/.zshrc) or add \"apiKey\" to speech-to-text.json"
      : noRec
        ? "No audio recorder found (install sox, alsa-utils or ffmpeg)"
        : "Dictate a message (speech to text)";
  }

  // Ask the server whether the host can record and transcribe. Cached per
  // workspace — the config it reads (<project>/.pi/speech-to-text.json) is
  // per project, so switching workspaces re-checks.
  async function refreshSttStatus() {
    const cwd = CH.workspace;
    if (!cwd || CH.sttFetching) return;
    CH.sttFetching = true;
    try {
      const { res, data } = await window.SCOPE.api("/chat/stt/status", { cwd });
      if (res.ok && cwd === CH.workspace) { CH.sttInfo = data; CH.sttInfoCwd = cwd; }
    } catch { /* server unreachable — leave the mic disabled */ }
    CH.sttFetching = false;
    updateListenButton();
  }

  // Re-evaluate the mic whenever the team snapshot changes (enable/disable the
  // speech-to-text extension, switch workspace).
  function renderSttButton() {
    if (sttExtensionOn() && CH.workspace && CH.sttInfoCwd !== CH.workspace && !CH.sttFetching) {
      void refreshSttStatus();
    }
    updateListenButton();
  }

  // Level-meter cadence and the quiet period after which we prompt "no signal?"
  // (mirrors the pi extension's footer meter).
  const STT_LEVEL_MS = 150;
  const STT_NO_SIGNAL_MS = 2500;
  const STT_METER_SEGMENTS = 8;

  function stopSttTicker() {
    if (CH.sttTimer) { clearTimeout(CH.sttTimer); CH.sttTimer = null; }
  }

  function sttLevelBar(level) {
    const filled = Math.max(0, Math.min(STT_METER_SEGMENTS, Math.round((level || 0) * STT_METER_SEGMENTS)));
    return "█".repeat(filled) + "░".repeat(STT_METER_SEGMENTS - filled);
  }

  // The recording hint carries a level bar, which only lines up in a monospace
  // font — so it is written as HTML (setHint sets text and would not style the
  // bar). Same busy/err classes as setHint so the states stay consistent.
  function setSttHint(bar, clock, note) {
    if (!el.hint) return;
    el.hint.innerHTML =
      `<span class="chat-stt-bar">${esc(bar)}</span>` +
      `<span class="chat-stt-clock">${esc(clock)}</span>` +
      (note ? `<span class="chat-stt-note">${esc(note)}</span>` : "");
    el.hint.classList.add("busy");
    el.hint.classList.remove("err");
  }

  // Recording clock + live level meter. Each tick asks the server for the RMS
  // level of the audio it is capturing (the browser can't see the host's mic)
  // and redraws the hint as `████░░░░ 0:05`. Self-scheduling, so a slow reply
  // just skips a frame instead of stacking requests. The server caps a clip at
  // maxDurationSeconds and auto-transcribes; the client finishes at the same
  // mark so a transcript still lands if the user walked away.
  function startSttTicker() {
    stopSttTicker();
    let level = 0;
    let silentMs = 0;
    const paint = (transcribing) => {
      const secs = Math.floor((Date.now() - CH.sttStartedAt) / 1000);
      const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
      if (transcribing) {
        setSttHint(sttLevelBar(0), clock, "transcribing…");
        return;
      }
      setSttHint(
        sttLevelBar(level),
        clock,
        silentMs > STT_NO_SIGNAL_MS ? "no signal? — click the mic to stop" : "click the mic to stop"
      );
    };
    const step = async () => {
      if (!CH.listening) return;
      const secs = Math.floor((Date.now() - CH.sttStartedAt) / 1000);
      if (secs > CH.sttMaxSeconds) { void finishListening(); return; }
      let status = null;
      try {
        status = (await window.SCOPE.api("/chat/stt/status", { cwd: CH.workspace })).data;
      } catch { /* server unreachable — keep the last level */ }
      if (!CH.listening) return; // the user stopped while the request was in flight
      // The server auto-stopped (clip cap) and has the transcript ready.
      if (status && status.recording === false) { void finishListening(); return; }
      if (status) { level = status.level || 0; silentMs = status.silentMs || 0; }
      paint(secs >= CH.sttMaxSeconds);
      CH.sttTimer = setTimeout(() => { void step(); }, STT_LEVEL_MS);
    };
    CH.sttTimer = setTimeout(() => { void step(); }, 0);
  }

  // Splice the transcript into the composer at the caret it was recorded from,
  // preserving whatever the user typed before and after the recording started.
  function insertDictation(text) {
    if (!el.input || !text) return;
    let spoken = text.trim();
    if (!spoken) return;
    const base = CH.listenBase || "";
    const tail = CH.listenTail || "";
    if (base && !/\s$/.test(base)) spoken = " " + spoken;
    if (tail && !/^\s/.test(tail)) spoken += " ";
    el.input.value = base + spoken + tail;
    const caret = (base + spoken).length;
    try { el.input.setSelectionRange(caret, caret); } catch { /* not focusable */ }
    autoGrow(el.input);
  }

  // ─── Composer attachments ─────────────────────────────────────────────────
  // Files, images and documents the user stages in the composer. Only the PATH
  // is carried into the prompt (see SCOPE.attachmentsBlock) — pi reads each file
  // with its own tools, the bytes never enter the prompt. On the desktop build a
  // native dialog hands over real paths; in a browser the bytes are uploaded to
  // the workspace (POST /chat/attach) and the workspace-relative path comes back.
  const ICON_ATT_IMAGE =
    `<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>`;
  const ICON_ATT_FILE =
    `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>`;
  const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico|heic|heif|tiff?)$/i;

  function attachKind(name) { return IMAGE_EXT_RE.test(String(name || "")) ? "image" : "file"; }
  function attachIcon(kind) { return ico(kind === "image" ? ICON_ATT_IMAGE : ICON_ATT_FILE, 13); }
  function attachBasename(p) {
    const parts = String(p || "").replace(/\\/g, "/").split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : String(p || "");
  }

  function renderAttachments() {
    if (!el.attachments) return;
    const list = CH.attachments;
    if (!list.length) { el.attachments.hidden = true; el.attachments.innerHTML = ""; return; }
    el.attachments.hidden = false;
    el.attachments.innerHTML = list.map((a) =>
      `<span class="chat-attach-chip${a.uploading ? " uploading" : ""}${a.err ? " err" : ""}" data-att-id="${esc(String(a.id))}" title="${esc(a.err || a.path || a.name || "")}">` +
        attachIcon(a.kind) +
        `<span class="chat-attach-chip-name">${esc(a.uploading ? `${a.name} — uploading…` : (a.err || a.name))}</span>` +
        `<button type="button" class="chat-attach-chip-x" data-att-remove="${esc(String(a.id))}" title="Remove attachment" aria-label="Remove attachment">✕</button>` +
      `</span>`
    ).join("");
  }

  function removeAttachment(id) {
    const i = CH.attachments.findIndex((a) => String(a.id) === String(id));
    if (i >= 0) { CH.attachments.splice(i, 1); renderAttachments(); }
  }

  function clearAttachments() {
    if (!CH.attachments.length) return;
    CH.attachments = [];
    renderAttachments();
  }

  // The paths to send: everything settled (an in-flight upload has no path yet,
  // a failed one is dropped rather than sent as a broken reference).
  function pendingAttachmentPaths() {
    return CH.attachments.filter((a) => !a.uploading && !a.err && a.path).map((a) => a.path);
  }
  function attachmentsUploading() { return CH.attachments.some((a) => a.uploading); }

  // The message text with the attachment block appended (only when there is
  // something attached). `paths` is captured before the composer clears so the
  // SENT prompt and the SAVED user bubble agree.
  function withAttachmentBlock(text, paths) {
    const block = (typeof S.attachmentsBlock === "function") ? S.attachmentsBlock(paths) : "";
    const t = String(text == null ? "" : text).trim();
    if (!block) return t;
    return t ? `${t}\n\n${block}` : block;
  }

  // A workspace-relative path when the file lives inside the workspace pi runs
  // in (it reads it as-is), else the absolute path.
  function relForPrompt(abs) {
    const cwd = String(CH.workspace || "").replace(/[/\\]+$/, "");
    if (!cwd) return abs;
    const norm = (p) => String(p).replace(/\\/g, "/");
    const a = norm(abs), c = norm(cwd);
    if (a === c) return ".";
    if (a.startsWith(c + "/")) return a.slice(c.length + 1);
    return abs;
  }

  function addAttachmentPath(absPath) {
    const p = String(absPath || "").trim();
    if (!p) return;
    const name = attachBasename(p) || p;
    CH.attachments.push({ id: ++CH.attachSeq, name, path: relForPrompt(p), kind: attachKind(name) });
  }

  function readFileBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || "").replace(/^data:[^;]*;base64,/, ""));
      r.onerror = () => reject(r.error || new Error("could not read file"));
      r.readAsDataURL(file);
    });
  }

  // Browser fallback: upload each picked file into the workspace and keep the
  // returned relative path. Shown as a chip the moment it is queued, so a large
  // file is visibly in flight rather than the click appearing to do nothing.
  async function addAttachmentFiles(files) {
    const list = [...(files || [])];
    if (!list.length) return;
    for (const file of list) {
      const id = ++CH.attachSeq;
      CH.attachments.push({ id, name: file.name, kind: attachKind(file.name), uploading: true });
      renderAttachments();
      try {
        const data = await readFileBase64(file);
        const { res, data: out } = await window.SCOPE.api("/chat/attach", {}, { cwd: CH.workspace, name: file.name, data });
        const chip = CH.attachments.find((a) => a.id === id);
        if (!chip) continue; // removed while the upload was in flight
        if (!res.ok || !out?.ok) throw new Error(out?.error || `HTTP ${res.status}`);
        chip.uploading = false;
        chip.path = out.path;
        chip.name = out.name || file.name;
      } catch (err) {
        const chip = CH.attachments.find((a) => a.id === id);
        if (chip) { chip.uploading = false; chip.err = `failed — ${String(err?.message || err)}`; }
      }
      renderAttachments();
    }
  }

  // Attach: a native dialog when the desktop bridge is present (real paths, no
  // upload), else the hidden file input (uploaded into the workspace).
  async function pickAttachments() {
    if (!CH.workspace) { setHint("choose a workspace first", "err"); return; }
    if (typeof window.scopeNative?.pickFiles === "function") {
      let paths = [];
      try { paths = await window.scopeNative.pickFiles(); } catch { paths = []; }
      for (const p of (paths || [])) addAttachmentPath(p);
      if (el.attachments) { renderAttachments(); }
      if (paths && paths.length) setHint(`${paths.length} file${paths.length === 1 ? "" : "s"} attached`, "");
      return;
    }
    el.attachInput?.click();
  }


  async function startListening() {
    if (CH.listening || CH.sttInFlight || !CH.workspace || !sttExtensionOn()) return;
    const input = el.input;
    const selStart = input ? input.selectionStart : 0;
    const selEnd = input ? input.selectionEnd : selStart;
    CH.listenBase = input ? input.value.slice(0, selStart) : "";
    CH.listenTail = input ? input.value.slice(selEnd) : "";
    try {
      const { res, data } = await window.SCOPE.api("/chat/stt/start", {}, { cwd: CH.workspace });
      if (!res.ok || !data?.ok) {
        setHint(data?.error || `could not start recording (HTTP ${res.status})`, "err");
        return;
      }
      CH.listening = true;
      CH.sttStartedAt = Date.now();
      CH.sttMaxSeconds = data.maxDurationSeconds || 120;
      updateListenButton();
      startSttTicker();
    } catch (e) {
      setHint(String(e?.message || e), "err");
    }
  }

  // Stop the host recording and insert its transcript. The ticker's auto-finish
  // and a manual mic click can't double-insert: the first call clears
  // CH.listening, and the server returns a finished clip only once.
  async function finishListening() {
    if (!CH.listening) return;
    CH.listening = false;
    stopSttTicker();
    CH.sttInFlight = true;
    updateListenButton();
    setHint("transcribing…", "busy");
    let data = null;
    try {
      data = (await window.SCOPE.api("/chat/stt/stop", {}, {})).data;
    } catch (e) {
      data = { error: String(e?.message || e) };
    }
    CH.sttInFlight = false;
    updateListenButton();
    if (data?.ok && data.text) {
      insertDictation(data.text);
      setHint("", "");
      el.input?.focus();
    } else {
      setHint(data?.error || "transcription failed", "err");
    }
  }

  // ─── Sending ──────────────────────────────────────────────────────────────
  function nearBottom() {
    if (!el.msg) return true;
    return el.msg.scrollHeight - el.msg.scrollTop - el.msg.clientHeight < 150;
  }

  function scrollToBottom(force) {
    if (!el.msg) return;
    if (force || nearBottom()) {
      el.msg.scrollTop = el.msg.scrollHeight;
    }
  }

  function updateScrollDown() {
    if (el.scrollDown) el.scrollDown.classList.toggle("show", !nearBottom());
  }

  // Fire-and-forget kill of a server-side pi subprocess by chat key. Used by
  // the cleanup paths (deleting a session / removing a workspace) that have
  // already dropped the local thread and only want the process gone.
  function killChatKey(key) {
    if (!key) return;
    fetch(window.apiUrl("/chat/kill"), {
      method: "POST",
      headers: { ...window.authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ sessionId: key }),
    }).catch(() => { /* server unreachable — nothing more we can do */ });
  }

  // Kill the CURRENT thread's pi subprocess (if any) so a fresh one can be
  // spawned with no memory of earlier chats. Best-effort: the server drops the
  // session map entry, so the next /chat/start (or prompt) spawns a fresh `pi`.
  // Callers that need ordering — e.g. re-pre-spawning after a config change —
  // await it before issuing the new /chat/start.
  async function killCurrentChatSession() {
    const t = curThread();
    const sid = t?.key;
    if (!sid) return;
    t.key = null;
    syncCurThread();
    try {
      await fetch(window.apiUrl("/chat/kill"), {
        method: "POST",
        headers: { ...window.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid }),
      });
    } catch { /* server unreachable — fine */ }
  }

  function newSession() {
    if (CH.chatBusy) return;
    // Start a brand-new conversation for the workspace: wipe the free thread
    // (and any resumed session target) and re-arm a fresh pi session.
    clearSnapshot();
    void resetChat();
    setHint(`model ${CH.chatModel || ""}`.trim(), "");
    el.input?.focus();
  }

  function openCurrentSessionTimeline() {
    // While a session transcript is on screen, its timeline button opens that
    // session; otherwise fall back to the workspace's main agent.
    if (CH.openSid) { openSession(CH.openSid); return; }
    const arr = CH.workspace ? wsSessions(CH.workspace) : CH.sessions;
    const orch = arr.find((s) => (s.agent_name || "").toLowerCase() === "orchestrator") || arr[0];
    if (orch) openSession(orch.session_id);
  }

  // Read an NDJSON stream from POST /chat into the active `live` message. Shared
  // by sendPrompt (a fresh turn) and sendWhileBusy's race path (the agent settled
  // between the click and the request landing, so pi treated it as a new prompt).
  async function consumeChatStream(res, t) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === "done") {
          if (t.live?.m) t.live.m.streaming = false;
          if (ev.sessionId) t.key = ev.sessionId;
          if (ev.error) {
            const tgt = t.live?.m;
            if (tgt) tgt.errorNote = ev.error === "process closed"
              ? "pi session ended unexpectedly (process closed)"
              : ev.error;
          }
          if (ev.aborted) {
            // The user stopped the agent: mark any queued steer/follow-up as
            // cancelled (clear_queue dropped them) and stamp the live message.
            for (const q of t.live?.queue || []) addCancelledNote(q.node, q.msg);
            if (t.live) addStoppedNote(t.live.body, t.live.m);
            else addStoppedNote(null, t.history[t.history.length - 1]);
          }
          syncCurThread();
        } else {
          handleChatEvent(ev, t);
        }
      }
    }
  }

  // Finalize a chat turn on a thread: clear its busy flag, stop the live
  // stream, persist and re-render the visible thread with full markdown.
  // Guarded by `gen` so a newer turn (e.g. a steer that raced the agent
  // settling and became a fresh prompt) can supersede an older turn's finalize
  // without clobbering its live state. Background threads just update their
  // model — the canvas only re-renders for the visible one.
  function finalizeChatTurn(t, gen) {
    if (!t || gen !== t.gen) return;
    t.busy = false;
    if (t.liveRun) { CH.liveAdopting.delete(t.liveRun); t.liveRun = null; }
    t.suppressed = false;
    t.live = null;
    t.dialogs.clear();
    t.pendingCustom = null;
    t.history = t.history.map((m) => ({ ...m, streaming: false }));
    if (t !== curThread()) { syncCurThread(); return; }
    syncCurThread();
    persistConversation();
    setHint("reply complete", "");
    setComposerEnabled(true);
    updateHeader();
    renderChat();
    el.input?.focus();
    renderChatFooter();
  }

  // Queue a message to the CURRENT thread's pi session when it is already
  // streaming. With the Steer toggle on, the message is delivered mid-run
  // (after the current tool turn); off, it waits until the agent settles. The
  // in-flight stream keeps pushing events to the same live message, so we only
  // append the user bubble and record it in t.live.queue — the assistant
  // response arrives on a later run_start.
  async function sendWhileBusy(text) {
    const t = curThread();
    if (!t) return;
    // Pi accepts a queued steer/follow-up on its running subprocess; an external
    // harness is a one-shot CLI with no mid-run channel, so a second message has
    // to wait for the child to finish instead of being silently dropped.
    if (!isPiHarness()) {
      setHint(`${harnessLabel()} runs one prompt at a time — wait for this turn to finish`, "busy");
      return;
    }
    const model = CH.chatModel || defaultChatModel();
    const streamingBehavior = CH.steer ? "steer" : "followUp";
    const attPaths = pendingAttachmentPaths();
    const prompt = withAttachmentBlock(text, attPaths);
    const userMsg = { role: "user", text, attachments: attPaths.slice(), ts: Date.now() };
    t.history.push(userMsg);
    // Same bound as a fresh turn so a long steer-heavy conversation can't grow
    // without limit in RAM.
    if (t.history.length > CHAT_HISTORY_MAX) {
      t.history.splice(0, t.history.length - CHAT_HISTORY_MAX);
    }
    syncCurThread();
    el.input.value = "";
    closeSlash();
    clearAttachments();
    autoGrow(el.input);
    try {
      const res = await fetch(window.apiUrl("/chat"), {
        method: "POST",
        headers: { ...window.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ cwd: CH.workspace, model, harness: currentHarness(), thinkingLevel: CH.thinkingLevel || "", mode: CH.acpMode || "", prompt, sessionId: t.key || (t.kind === "session" ? t.sid : "") || "", sessionFile: t.resumeFile || "", streamingBehavior }),
      });
      const ct = res.headers.get("content-type") || "";
      if (res.ok && ct.includes("ndjson")) {
        // Race: the agent settled while the request was in flight, so pi treated
        // this as a fresh prompt — render the new turn and consume the stream.
        const gen = ++t.gen;
        t.busy = true;
        t.suppressed = false;
        const aiMsg = { role: "assistant", text: "", thinking: "", tools: [], usage: null, model, harness: currentHarness(), ts: Date.now(), streaming: true };
        t.history.push(aiMsg);
        syncCurThread();
        el.msg.innerHTML = t.history.slice(0, -1).map((m, i) => renderChatMsg(m, i)).join("") +
          renderChatMsgLivePlaceholder(aiMsg);
        S.hydrateMediaTables(el.msg);
        t.live = {
          body: el.msg.querySelector(".chat-msg.chat-ai-live .chat-msg-body"),
          m: aiMsg,
          isFirst: true,
          queue: [],
          after: null,
        };
        setHint(isPiHarness() ? "pi is thinking…" : `${harnessLabel()} is working…`, "busy");
        updateHeader();
        scrollToBottom(true);
        await consumeChatStream(res, t);
        finalizeChatTurn(t, gen);
      } else {
        // Queued steer/follow-up. Append the user bubble and record it in
        // t.live.queue so the in-flight stream places the response after it.
        let node = null;
        if (el.msg) {
          const wrap = document.createElement("div");
          wrap.innerHTML = renderChatMsg(userMsg, t.history.length - 1);
          node = wrap.firstElementChild;
          if (node) el.msg.appendChild(node);
          scrollToBottom(true);
        }
        if (!res.ok) {
          let detail = "";
          try { detail = (await res.json())?.error || ""; } catch { /* non-JSON body */ }
          if (t.live) streamError(t.live.body, t.live.m, `queued message failed: HTTP ${res.status}${detail ? ": " + detail : ""}`);
          setHint("could not queue that message", "err");
        } else {
          if (t.live && node) t.live.queue.push({ msg: userMsg, node });
          setHint(
            CH.steer
              ? "steering pi — it will pivot after this tool turn"
              : "queued — pi will continue once this turn settles",
            "busy"
          );
        }
      }
    } catch (err) {
      if (t.live) streamError(t.live.body, t.live.m, (err && err.message) || String(err));
    }
    el.input?.focus();
  }

  async function sendPrompt() {
    const text = el.input.value.trim();
    // Enter while dictating stops the recording and inserts the transcript
    // instead of sending a half-spoken message. Checked before the empty-value
    // guard so Enter always ends an in-progress recording.
    if (CH.listening) { void finishListening(); return; }
    if (attachmentsUploading()) { setHint("finishing attachment upload…", "busy"); return; }
    // Attachments alone (no text) are a valid message: the paths ARE the ask.
    const attPaths = pendingAttachmentPaths();
    if (!text && !attPaths.length) return;
    if (!CH.workspace) { el.input.focus(); return; }
    let t = curThread();
    if (!t) {
      t = freeThread(CH.workspace);
      bindThread(t);
    }
    // A turn is already streaming on THIS thread: send as a steer/follow-up
    // instead of a fresh prompt, and let the in-flight stream carry the
    // response (queued within this session only).
    if (t.busy) {
      await sendWhileBusy(text);
      return;
    }

    // Sending turns the canvas into a live conversation (not a session replay).
    t.openSid = null;

    const model = CH.chatModel || (isPiHarness() ? defaultChatModel() : "");
    const prompt = withAttachmentBlock(text, attPaths);
    const gen = ++t.gen;
    const beforeIdx = t.history.length; // rollback point if the server refuses
    t.busy = true;
    t.suppressed = false;
    t.liveRun = null; // this turn is OURS (no longer an adopted run)
    setComposerEnabled(true);
    setHint(isPiHarness() ? "pi is thinking…" : `${harnessLabel()} is working…`, "busy");

    const userMsg = { role: "user", text, attachments: attPaths.slice(), ts: Date.now() };
    const aiMsg = { role: "assistant", text: "", thinking: "", tools: [], usage: null, model, harness: currentHarness(), ts: Date.now(), streaming: true };
    t.history.push(userMsg);
    t.history.push(aiMsg);
    if (t.kind === "free" && !t.firstPrompt) t.firstPrompt = text;
    // Bound the in-memory thread: drop the oldest messages from a very long
    // conversation while keeping the newest (including the one streaming).
    if (t.history.length > CHAT_HISTORY_MAX) {
      t.history.splice(0, t.history.length - CHAT_HISTORY_MAX);
    }
    syncCurThread();

    el.msg.innerHTML = t.history.slice(0, -1).map((m, i) => renderChatMsg(m, i)).join("") +
      renderChatMsgLivePlaceholder(aiMsg);
    S.hydrateMediaTables(el.msg);
    t.live = {
      body: el.msg.querySelector(".chat-msg.chat-ai-live .chat-msg-body"),
      m: aiMsg,
      isFirst: true, // the placeholder already stands in for the first assistant message
      queue: [], // queued steer/follow-up user bubbles awaiting their run
      after: null, // the user bubble the current assistant run's messages follow
    };
    updateHeader();
    scrollToBottom(true);

    el.input.value = "";
    closeSlash();
    clearAttachments();
    autoGrow(el.input);

    try {
      const res = await fetch(window.apiUrl("/chat"), {
        method: "POST",
        headers: { ...window.authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({
          cwd: CH.workspace,
          model,
          // Which coding agent answers this turn. `pi` is the app's own runner;
          // anything else is a one-shot CLI the server launches per prompt.
          harness: currentHarness(),
          // Thinking levels are resolved by pi's RPC; an external CLI has no
          // equivalent here, so it is only sent on the Pi path.
          thinkingLevel: isPiHarness() ? (CH.thinkingLevel || "") : "",
          mode: isPiHarness() ? "" : (CH.acpMode || ""),
          prompt,
          // A recorded-session thread resumes its own pi session file: the
          // server keys a subprocess per session id and switch_session onto the
          // file. A free thread uses its pre-spawn key (or lets the server
          // allocate one on first prompt). An external harness has no pi
          // session file to switch onto, so it is never sent there.
          sessionId: t.key || (t.kind === "session" ? t.sid : "") || "",
          sessionFile: isPiHarness() ? (t.resumeFile || "") : "",
        }),
      });
      if (res.status === 409) {
        // The server is still working this session — this page did not know it
        // (it was reloaded mid-turn, and the live run outlived its stream). Roll
        // the optimistic turn back, put the typed message back in the composer
        // and re-attach: sending again then queues it (steer / follow-up)
        // instead of colliding with the running turn.
        t.history.length = beforeIdx;
        t.busy = false;
        t.suppressed = false;
        t.live = null;
        t.gen++; // supersede this turn so the finalize below is a no-op
        syncCurThread();
        renderChat();
        updateHeader();
        setComposerEnabled(true);
        if (el.input && !el.input.value) { el.input.value = text; autoGrow(el.input); }
        setHint("pi is still working this session — reconnecting; send again to queue your message", "busy");
        void syncLiveRuns();
      } else if (!res.ok || !res.body) {
        let detail = "";
        try { detail = (await res.json())?.error || ""; } catch { /* non-JSON body */ }
        streamError(t.live.body, aiMsg, `HTTP ${res.status}${detail ? ": " + detail : ""}`);
      } else {
        await consumeChatStream(res, t);
      }
    } catch (err) {
      streamError(t.live.body, aiMsg, (err && err.message) || String(err));
    }

    finalizeChatTurn(t, gen);
  }

  // Start a conversation from a hero suggestion chip.
  function promptFromChip(text) {
    if (!CH.workspace) return;
    if (el.input) { el.input.value = text; autoGrow(el.input); }
    sendPrompt();
  }

  function addWorkspaceRow() {
    CH.adding = true;
    renderWorkspaces();
    const input = document.getElementById("chat-ws-add-input");
    if (input) input.focus();
  }

  // Open the "add workspace" flow. When the native directory picker is
  // available (Electron) open the file manager directly and submit the chosen
  // path; otherwise fall back to the inline manual-entry row in the sidebar.
  async function openAddWorkspace() {
    if (typeof window.scopeNative?.pickDirectory === "function") {
      try {
        const dir = await window.scopeNative.pickDirectory();
        if (dir) await submitAddWorkspace(dir);
        return; // picked or cancelled — either way no path to type
      } catch { /* dialog failed — fall back to manual entry */ }
    }
    addWorkspaceRow();
  }

  // ─── Loading a session transcript into the chat window ───────────────────
  // Clicking a session row (under a workspace, or in the fallback agent list)
  // shows that session's conversation here with the composer enabled. Sessions
  // are INDEPENDENT: a running session you open keeps streaming live; other
  // running sessions keep working in the background while you view this one.
  async function loadSessionChat(sid, silent) {
    if (!sid) return;
    const row = CH.sessions.find((x) => x.session_id === sid) || null;
    // Chatting in a session means resuming pi's own session file in THAT
    // project — follow the session's workspace, with the same side effects as a
    // workspace click (shared cwd for Files/Git/Terminal, per-project team
    // config, footer). Without these, opening a session from another workspace
    // left the rails on the old project and the footer showing the old branch.
    if (row && row.cwd && row.cwd !== CH.workspace) {
      CH.workspace = row.cwd;
      CH.team = null;
      persistWorkspace();
      if (typeof window.__setCwd === "function") window.__setCwd(row.cwd);
      teamFetchedAt = 0;
      void loadAgentTeam();
      CH.footer = null;
      CH.footerFetchedAt = 0;
      CH.footerGoRetry = false;
      fetchChatFooter(true);
      renderWorkspaces();
    }
    let t = threadForSid(sid);
    if (!t) {
      t = sessionThread(sid, row?.session_file || null, row?.cwd || CH.workspace);
      t.workspace = row?.cwd || CH.workspace;
    }
    // Browsing away from a busy thread freezes its preview but its run keeps
    // going in the background (model updates only).
    const prev = curThread();
    if (prev && prev !== t) detachThread(prev);
    bindThread(t);
    renderAgents(); // highlight the subagent role that owns the open session
    // A run for THIS session may still be in flight on the server (the page was
    // reloaded mid-turn, or another tab started it). Attach to it rather than
    // fetching the transcript: during a run the recording is partial, and the
    // replayed stream would then show that part twice.
    await ensureLiveRuns();
    const liveRun = CH.liveRuns.get(sid);
    if (liveRun?.active && !t.busy) {
      await adoptLiveRun(t, liveRun);
      return;
    }
    if (t.loadingSid === sid) {
      // A transcript fetch for this thread is already in flight — bind to it
      // and show the current state; the in-flight fetch renders when done.
      if (t.busy && t.live) {
        t.suppressed = false;
        renderChat();
        attachLiveDom(t);
        return;
      }
      if (!silent && el.hint) setHint("loading session…", "busy");
      renderChat();
      return;
    }
    // A running session: show its current state and resume live streaming.
    if (t.busy && t.live) {
      t.suppressed = false;
      t.loadingSid = null;
      renderChat(); // renders history + the live placeholder tail
      attachLiveDom(t);
      updateHeader();
      if (!silent && el.hint) setHint("session is still working — streaming live", "busy");
      if (el.input && !silent) el.input.focus();
      return;
    }
    // Idle: (re)load the recorded transcript into the thread. Re-clicking a
    // session already on screen re-fetches so messages recorded since the last
    // load are picked up.
    t.openSid = sid;
    t.loadingSid = sid;
    t.lastOpenCount = null;
    // Generation token for THIS thread's transcript loads. A newer load (or a
    // re-click that supersedes it) owns the thread's state; a late response
    // therefore can neither apply stale content nor — as it used to — leave the
    // thread permanently "loading" after the user browsed away mid-fetch.
    const loadGen = ++t.loadGen;
    renderAgents();
    if (!silent) renderChat(); // show the loading hero on first open only
    try {
      const { res, data } = await window.SCOPE.api(`/sessions/${encodeURIComponent(sid)}/events`, { limit: 1000 });
      if (t.loadGen !== loadGen) return; // a newer load on this thread superseded us
      // This response is still the latest for the thread, so the thread is no
      // longer "loading" — clear the flag BEFORE the visibility check. Doing it
      // after (and only when the thread is on screen) is what stranded a
      // session: browsing away mid-fetch left loadingSid set forever, so
      // reopening it showed "Loading…" and never fetched its own events.
      t.loadingSid = null;
      // A free thread's history IS the workspace's own live conversation, and
      // the rail aliases a recorded session onto that same thread (pi records a
      // free conversation under a session id). Replacing its history with the
      // fetched transcript would leave session content sitting in the
      // workspace's thread — so a later workspace click would show a transcript
      // even though no session row was clicked. Adopt the resume target and
      // keep the conversation the thread already owns.
      if (t.kind !== "free") {
        t.history = (res.ok && Array.isArray(data?.events) ? buildSessionMsgs(data.events, row, sid) : [])
          .slice(-CHAT_HISTORY_MAX);
      }
      // Continuing in this session means resuming pi's own session file, so the
      // agent picks up the full conversation context on the next prompt.
      t.resumeFile = row?.session_file || t.resumeFile;
      t.lastOpenCount = row?.event_count ?? t.history.length;
      syncCurThread();
      if (curThread() !== t) return; // applied to the model, not the visible thread
      persistConversation();
      renderChat();
      renderChatFooter();
      if (el.hint) {
        const n = t.history.length;
        setHint(
          n
            ? `${n} message${n === 1 ? "" : "s"}${t.kind === "free" ? " in this conversation" : " from session"} — type to continue`
            : "no readable conversation in this session — type to start fresh",
          ""
        );
      }
      if (el.input && !silent) el.input.focus();
    } catch (e) {
      if (t.loadGen !== loadGen) return; // a newer load owns the state now
      t.loadingSid = null;
      if (curThread() !== t) return; // user moved on — nothing to show here
      if (!silent) {
        t.openSid = null;
        syncCurThread();
        renderChat();
        if (el.hint) setHint(`⚠ failed to load session: ${e?.message || e}`, "err");
      }
    }
  }

  // Fold a session's raw events into chat bubbles: user messages, assistant
  // replies (with markdown text, thinking and usage), and tool calls rendered
  // as chips attached to the reply they belong to.
  //
  // `sid` is the session whose transcript is being built. Only events that
  // carry that session id are folded in — each session's window shows its own
  // messages and nothing else. The server already filters by session_id; this
  // is the client-side guarantee against a mis-keyed row or a resumed
  // subprocess whose events were attributed to another session. Events with no
  // session id (older recordings, fixtures) pass through unchanged.
  function buildSessionMsgs(events, s, sid) {
    const msgs = [];
    let pendingTools = [];
    let pendingThinking = "";
    const model = s?.model || "";
    // The recorded event stores the bare model id and its provider separately.
    // Qualify it (see qualifiedModel) so a per-message model is provider-scoped:
    // an unqualified value made the footer's context-window lookup miss (it
    // keys on the qualified id) and show "ctx <tokens> tk" instead of the
    // window percentage, and disagreed with the composer/header model.
    const evModel = (ev) =>
      qualifiedModel({ provider: ev.provider || s?.provider || "", model: ev.payload?.model || ev.model || model });
    for (const ev of events) {
      if (sid && ev.session_id && ev.session_id !== sid) continue;
      const p = ev.payload || {};
      const evSid = sid || ev.session_id || null;
      if (ev.type === "user_message") {
        // A continued session's first prompt carries the seeded transcript the
        // server prepended (its own pi session file was gone): context for the
        // agent, not something the user typed.
        const raw = p.text || "";
        const text = (typeof S.stripSessionSeed === "function" ? S.stripSessionSeed(raw) : raw);
        if (text) msgs.push({ role: "user", text, ts: ev.ts, recorded: true, sid: evSid });
      } else if (ev.type === "assistant_message") {
        const thinking = p.thinking || pendingThinking || "";
        pendingThinking = "";
        const tools = pendingTools;
        pendingTools = [];
        const text = p.text || p.content || "";
        msgs.push({ role: "assistant", text, thinking, tools, usage: p.usage, model: evModel(ev), harness: String(p.harness || "pi"), ts: ev.ts, recorded: true, sid: evSid });
        // A provider failure is recorded ON the message it killed (e.g. "Error:
        // model overloaded"). The terminal shows it; the transcript used to drop
        // it, so a failed run looked like a silent no-op here.
        if (p.error_message) msgs[msgs.length - 1].errorNote = String(p.error_message);
      } else if (ev.type === "error") {
        // Server/extension-side error events (e.g. the extension's event queue
        // overflowed) — a note of their own, or attached to the reply they cut
        // off.
        const note = String(p.message || p.detail || "error");
        const last = msgs[msgs.length - 1];
        if (last && last.role === "assistant" && !last.errorNote) last.errorNote = note;
        else msgs.push({ role: "assistant", text: "", thinking: "", tools: [], harness: String(p.harness || "pi"), ts: ev.ts, errorNote: note, recorded: true, sid: evSid });
      } else if (ev.type === "thinking") {
        // Thinking arrives as a series of events. Some producers send chunked
        // deltas, others send a growing snapshot of the full thought — so
        // accumulate rather than keeping only the first chunk, and dedupe the
        // two shapes so nothing is duplicated or truncated.
        const t = p.text || "";
        if (t) {
          if (pendingThinking.includes(t) || pendingThinking.endsWith(t)) {
            // exact duplicate chunk or already-contained snapshot
          } else if (t.startsWith(pendingThinking)) {
            pendingThinking = t; // growing snapshot → take the newest full text
          } else {
            const sep = pendingThinking && !/\s$/.test(pendingThinking) && !/^[\s.,;:!?)]/.test(t) ? " " : "";
            pendingThinking += sep + t;
          }
        }
      } else if (ev.type === "tool_call") {
        pendingTools.push({
          name: p.tool_name || "tool",
          state: "ok",
          args: p.args,
          callId: p.tool_call_id,
          result: undefined,
          isError: false,
        });
      } else if (ev.type === "tool_result") {
        const isErr = S.isToolResultError(p);
        const byCall = pendingTools.find((t) => t.callId && t.callId === p.tool_call_id);
        const target = byCall || pendingTools[pendingTools.length - 1];
        if (target && (target.name === (p.tool_name || target.name))) {
          if (isErr) target.state = "err";
          target.isError = isErr;
          target.result = p.content_text || "";
        }
      }
    }
    // Flush anything still pending at the end of the event list.
    if (pendingTools.length || pendingThinking) {
      const last = msgs[msgs.length - 1];
      if (last && last.role === "assistant") {
        if (pendingTools.length) last.tools = (last.tools || []).concat(pendingTools);
        if (pendingThinking && !last.thinking) last.thinking = pendingThinking;
      } else if (pendingThinking || pendingTools.length) {
        msgs.push({ role: "assistant", text: "", thinking: pendingThinking || "", tools: pendingTools, model, harness: "pi", ts: null, recorded: true, sid: sid || null });
      }
    }
    return msgs;
  }

  function railEls(side) {
    const left = side !== "right";
    return {
      rail: document.getElementById(left ? "chat-workspace-rail" : "chat-agent-rail"),
      resizer: document.getElementById(left ? "chat-resizer-l" : "chat-resizer-r"),
      // The workspace rail has no collapse button of its own: the app header's
      // sidebar toggle ("Collapse sidebar (more room for the main view)") is the
      // one control that folds it — see syncHeaderSidebarToggle.
      btn: left ? null : document.getElementById("chat-toggle-right"),
    };
  }

  // Mirror the left rail's folded state onto the header's sidebar button, which
  // is the chat view's only collapse control (the rail head used to repeat it).
  function syncHeaderSidebarToggle(open) {
    const btn = document.getElementById("sidebar-toggle");
    if (!btn) return;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.setAttribute("aria-label", open ? "Collapse sidebar" : "Expand sidebar");
    btn.title = open
      ? "Collapse sidebar (more room for the main view)"
      : "Expand sidebar";
  }

  function setRailVisible(side, open) {
    const { rail, resizer, btn } = railEls(side);
    if (!rail) return;
    rail.classList.toggle("folded", !open);
    if (resizer) resizer.style.display = open ? "" : "none";
    if (btn) {
      btn.classList.toggle("on", open);
      btn.setAttribute("aria-pressed", open ? "true" : "false");
      btn.title = open
        ? (side === "left" ? "Collapse the workspaces sidebar" : "Collapse the agent team sidebar")
        : (side === "left" ? "Show the workspaces sidebar" : "Show the agent team sidebar");
    }
    if (side === "left") syncHeaderSidebarToggle(open);
    rail.title = open ? "" : (side === "left" ? "Show the workspaces sidebar" : "Show the agent team sidebar");
    try { localStorage.setItem("scope-chat-rail-" + side, open ? "open" : "folded"); } catch {}
  }

  // Hooks the app shell calls: the header's sidebar toggle folds the Chat view's
  // workspace rail (the global aside is hidden here), and the shell asks chat.js
  // to label that button whenever the view is shown.
  window.__chatToggleSidebar = function () { toggleRail("left"); };
  window.__chatSyncSidebarToggle = function () {
    const rail = document.getElementById("chat-workspace-rail");
    if (rail) syncHeaderSidebarToggle(!rail.classList.contains("folded"));
  };

  function toggleRail(side) {
    const { rail } = railEls(side);
    if (rail) setRailVisible(side, rail.classList.contains("folded"));
  }

  // ─── Rail resizers ────────────────────────────────────────────────────────
  function makeRailResizer(resizerEl, railEl, dir, min, max, key) {
    if (!resizerEl || !railEl) return;
    resizerEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = railEl.getBoundingClientRect().width;
      resizerEl.classList.add("dragging");
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      const onMove = (ev) => {
        const delta = ev.clientX - startX;
        const w = dir === "left" ? startW + delta : startW - delta;
        railEl.style.width = Math.round(Math.min(max, Math.max(min, w))) + "px";
      };
      const onUp = () => {
        resizerEl.classList.remove("dragging");
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        try { localStorage.setItem(key, Math.round(railEl.getBoundingClientRect().width)); } catch {}
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  // ─── Init ─────────────────────────────────────────────────────────────────
  function init() {
    cache();
    // The harness list decides the composer's first pill and its model options;
    // fetching it at boot means selecting a workspace never waits on it.
    renderComposerHarness();
    void fetchHarnesses(true);

    const lw = parseInt(localStorage.getItem("scope-chat-ws-width") || "250", 10);
    const rw = parseInt(localStorage.getItem("scope-chat-agent-width") || "290", 10);
    const wsRail = document.getElementById("chat-workspace-rail");
    const agentRail = document.getElementById("chat-agent-rail");
    if (wsRail) wsRail.style.width = Math.min(420, Math.max(190, lw)) + "px";
    if (agentRail) agentRail.style.width = Math.min(440, Math.max(190, rw)) + "px";
    makeRailResizer(document.getElementById("chat-resizer-l"), wsRail, "left", 190, 420, "scope-chat-ws-width");
    makeRailResizer(document.getElementById("chat-resizer-r"), agentRail, "right", 190, 440, "scope-chat-agent-width");

    // Sidebars are folded (hidden) by default; restore the user's last choice
    // when they previously opened one.
    const storedRail = (k) => { try { return localStorage.getItem(k) === "open"; } catch { return false; } };
    setRailVisible("left", storedRail("scope-chat-rail-left"));
    setRailVisible("right", storedRail("scope-chat-rail-right"));
    if (el.toggleRight) el.toggleRight.addEventListener("click", () => toggleRail("right"));
    // The folded strip keeps a "show" button at its top — clicking it re-opens
    // the sidebar (the strip itself also re-opens on click as a fallback).
    const showL = document.getElementById("chat-show-left");
    const showR = document.getElementById("chat-show-right");
    if (showL) showL.addEventListener("click", () => setRailVisible("left", true));
    if (showR) showR.addEventListener("click", () => setRailVisible("right", true));
    // Clicking a folded strip re-opens that sidebar. Ignore clicks that came
    // from the rail-head toggle button — its own listener already collapsed the
    // rail, and the bubbled click would otherwise immediately re-open it.
    [wsRail, agentRail].forEach((rail, i) => {
      if (!rail) return;
      const side = i === 0 ? "left" : "right";
      rail.addEventListener("click", (e) => {
        if (e.target.closest?.(".rail-toggle")) return;
        if (rail.classList.contains("folded")) setRailVisible(side, true);
      });
    });
    // Row/chip interactions for both rails — attached once, survives renders.
    wireRailDelegation();

    // Delegated clicks: copy buttons (message + code), hero suggestion chips,
    // hero add-workspace CTA.
    document.addEventListener("click", (e) => {
      // The Thought block's auto-scroll toggle sits inside its <summary>, so the
      // click must not also fold/unfold the block.
      const thScroll = e.target.closest?.("[data-th-autoscroll]");
      if (thScroll) {
        e.preventDefault();
        e.stopPropagation();
        toggleThoughtAutoScroll();
        return;
      }
      const copyBtn = e.target.closest("[data-copy]");
      if (copyBtn) {
        e.preventDefault();
        copyText(copyBtn.dataset.copy);
        return;
      }
      const chip = e.target.closest(".chat-chip[data-prompt]");
      if (chip) {
        promptFromChip(chip.dataset.prompt);
        return;
      }
      if (e.target.closest("#chat-hero-add")) {
        openAddWorkspace();
        return;
      }
    });

    if (el.msg) {
      el.msg.addEventListener("scroll", updateScrollDown);
      // `<details>` fires `toggle` at the element (it does not bubble), so this
      // delegates in the CAPTURE phase. Tool rows start folded; remembering an
      // opened row on its message keeps it open across the turn-end / view-switch
      // re-render instead of snapping shut under the user.
      el.msg.addEventListener("toggle", (e) => {
        const det = e.target;
        // Opening a Thought block reveals it at its newest line (when auto-scroll
        // is on) instead of the very beginning of a long stream of reasoning.
        if (det?.classList?.contains("chat-thinking")) {
          if (det.open) scrollThoughtToBottom(det);
          return;
        }
        if (!det?.classList?.contains("chat-tool-call")) return;
        const m = CH.chatHistory[Number(det.closest(".chat-msg")?.dataset.i)];
        const ti = Number(det.dataset.ti);
        if (!m || !Number.isInteger(ti)) return;
        (m.openTools || (m.openTools = {}))[ti] = det.open;
      }, true);
    }
    if (el.scrollDown) {
      el.scrollDown.addEventListener("click", () => scrollToBottom(true));
    }
    if (el.btnNew) el.btnNew.addEventListener("click", newSession);
    // The rail repeats the same primary action so the Chat view keeps the
    // shell's "one yellow action" in the same place on every screen.
    document.getElementById("chat-new-rail")?.addEventListener("click", newSession);
    if (el.btnOpen) el.btnOpen.addEventListener("click", openCurrentSessionTimeline);

    const viewTog = document.getElementById("chat-view-toggle");
    if (viewTog) viewTog.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-view]");
      if (btn) setChatView(btn.dataset.view);
    });

    const tThink = document.getElementById("chat-toggle-thinking");
    if (tThink) tThink.addEventListener("click", toggleThinking);
    const tTools = document.getElementById("chat-toggle-tools");
    if (tTools) tTools.addEventListener("click", toggleTools);

    if (el.wsAdd) {
      el.wsAdd.addEventListener("click", openAddWorkspace);
    }
    if (el.harness) {
      // Which agent answers from here on. Persisted per browser; the model pill
      // is reset to that harness's own default because a model id carries a
      // different meaning to each CLI. A Pi pre-spawn armed for the previous
      // choice is dropped so the next Pi prompt starts a clean session.
      el.harness.addEventListener("change", () => {
        CH.harness = el.harness.value || "pi";
        try { localStorage.setItem(CHAT_HARNESS_KEY, CH.harness); } catch { /* private mode */ }
        resetModelForHarness();
        // The open menu belonged to the previous CLI's commands.
        closeSlash();
        syncHarnessChrome();
        void loadHarnessModels(CH.harness);
        if (CH.workspace && !CH.chatHistory.length) {
          const ft = freeThread(CH.workspace);
          ft.key = null;
          if (ft === curThread()) syncCurThread();
        }
        renderComposerModel();
        renderComposerThinking();
        updateHeader();
        renderChatFooter();
        fitComposerSelects();
        if (isPiHarness()) ensureChatSession();
        const h = harnessInfo(currentHarness());
        if (h && h.available === false) {
          const env = `SCOPE_HARNESS_BIN_${String(h.id).toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
          setHint(`${h.label} was not found on PATH — install it, or set ${env} to its path`, "err");
        } else {
          setHint(`harness: ${harnessLabel()} — next message uses ${CH.chatModel || "default"}`, "");
        }
      });
    }
    if (el.model) {
      el.model.addEventListener("change", () => {
        CH.chatModel = el.model.value;
        CH.modelHarness = currentHarness();
        updateHeader();
        renderChatFooter();
        renderComposerThinking();
        fitComposerSelects(); // re-hug the pill to the newly selected label
        // The server respawns the idle pi subprocess when the requested model
        // differs, and pi honors --model when switch_session resumes a recorded
        // file — so the new model applies to this conversation from the next
        // message on, whether or not a session is open.
        if (!CH.chatHistory.length && CH.workspace && isPiHarness()) {
          const ft = freeThread(CH.workspace);
          ft.key = null;
          if (ft === curThread()) syncCurThread();
          ensureChatSession();
        }
        setHint(`next message uses ${CH.chatModel || "default"}${isPiHarness() ? "" : ` · ${harnessLabel()}`}`, "");
      });
    }
    if (el.thinking) {
      // The level is persisted (settings.json defaultThinkingLevel) for future
      // sessions and sent with every prompt (server pushes it to the running pi
      // subprocess via RPC set_thinking_level), so it applies from the next
      // message without respawning.
      if (el.mode) el.mode.addEventListener("change", () => { CH.acpMode = el.mode.value; });
      el.thinking.addEventListener("change", () => {
        const level = el.thinking.value;
        CH.thinkingLevel = level;
        if (CH.footer) CH.footer.thinking = level;
        renderChatFooter();
        postTeam({ action: "setThinkingLevel", level });
        fitComposerSelects();
      });
    }
    // Keep the model pill hugging its text when the window resizes.
    window.addEventListener("resize", () => fitComposerSelects());
    if (el.send) {
      el.send.addEventListener("click", sendPrompt);
    }
    if (el.listen) {
      el.listen.addEventListener("click", () => (CH.listening ? void finishListening() : void startListening()));
      renderSttButton();
    }
    if (el.slash) {
      // mousedown (not click) keeps the composer focused: the textarea never
      // blurs, so the menu is still on screen when the command is inserted.
      el.slash.addEventListener("mousedown", (e) => {
        if (e.target.closest?.("[data-slash-refresh]")) {
          e.preventDefault();
          ensureSlashCommands(true);
          return;
        }
        const item = e.target.closest?.(".chat-slash-item");
        if (!item) return;
        e.preventDefault();
        insertSlash(slash.items.find((c) => c.command === item.dataset.slash));
      });
    }
    if (el.attach) el.attach.addEventListener("click", () => void pickAttachments());
    if (el.attachInput) el.attachInput.addEventListener("change", () => {
      // Snapshot the FileList BEFORE clearing the input value: `files` is live,
      // so resetting value would empty it out from under us.
      const files = [...(el.attachInput.files || [])];
      el.attachInput.value = ""; // let the same file be picked again
      void addAttachmentFiles(files);
    });
    if (el.attachments) el.attachments.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-att-remove]");
      if (btn) { e.preventDefault(); removeAttachment(btn.dataset.attRemove); }
    });
    if (el.steer) {
      el.steer.addEventListener("click", () => {
        CH.steer = !CH.steer;
        try { localStorage.setItem("scope-chat-steer", CH.steer ? "1" : "0"); } catch {}
        updateSteerToggle();
        setHint(CH.steer ? "Steer on — next message reaches pi mid-run" : "Steer off — next message queues until pi finishes", "");
      });
    }
    if (el.stop) {
      el.stop.addEventListener("click", () => {
        // The visible thread's subprocess, or a pi running in the user's terminal
        // (the server maps its pid, see externalStopSid).
        const externalSid = externalStopSid();
        const target = CH.chatBusy ? CH.chatSessionId : externalSid;
        if (!target) return;
        setHint(externalSid ? "stopping the agent running in your terminal…" : "stopping pi…", "busy");
        window.SCOPE.api("/chat/stop", {}, { sessionId: target }).then(({ res, data }) => {
          if (!externalSid) return; // an in-app stop settles through its own stream
          // The process is gone either way: clear the row's pid so Stop stops
          // being offered, and settle the header/rail without waiting for a poll.
          patchStoppedExternalRow(externalSid);
          if (res.ok && data && data.ok) setHint("stopped the agent running in your terminal", "");
          else setHint((data && (data.reason || data.error)) || "could not stop the terminal agent", "err");
        }).catch(() => { /* server unreachable — the next poll still settles it */ });
      });
    }
    if (el.input) {
      el.input.addEventListener("keydown", (e) => {
        // The slash menu owns its navigation keys while it is open.
        if (slash.open) {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            moveSlash(e.key === "ArrowDown" ? 1 : -1);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            closeSlash();
            return;
          }
          if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            // While the list is still loading there is nothing to insert: keep
            // the draft intact instead of sending "/" to the agent.
            if (slash.items.length) insertSlash(slash.items[slash.active]);
            return;
          }
        }
        // Enter has two jobs: confirming an IME candidate mid-composition, and
        // sending. Without the isComposing guard the confirmation keystroke
        // sends a half-finished word — very visible on Android, where Enter
        // accepts the Gboard suggestion. keyCode 229 is the legacy signal some
        // IMEs still send instead of a composing keydown.
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          sendPrompt();
        }
      });
      el.input.addEventListener("input", () => { autoGrow(el.input); updateSlash(); });
      el.input.addEventListener("blur", () => closeSlash());
      el.input.addEventListener("compositionstart", () => { inputComposing = true; });
      el.input.addEventListener("compositionend", () => { inputComposing = false; });
    }
    // A native dialog (the delete/clear confirm) can drop focus onto <body>, or
    // return it to the composer with the caret desynced. When the window regains
    // focus on the Chat view, put the caret back in the composer so the user can
    // type immediately instead of clicking the box.
    window.addEventListener("focus", () => {
      if (!document.body.classList.contains("layout-chat") || !CH.workspace) return;
      const ae = document.activeElement;
      if (!ae || ae === document.body || ae === el.input) focusComposer();
    });

    CH.sessions = (state.sessions || []).filter(isChatSession);
    loadAgentTeam();
    renderWorkspaces();
    renderAgents();
    renderComposerModel();
    renderChat();
    updateToggleButtons();
    updateViewToggle();
    updateSteerToggle();
    attemptRestore();
    fetchChatFooter(true);
    startFooterTicker();
    // The first paint of a reloaded page must already know about a run that is
    // still working server-side (the reported "no working status / no Stop
    // button after coming back" bug).
    void syncLiveRuns();
  }

  // Expose hooks for app.js
  window.__chatOnView = onView;
  window.__chatOnSessions = onSessions;
  // One live event arrived over SSE (app.js's patchSessionFromSSE has already
  // applied it to the session row). Chat needs this for the sessions it only
  // OBSERVES — a pi running in the user's terminal: its turn lifecycle is what
  // turns the header (and the canvas strip) into "working", and its recorded
  // messages have to reach the transcript without waiting for the next poll.
  window.__chatOnEvent = function (evt) {
    if (!el.msg) return; // booted before init() cached the DOM
    const type = evt?.type;
    const sid = evt?.session_id;
    if (!type || !sid) return;
    const t = curThread();
    const openSid = t ? (t.openSid || (t.kind === "session" ? t.sid : null)) : null;
    const isOpen = !!openSid && openSid === sid && !t.busy;
    const lifecycle = type === "turn_start" || type === "turn_end" || type === "session_shutdown";
    const content =
      type === "assistant_message" || type === "user_message" || type === "tool_result" || type === "error";
    // Only the visible session's content is worth reacting to; lifecycle events
    // matter for any session (the header status follows the visible one, but the
    // rails/state must stay current either way).
    if (!lifecycle && !(isOpen && content)) return;
    if (isOpen) {
      // Forget the seen event count so refreshOpenSession refetches NOW: new
      // content appears without waiting for the next poll, and a turn boundary
      // re-renders the canvas so the working strip follows the header.
      t.lastOpenCount = null;
    }
    if (isOpen && type === "turn_start") {
      setHint("this session runs in your terminal — its output streams here live", "busy");
    }
    onSessions();
  };
  // Chat hides: stop the footer ticker so it does not keep polling from another
  // view (onView restarts it when the user comes back).
  window.__chatOnHide = stopFooterTicker;
  // The app deletes sessions from outside Chat (Single view's Clear-all button
  // and per-row ✕); these let it hand the change to Chat for thread/subprocess
  // cleanup instead of leaving stale, streaming threads behind.
  window.__chatOnSessionDeleted = forgetChatSession;
  window.__chatOnSessionsCleared = forgetAllChatSessions;
  // Resume a recorded session in the Chat canvas. The global sidebar rail calls
  // this when a session row is clicked while Chat is the active view, so the
  // rail never blind-jumps to the Single page.
  window.__chatOpenSession = function (sid) {
    if (!sid) return;
    if (typeof window.setView === "function" && state.view !== "chat") window.setView("chat");
    void loadSessionChat(sid);
  };
  // TEMP DEBUG (removed before completion): inspect thread identity/aliasing.
  window.__chatDebug = () => ({
    curId: CH.curId,
    openSid: CH.openSid,
    chatSessionId: CH.chatSessionId,
    threads: [...CH.threads].map(([k, t]) => ({
      k,
      id: t.id,
      kind: t.kind,
      sid: t.sid,
      key: t.key,
      resumeFile: t.resumeFile,
      openSid: t.openSid,
      adopted: t.adopted,
      busy: t.busy,
      n: t.history.length,
      texts: t.history.map((m) => (m.text || "").slice(0, 20)),
    })),
  });
  // Exposed so the Settings page can re-arm the running pi chat session after a
  // team-setting change (settings toggles only affect a subprocess that boots
  // after the write, so an idle pre-spawn is killed and re-pre-spawned).
  window.__chatConfigChanged = rearmChatAfterConfigChange;

  // The Chat view is the default, so a boot usually lands here — and its first
  // show was missed for the same reason as the other views (plugins.js `ready`).
  // Deliver it once init() cached the DOM, and only after the first session list
  // has arrived: `onView` presents the rail from `state.sessions`, so running it
  // against an empty list painted a false "No workspaces yet" on every reload.
  const boot = () => {
    init();
    let tries = 0;
    const announce = () => {
      if (!state.sessionsLoaded && tries++ <= 100) { setTimeout(announce, 100); return; }
      bootShow = true;
      try { window.SCOPE.Plugins?.ready?.("chat"); } finally { bootShow = false; }
    };
    announce();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();