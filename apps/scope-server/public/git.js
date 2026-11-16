/**
 * git.js — Git view: a Fork-style working-tree git client for the shared cwd.
 * Checkbox stage/unstage, unified diffs with a pinned header, a bottom commit
 * bar, history with a lane graph, branches, remotes, push/pull/fetch, stash.
 * Talks to the /git/* API. Self-contained IIFE.
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => window.SCOPE.escapeHtml(String(s ?? ""));
  const fmtRel = (ts) => window.SCOPE.fmtRel(ts);

  const cwdLabel = $("#git-cwd-label");
  const branchChip = $("#git-branch-chip");
  const syncEl = $("#git-sync");
  const statusEl = $("#git-status");
  const commitMsg = $("#git-commit-msg");
  const amendCB = $("#git-amend");
  const btnCommit = $("#btn-git-commit");
  const btnGenMsg = $("#btn-git-gen-msg");
  const btnStageAll = $("#btn-git-stage-all");
  const btnUnstageAll = $("#btn-git-unstage-all");
  const btnFetch = $("#btn-git-fetch");
  const btnPull = $("#btn-git-pull");
  const btnPush = $("#btn-git-push");
  const btnRefresh = $("#btn-git-refresh");
  const diffHeader = $("#git-diff-header");
  const diffBody = $("#git-diff-body");

  const secs = {
    unstaged: $("#git-sec-unstaged .git-sec-list"),
    staged: $("#git-sec-staged .git-sec-list"),
    conflicted: $("#git-sec-conflicted .git-sec-list"),
  };
  const countEls = {
    unstaged: $("#git-sec-unstaged .git-count"),
    staged: $("#git-sec-staged .git-count"),
    conflicted: $("#git-sec-conflicted .git-count"),
  };
  const panes = {
    changes: $("#git-tab-changes"),
    history: $("#git-tab-history"),
    branches: $("#git-tab-branches"),
    stashes: $("#git-tab-stashes"),
    remotes: $("#git-tab-remotes"),
    submodules: $("#git-tab-submodules"),
  };
  const historyList = $("#git-history-list");
  const detailPane = $("#git-detail-pane");
  const detailBody = $("#git-detail-body");

  const STATUS_LETTER = { modified: "M", added: "A", deleted: "D", untracked: "?", renamed: "R", conflicted: "!" };

  let repo = { files: [], branch: null, head: null, detached: false, upstream: null, ahead: 0, behind: 0, remotes: [] };
  let selected = { path: "", cached: false, section: "" };
  let activeTab = "history";
  let lastCwd = "";
  let diffMode = "split"; // "split" | "unified"
  let currentDiff = { text: "", path: "", section: "", cached: false, add: 0, del: 0 };
  let detailMode = "commit"; // "commit" | "changes" | "files" | "compare"
  let currentDetail = null;
  let menuEl = null;
  let compareBase = null; // SHA of first commit selected for diff comparison
  let fullscreen = false; // whether the detail pane is in fullscreen mode
  let changesFs = false; // whether the changes diff view is fullscreen
  let pendingSelect = ""; // cross-view "open this file's changes" request
  let imageSeq = 0; // generation token so a late image response can't overwrite a newer file

  const selectedCwd = window.SCOPE.currentCwd;

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function fmtDate(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso || "";
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${hh}:${mm}`;
  }
  function hueFor(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % 360;
  }
  function avatarColor(name) { return `hsl(${hueFor(name || "?")}, 55%, 42%)`; }
  function badgeColor(name) { return GRAPH_PALETTE[hueFor(name) % GRAPH_PALETTE.length]; }
  function issueLinkify(text) { return esc(text).replace(/(#[0-9]+)/g, '<span class="git-issue">$1</span>'); }

  function setStatus(msg, isError) {
    statusEl.textContent = msg || "";
    statusEl.style.color = isError ? "var(--red)" : "";
  }

  function el(html) {
    const t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  const api = window.SCOPE.api;

  function refreshCwd() {
    window.SCOPE.cwdLabel(cwdLabel);
  }

  /** Cross-view navigation: open one file in the Review side-by-side diff. */
  function openInReview(path) {
    if (typeof window.SCOPE.openReviewFile === "function") window.SCOPE.openReviewFile(path);
    else window.setView?.("files");
  }

  // ─── Diff rendering (side-by-side split or unified) ────────────────────
  const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
  function isImagePath(p) { return IMAGE_RE.test(String(p || "")); }

  function diffClass(line) {
    if (line.startsWith("+++") || line.startsWith("---")) return "gd-file";
    if (line.startsWith("@@")) return "gd-hunk";
    if (line.startsWith("+")) return "gd-add";
    if (line.startsWith("-")) return "gd-del";
    if (line.startsWith("\\")) return "gd-meta";
    if (/^(diff |index |new file|deleted file|similarity|rename |copy |old mode|new mode|Binary files)/.test(line)) return "gd-meta";
    return "gd-context";
  }
  function renderDiffLines(text) {
    const frag = document.createDocumentFragment();
    for (const line of String(text || "").split("\n")) {
      const span = document.createElement("span");
      span.className = diffClass(line);
      span.textContent = line + "\n";
      frag.appendChild(span);
    }
    return frag;
  }

  // Parse a unified diff into aligned left/right rows for the split view.
  // Consecutive '-' and '+' runs within a hunk are paired line-by-line so a
  // change shows old text on the left and new text on the right.
  function parseSplit(text) {
    const rows = [];
    let oldNo = 0, newNo = 0;
    let pendDel = [], pendAdd = [];
    const flush = () => {
      const n = Math.max(pendDel.length, pendAdd.length);
      for (let i = 0; i < n; i++) {
        const d = pendDel[i], a = pendAdd[i];
        rows.push({ kind: d && a ? "mod" : d ? "del" : "add", left: d || null, right: a || null });
      }
      pendDel = []; pendAdd = [];
    };
    const meta = /^(diff |index |new file|deleted file|similarity|rename |copy |old mode|new mode|Binary files|\\|\+{3}|\-{3})/;
    for (const line of String(text || "").split("\n")) {
      if (line === "") continue; // trailing newline artifact, not a content line
      if (/^@@/.test(line)) {
        flush();
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (m) { oldNo = +m[1]; newNo = +m[3]; }
        rows.push({ kind: "hunk", text: line });
      } else if (meta.test(line)) {
        flush();
        rows.push({ kind: "meta", text: line });
      } else if (line.startsWith("+")) {
        pendAdd.push({ no: newNo++, text: line.slice(1) });
      } else if (line.startsWith("-")) {
        pendDel.push({ no: oldNo++, text: line.slice(1) });
      } else {
        flush();
        rows.push({ kind: "ctx", left: { no: oldNo++, text: line.slice(1) }, right: { no: newNo++, text: line.slice(1) } });
      }
    }
    flush();
    return rows;
  }

  function renderSplit(text) {
    const frag = document.createDocumentFragment();
    for (const r of parseSplit(text)) {
      const row = document.createElement("div");
      if (r.kind === "hunk" || r.kind === "meta") {
        row.className = "gs-row gs-" + r.kind;
        row.textContent = r.text || " ";
        frag.appendChild(row);
        continue;
      }
      row.className = "gs-row";
      const lno = document.createElement("span");
      lno.className = "gs-no";
      lno.textContent = r.left ? String(r.left.no) : "";
      row.appendChild(lno);
      const l = document.createElement("span");
      l.className = "gs-l" + (r.left ? (r.kind === "del" || r.kind === "mod" ? " gs-del" : "") : " gs-empty");
      l.textContent = r.left ? r.left.text : "";
      row.appendChild(l);
      const rno = document.createElement("span");
      rno.className = "gs-no gs-right";
      rno.textContent = r.right ? String(r.right.no) : "";
      row.appendChild(rno);
      const rt = document.createElement("span");
      rt.className = "gs-r" + (r.right ? (r.kind === "add" || r.kind === "mod" ? " gs-add" : "") : " gs-empty");
      rt.textContent = r.right ? r.right.text : "";
      row.appendChild(rt);
      frag.appendChild(row);
    }
    return frag;
  }

  function renderDiffContent(text) {
    if (diffMode === "split") {
      const wrap = document.createElement("div");
      wrap.className = "git-split";
      wrap.appendChild(renderSplit(text));
      return wrap;
    }
    const pre = document.createElement("pre");
    pre.className = "git-diff";
    pre.appendChild(renderDiffLines(text));
    return pre;
  }

  function modeToggle(redraw) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn-sm";
    b.textContent = diffMode === "split" ? "☰ unified" : "⇄ split";
    b.title = "Switch diff layout (side-by-side / unified)";
    b.onclick = () => { diffMode = diffMode === "split" ? "unified" : "split"; redraw(); };
    return b;
  }

  // Image diffs: render the before/after sides instead of git's "Binary files
  // differ" line. The server returns both sides as data URLs (working tree,
  // index, or a commit), so a staged image shows HEAD vs index and an unstaged
  // one shows HEAD vs the worktree.
  function imagePanel(label, side, file) {
    const panel = document.createElement("div");
    panel.className = "git-image-panel";
    const head = document.createElement("div");
    head.className = "git-image-label";
    head.textContent = label;
    panel.appendChild(head);
    const frame = document.createElement("div");
    frame.className = "git-image-frame";
    if (side && side.dataUrl) {
      const img = document.createElement("img");
      img.src = side.dataUrl;
      img.alt = `${label}: ${file}`;
      img.loading = "lazy";
      frame.appendChild(img);
    } else {
      const empty = document.createElement("div");
      empty.className = "git-image-empty";
      empty.textContent = "not present";
      frame.appendChild(empty);
    }
    panel.appendChild(frame);
    return panel;
  }

  function renderImagePair(host, path, data) {
    host.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "git-image-diff";
    wrap.appendChild(imagePanel("before", data.old, path));
    wrap.appendChild(imagePanel("after", data.new, path));
    host.appendChild(wrap);
  }

  async function loadImagePair(host, path, oldRev, newRev) {
    const token = ++imageSeq;
    host.dataset.imageToken = String(token);
    host.innerHTML = '<div class="empty-state">loading image…</div>';
    const cwd = selectedCwd();
    const { res, data } = await api("/git/image", { cwd, file: path, old: oldRev, new: newRev });
    // A newer selection owns the slot now — discard this (stale) response.
    if (host.dataset.imageToken !== String(token)) return;
    if (!res.ok || !data.ok) {
      host.innerHTML = `<div class="git-image-empty">could not load image: ${esc(data.error || res.status)}</div>`;
      return;
    }
    renderImagePair(host, path, data);
  }

  /** A file block with a heading, for image sections inside a multi-file diff. */
  function imageBlock(path, revs) {
    const block = document.createElement("div");
    block.className = "git-image-block";
    const head = document.createElement("div");
    head.className = "git-image-file";
    head.textContent = path;
    block.appendChild(head);
    const host = document.createElement("div");
    host.className = "git-image-host";
    block.appendChild(host);
    void loadImagePair(host, path, revs.oldRev, revs.newRev);
    return block;
  }

  // Parse a multi-file diff into text hunks and image pairs. `revs` names the
  // two sides of the whole diff (commit show / compare / worktree).
  function renderDiffWithImages(text, revs) {
    const wrap = document.createElement("div");
    wrap.className = "git-diff-blocks";
    const sections = parseDiffSections(text || "");
    if (!sections.length) {
      wrap.appendChild(renderDiffContent(text || ""));
      return wrap;
    }
    for (const s of sections) {
      if (isImagePath(s.path)) wrap.appendChild(imageBlock(s.path, revs || {}));
      else wrap.appendChild(renderDiffContent(s.diff));
    }
    return wrap;
  }

  function renderChangesDiff() {
    const d = currentDiff;
    diffHeader.innerHTML = "";
    if (d.path) {
      diffHeader.innerHTML =
        `<span class="gdh-file" title="${esc(d.path)}">${esc(d.path)}</span>` +
        `<span style="color:var(--muted);font-size:11px">${esc(d.section)}${d.cached ? " · staged" : ""}</span>` +
        (d.image
          ? `<span class="gdh-stat" style="color:var(--muted)">image</span>`
          : `<span class="gdh-stat"><span class="a">+${d.add}</span> <span class="d">−${d.del}</span></span>`);
      // The split/unified toggle has no meaning for an image pair.
      if (!d.image) diffHeader.appendChild(modeToggle(renderChangesDiff));
      const revBtn = document.createElement("button");
      revBtn.type = "button";
      revBtn.className = "btn-sm";
      revBtn.textContent = "↗ Review";
      revBtn.title = "Open this file in the Review side-by-side diff";
      revBtn.onclick = () => openInReview(d.path);
      diffHeader.appendChild(revBtn);
      const fsBtn = document.createElement("button");
      fsBtn.type = "button";
      fsBtn.className = "btn-sm";
      fsBtn.style.cssText = "font-size:14px;padding:2px 8px";
      fsBtn.textContent = changesFs ? "⛶ exit" : "⛶";
      fsBtn.title = changesFs ? "Exit fullscreen" : "Fullscreen diff (Esc to exit)";
      fsBtn.onclick = toggleChangesFullscreen;
      diffHeader.appendChild(fsBtn);
    }
    diffBody.innerHTML = "";
    if (d.image) {
      const host = document.createElement("div");
      host.className = "git-image-host";
      diffBody.appendChild(host);
      void loadImagePair(host, d.path, d.oldRev, d.newRev);
      return;
    }
    if (!d.text || !d.text.trim()) {
      diffBody.innerHTML = '<div class="git-diff-empty">no diff for this file</div>';
      return;
    }
    diffBody.appendChild(renderDiffContent(d.text));
  }

  async function openDiff(path, cached, section) {
    // Images are not textual: skip /git/diff (it would only say "Binary files
    // differ") and let renderChangesDiff fetch the two image sides.
    if (isImagePath(path)) {
      selected = { path, cached: !!cached, section };
      currentDiff = {
        text: "", path, section, cached: !!cached, add: 0, del: 0, image: true,
        oldRev: section === "untracked" ? "" : "HEAD",
        newRev: cached ? "INDEX" : "WORKTREE",
      };
      renderChangesDiff();
      return;
    }
    diffHeader.innerHTML = "";
    diffBody.innerHTML = '<div class="empty-state">loading…</div>';
    const cwd = selectedCwd();
    const { res, data } = await api("/git/diff", { cwd, file: path, cached: cached ? 1 : 0 });
    if (!res.ok) { diffBody.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    const diffText = data.diff || "";
    let add = 0, del = 0;
    for (const line of diffText.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) add++;
      else if (line.startsWith("-") && !line.startsWith("---")) del++;
    }
    currentDiff = { text: diffText, path, section, cached, add, del, image: false };
    renderChangesDiff();
  }

  function selectFile(path, section) {
    selected = { path, cached: section === "staged", section };
    document.querySelectorAll(".git-file.active").forEach((x) => x.classList.remove("active"));
    const row = document.querySelector(`.git-file[data-path="${CSS.escape(path)}"][data-section="${section}"]`);
    if (row) row.classList.add("active");
    setTab("changes");
    openDiff(path, selected.cached, section);
  }

  // ─── File lists (checkbox stage/unstage, Fork-style) ────────────────────
  function actionBtn(label, fn, danger) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (danger) b.className = "danger";
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    return b;
  }
  function listBtn(label, fn, danger) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn-sm";
    b.textContent = label;
    if (danger) b.style.cssText = "color:var(--red);border-color:var(--red)";
    b.onclick = fn;
    return b;
  }

  function buildFileRow(f) {
    const row = document.createElement("div");
    row.className = "git-file";
    row.dataset.path = f.path;
    row.dataset.section = f.section;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = f.section === "staged";
    cb.title = f.section === "staged" ? "Unstage" : "Stage";
    cb.onclick = (e) => e.stopPropagation();
    cb.onchange = () => { if (cb.checked) stage([f.path]); else unstage([f.path]); };
    row.appendChild(cb);
    const st = document.createElement("span");
    st.className = "gf-status " + f.status;
    st.textContent = STATUS_LETTER[f.status] || f.status;
    row.appendChild(st);
    const fp = document.createElement("span");
    fp.className = "gf-path";
    fp.textContent = f.path + (f.renamed_from ? `  (← ${f.renamed_from})` : "");
    fp.title = f.path;
    row.appendChild(fp);
    const actions = document.createElement("span");
    actions.className = "gf-actions";
    if (f.section === "untracked") {
      actions.appendChild(actionBtn("rm", () => discard([f.path], true), true));
    } else if (f.section === "conflicted") {
      actions.appendChild(actionBtn("mark resolved", () => stage([f.path])));
    } else if (f.section === "unstaged") {
      actions.appendChild(actionBtn("discard", () => discard([f.path], false), true));
    }
    row.appendChild(actions);
    row.onclick = () => selectFile(f.path, f.section);
    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      selectFile(f.path, f.section);
      showFileMenu(f, e.clientX, e.clientY);
    };
    return row;
  }

  function renderFiles(files) {
    const buckets = { unstaged: [], staged: [], conflicted: [] };
    for (const f of files) {
      const key = f.section === "untracked" ? "unstaged" : f.section;
      (buckets[key] || buckets.unstaged).push(f);
    }
    for (const key of Object.keys(secs)) {
      const list = secs[key];
      if (!list) continue;
      list.innerHTML = "";
      if (countEls[key]) countEls[key].textContent = (buckets[key] || []).length || "";
      for (const f of buckets[key] || []) list.appendChild(buildFileRow(f));
    }
  }

  // ─── Mutating actions ─────────────────────────────────────────────────────
  async function stage(paths, all) {
    const cwd = selectedCwd(); if (!cwd) return;
    setStatus("staging…");
    const { res, data } = await api("/git/stage", {}, all ? { cwd, all: true } : { cwd, paths });
    if (!res.ok || !data.ok) { setStatus("stage failed: " + (data.error || res.status), true); return; }
    await loadStatus();
  }
  async function unstage(paths) {
    const cwd = selectedCwd(); if (!cwd || !paths.length) return;
    setStatus("unstaging…");
    const { res, data } = await api("/git/unstage", {}, { cwd, paths });
    if (!res.ok || !data.ok) { setStatus("unstage failed: " + (data.error || res.status), true); return; }
    await loadStatus();
  }
  async function discard(paths, untracked) {
    const cwd = selectedCwd(); if (!cwd) return;
    const msg = untracked
      ? `Delete ${paths.length} untracked file(s)?\n\n${paths.join("\n")}\n\nThis permanently deletes them.`
      : `Discard changes to ${paths.length} file(s)?\n\n${paths.join("\n")}\n\nThey will revert to the last commit. Cannot be undone.`;
    if (!confirm(msg)) return;
    setStatus("discarding…");
    const { res, data } = await api("/git/discard", {}, { cwd, paths, untracked });
    if (!res.ok || !data.ok) { setStatus("discard failed: " + (data.error || res.status), true); return; }
    selected = { path: "", cached: false, section: "" };
    await loadStatus();
  }
  // Discard a staged file: unstage it, then revert the worktree to the index.
  async function unstageThenDiscard(paths) {
    await unstage(paths);
    await discard(paths, false);
  }
  // Append working-tree file(s) to .gitignore so they drop out of the Git view.
  async function addToGitignore(paths) {
    const cwd = selectedCwd(); if (!cwd || !paths.length) return;
    setStatus("adding to .gitignore…");
    const { res, data } = await api("/git/ignore", {}, { cwd, paths });
    if (!res.ok || !data.ok) { setStatus("gitignore failed: " + (data.error || res.status), true); return; }
    setStatus("ignored " + paths.join(", "));
    await loadStatus();
  }
  async function commit() {
    const cwd = selectedCwd(); if (!cwd) return;
    const message = commitMsg.value.trim();
    if (!message) { setStatus("enter a commit message", true); commitMsg.focus(); return; }
    const amend = amendCB && amendCB.checked;
    setStatus("committing…");
    const { res, data } = await api("/git/commit", {}, { cwd, message, amend });
    if (!res.ok || !data.ok) { setStatus("commit failed: " + (data.error || res.status), true); return; }
    commitMsg.value = "";
    if (amendCB) amendCB.checked = false;
    setStatus("committed " + (data.sha || ""));
    await loadStatus();
    if (activeTab === "history") loadHistory();
  }
  // ─── AI commit-message draft (a server job, so it survives this page) ────
  // The draft outlives the request (see plugins/git/server.ts): leaving the view
  // — or reloading the document via the Chat nav — used to throw the answer
  // away while `pi` kept working. Every entry to this view re-reads the job and
  // adopts it: still running → the busy button plus a poll, finished → the
  // message. A job this page already applied is never applied twice, so a
  // commit (which empties the box) or an edit is not overwritten.
  let genPoll = null; // poll handle while a draft is in flight
  let genFails = 0; // consecutive unreadable snapshots (server unreachable)
  let genApplied = null; // job id whose outcome this page has already applied
  let genBaseline = ""; // box content when the draft was requested
  // Bumped every time this page starts a draft. An adoption snapshot read
  // *before* a click describes the state the click has already moved past, so it
  // must not be allowed to clear the busy button the click just set — and a
  // stale "idle" would otherwise look like "nothing is generating".
  let genEpoch = 0;

  function setGenBusy(on) {
    if (!btnGenMsg) return;
    btnGenMsg.disabled = on;
    btnGenMsg.textContent = on ? "⟳ generating…" : "✨ generate";
  }
  function stopGenPoll() {
    if (genPoll) { clearInterval(genPoll); genPoll = null; }
  }

  /** Fold a job snapshot into the box. true once it reached a terminal state. */
  function applyCommitJob(job) {
    // No job, or no box to fill (the markup is gone): nothing to apply, and
    // nothing left to wait for.
    if (!job || !commitMsg) return true;
    if (job.status === "running") return false;
    setGenBusy(false); // terminal: this repo has no draft in flight any more
    if (job.id && job.id === genApplied) return true;
    if (job.id) genApplied = job.id;
    if (job.status === "error") {
      setStatus(job.error || "could not generate a message", true);
      return true;
    }
    // Only fill a box the user has not touched: empty, or — on the page that
    // requested the draft — exactly as it was when they clicked ✨ generate. An
    // inherited job (a reload, a re-shown view) only fills an empty box, so an
    // edit made after the click is never overwritten.
    if (!commitMsg.value.trim() || commitMsg.value === genBaseline) {
      commitMsg.value = job.message || "";
      commitMsg.focus();
      setStatus(`drafted with ${job.model} (from ${job.source})`);
    } else {
      setStatus(`drafted with ${job.model} — your message was kept`);
    }
    return true;
  }

  function startGenPoll(cwd) {
    stopGenPoll();
    genFails = 0;
    genPoll = setInterval(async () => {
      let snap;
      try {
        const { res, data } = await api("/git/commit-message", { cwd });
        // The workspace can change while a request is in flight; a draft belongs
        // to the repo it was started for, never to the box now on screen.
        if (cwd !== selectedCwd()) { stopGenPoll(); setGenBusy(false); return; }
        if (!res.ok || !data.ok) throw new Error("snapshot failed");
        snap = data;
      } catch {
        // Give up after a few drops rather than polling a dead server forever.
        if (++genFails >= 5) {
          stopGenPoll();
          setGenBusy(false);
          setStatus("lost track of the drafted message — the server is unreachable", true);
        }
        return;
      }
      genFails = 0;
      if (snap.status === "idle") {
        // The repo has no draft any more (a commit consumed it, or the server
        // restarted): stop watching rather than polling a job that is gone.
        stopGenPoll();
        setGenBusy(false);
        setStatus("");
        return;
      }
      if (applyCommitJob(snap)) stopGenPoll();
    }, 1200);
  }

  /** Read the repo's draft job snapshot; null when it cannot be read. */
  async function fetchCommitJob(cwd) {
    try {
      const { res, data } = await api("/git/commit-message", { cwd });
      return res.ok && data.ok ? data : null;
    } catch {
      return null;
    }
  }

  // Draft a commit message from the staged files with the model configured in
  // Settings → Plugins → Git (server-side; falls back to the agent's default
  // model). The server hands the model the staged paths and lets it inspect
  // the files itself.
  async function generateMessage() {
    const cwd = selectedCwd(); if (!cwd) return;
    genEpoch++;
    genBaseline = commitMsg.value;
    setGenBusy(true);
    setStatus("generating a commit message…");
    // Watch the job as well as await it: should this document go away (a
    // reload), the draft still lands once this view is shown again.
    startGenPoll(cwd);
    try {
      const { res, data } = await api("/git/commit-message", {}, { cwd });
      if (!res.ok || !data.ok) {
        // The draft never started (nothing to describe) or failed: the server
        // has nothing to adopt, so stop watching and say why.
        stopGenPoll();
        setGenBusy(false);
        setStatus(data.error || "could not generate a message", true);
        return;
      }
      applyCommitJob({ id: data.job, status: "done", message: data.message, model: data.model, source: data.source });
      stopGenPoll();
    } catch (err) {
      // The request was dropped (this page is going away, or the network
      // hiccupped). The job keeps running server-side — if a poll is still
      // armed it reports the outcome; otherwise hand the button back, since the
      // next visit to this view adopts whatever the server holds.
      if (!genPoll) setGenBusy(false);
      setStatus("waiting for the drafted message…");
    }
  }

  // Adopt a draft started before this document loaded — or while the view was
  // hidden. Called on every show of the Git view.
  async function adoptCommitJob() {
    const cwd = selectedCwd(); if (!cwd) return;
    const epoch = genEpoch;
    const job = await fetchCommitJob(cwd);
    // A draft belongs to the repo it was started for: if the workspace moved on
    // while this snapshot was in flight, it says nothing about the box on screen.
    if (cwd !== selectedCwd()) return;
    // …and neither does a snapshot read before the user clicked ✨ generate on
    // this page: the request it carries is older than the generation already in
    // flight, so applying its (idle) verdict would drop the busy button.
    if (epoch !== genEpoch) return;
    // The busy button means exactly "a draft is running for this repo" — that
    // invariant is what heals the button after a reload (or any lost request).
    if (!job || job.status === "idle") { setGenBusy(false); return; }
    if (applyCommitJob(job)) return;
    setGenBusy(true);
    setStatus("generating a commit message…");
    startGenPoll(cwd);
  }

  async function remoteOp(kind) {
    const cwd = selectedCwd(); if (!cwd) return;
    if (kind === "push") {
      const ok = await showGitModal({ title: "Push", message: "Push current branch to upstream?", confirmLabel: "Push" });
      if (!ok) return;
    }
    setStatus(kind + "…");
    const { res, data } = await api("/git/" + kind, {}, { cwd });
    if (!res.ok || !data.ok) { setStatus(kind + " failed: " + (data.error || res.status), true); return; }
    setStatus(kind + " ok" + (data.out ? " — " + data.out.split("\n")[0].slice(0, 120) : ""));
    await loadStatus();
  }
  async function branchOp(action, name, { confirmed = false } = {}) {
    const cwd = selectedCwd(); if (!cwd) return;
    if (!confirmed && action === "delete" && !confirm(`Delete branch '${name}'?`)) return;
    if (!confirmed && action === "delete-remote" &&
        !confirm(`Delete remote branch '${name}'?\n\nThis deletes it for everyone using that remote.`)) return;
    setStatus(action + " branch " + name + "…");
    const { res, data } = await api("/git/branch", {}, { cwd, action, name });
    if (!res.ok || !data.ok) { setStatus("branch " + action + " failed: " + (data.error || res.status), true); return; }
    setStatus("branch " + action + " ok");
    await loadStatus();
    loadBranches();
    // Deleting (or creating/switching) a branch changes the ref badges in the
    // history list, so refresh it when that list is the visible tab.
    if (activeTab === "history") loadHistory();
  }
  // Shared confirmations for the two branch-delete entry points (history
  // context menu / badge menu / Branches tab), so every path says the same
  // thing before touching a ref.
  async function deleteLocalBranch(name) {
    const ok = await showGitModal({
      title: "Delete Branch",
      message: `Delete local branch “${name}”? Commits reachable only from it will be lost.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) branchOp("delete", name, { confirmed: true });
  }
  async function deleteRemoteBranch(name) {
    const ok = await showGitModal({
      title: "Delete Remote Branch",
      message: `Delete remote branch “${name}”?\n\nThis deletes it for everyone using that remote.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) branchOp("delete-remote", name, { confirmed: true });
  }
  async function remoteOp2(action, name, url) {
    const cwd = selectedCwd(); if (!cwd) return;
    if (action === "remove" && !confirm(`Remove remote '${name}'?`)) return;
    setStatus("remote " + action + "…");
    const { res, data } = await api("/git/remote", {}, { cwd, action, name, url });
    if (!res.ok || !data.ok) { setStatus("remote " + action + " failed: " + (data.error || res.status), true); return; }
    setStatus("remote " + action + " ok");
    await loadStatus();
    loadRemotes();
  }
  async function stashOp(action, ref, message) {
    const cwd = selectedCwd(); if (!cwd) return;
    if (action === "drop" && !confirm(`Drop stash ${ref}?`)) return;
    setStatus("stash " + action + "…");
    const { res, data } = await api("/git/stash", {}, { cwd, action, ref, message });
    if (!res.ok || !data.ok) { setStatus("stash " + action + " failed: " + (data.error || res.status), true); return; }
    setStatus("stash " + action + " ok");
    await loadStatus();
    loadStashes();
  }

  // ─── History lane graph (coloured, vscode-git-graph style) ──────────────
  // The server returns commits in --topo-order with parent SHAs. We assign
  // each commit a lane (column) and draw vertical rails, smooth merge curves
  // and commit nodes as an inline SVG per row.
  const LANE_W = 16;
  const ROW_H = 48;
  const NODE_R = 5;
  const GRAPH_PALETTE = ["#4c9aff", "#56d364", "#f0883e", "#db61a2", "#a371f7", "#39c5cf", "#e3b341", "#f85149"];

  function laneX(i) { return i * LANE_W + LANE_W / 2; }

  function buildGraph(commits) {
    const colors = [];
    const lanes = []; // tip SHA per lane (null = free)
    const commitLane = new Map();
    let pi = 0;
    const grow = (i) => { while (colors.length <= i) { colors.push(GRAPH_PALETTE[pi++ % GRAPH_PALETTE.length]); lanes.push(null); } };
    const freeLane = (exclude) => { for (let j = 0; j < lanes.length; j++) if (lanes[j] === null && !exclude.has(j)) return j; return -1; };

    const rows = [];
    for (const c of commits) {
      let self = commitLane.get(c.sha);
      if (self === undefined) {
        self = freeLane(new Set());
        if (self === -1) self = lanes.length;
        commitLane.set(c.sha, self);
      }
      grow(self);
      const lanesBefore = lanes.slice();
      const taken = new Set([self]);
      const parentLanes = [];
      const parents = c.parents || [];
      for (let i = 0; i < parents.length; i++) {
        const p = parents[i];
        let pl = commitLane.get(p);
        if (pl === undefined) {
          pl = i === 0 ? self : freeLane(taken);
          if (pl === -1) pl = lanes.length;
          commitLane.set(p, pl);
        }
        taken.add(pl);
        parentLanes.push(pl);
        grow(pl);
      }
      const lanesAfter = lanes.slice();
      for (let i = 0; i < lanesAfter.length; i++) if (lanesAfter[i] === c.sha) lanesAfter[i] = null;
      parents.forEach((p, i) => { lanesAfter[parentLanes[i]] = p; });
      while (lanesAfter.length < colors.length) lanesAfter.push(null);
      rows.push({ c, self, parentLanes, lanesBefore, lanesAfter });
      for (let i = 0; i < colors.length; i++) lanes[i] = lanesAfter[i] ?? null;
    }
    return { rows, colors };
  }

  function rowSVG(row, colors) {
    const { self, parentLanes, lanesBefore } = row;
    const W = colors.length * LANE_W;
    const parts = [];
    for (let i = 0; i < lanesBefore.length; i++) {
      if (lanesBefore[i] === null || i === self) continue;
      parts.push(`<line x1="${laneX(i)}" y1="0" x2="${laneX(i)}" y2="${ROW_H}" stroke="${colors[i]}" stroke-width="2"/>`);
    }
    if (lanesBefore[self] != null) {
      parts.push(`<line x1="${laneX(self)}" y1="0" x2="${laneX(self)}" y2="${ROW_H / 2}" stroke="${colors[self]}" stroke-width="2"/>`);
    }
    parts.push(`<circle cx="${laneX(self)}" cy="${ROW_H / 2}" r="${NODE_R}" fill="${colors[self]}"/>`);
    for (const pl of parentLanes) {
      if (pl === self) {
        parts.push(`<line x1="${laneX(self)}" y1="${ROW_H / 2}" x2="${laneX(self)}" y2="${ROW_H}" stroke="${colors[self]}" stroke-width="2"/>`);
      } else {
        const x0 = laneX(self), x1 = laneX(pl), y0 = ROW_H / 2;
        parts.push(`<path d="M ${x0} ${y0} C ${x0} ${y0 + ROW_H * 0.6}, ${x1} ${y0 + ROW_H * 0.4}, ${x1} ${ROW_H}" stroke="${colors[pl]}" stroke-width="2" fill="none"/>`);
      }
    }
    return `<svg width="${W}" height="${ROW_H}" viewBox="0 0 ${W} ${ROW_H}" shape-rendering="geometricPrecision">${parts.join("")}</svg>`;
  }

  function refBadges(refs) {
    if (!refs) return "";
    return refs.split(",").map((s) => s.trim()).filter(Boolean).map((p) => {
      const isHead = p.startsWith("HEAD ->");
      const isTag = p.startsWith("tag:");
      // `git log --decorate` writes "HEAD -> main" with a space after the arrow.
      const name = isHead ? p.slice("HEAD ->".length).trim() : p;
      // The badge shows the decorated name (tags keep their prefix), while the
      // ref itself is what the context menu resolves and deletes.
      const ref = (isTag ? p.replace(/^tag:\s*/, "") : name).trim();
      const c = badgeColor(name);
      const check = isHead ? '<span class="git-ref-check">✓</span>' : "";
      return `<span class="git-ref-badge" data-ref="${esc(ref)}" data-ref-tag="${isTag ? "1" : "0"}" style="background:${c}26;color:${c};border:1px solid ${c}66" title="${esc(p)}">${check}${esc(name)}</span>`;
    }).join("");
  }

  // ─── Tabs ─────────────────────────────────────────────────────────────────
  function setTab(name) {
    if (fullscreen) exitFullscreen();
    if (changesFs) exitChangesFullscreen();
    activeTab = name;
    document.querySelectorAll(".git-tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    for (const k of Object.keys(panes)) if (panes[k]) panes[k].hidden = k !== name;
    if (name === "history") loadHistory();
    else if (name === "branches") loadBranches();
    else if (name === "stashes") loadStashes();
    else if (name === "remotes") loadRemotes();
    else if (name === "submodules") loadSubmodules();
  }

  function commitRow(row, colors) {
    const c = row.c;
    const root = document.createElement("div");
    root.className = "git-commit-row";
    root.dataset.sha = c.sha;

    const cell = document.createElement("div");
    cell.className = "git-graph-cell";
    cell.innerHTML = rowSVG(row, colors);
    root.appendChild(cell);

    const msg = document.createElement("div");
    msg.className = "git-msg-cell";
    const refs = refBadges(c.refs);
    if (refs) {
      const refsEl = el(`<span class="git-msg-refs">${refs}</span>`);
      // Each badge is its own right-click target: a branch can be deleted right
      // where it is labelled, without hunting for it in the Branches tab.
      refsEl.querySelectorAll(".git-ref-badge").forEach((badge) => {
        badge.oncontextmenu = (e) => {
          e.preventDefault();
          e.stopPropagation();
          showRefMenu(badge.getAttribute("data-ref"), badge.getAttribute("data-ref-tag") === "1", e.clientX, e.clientY);
        };
      });
      msg.appendChild(refsEl);
    }
    const subj = el('<span class="git-msg-subject"></span>');
    subj.textContent = c.subject;
    subj.title = c.subject;
    msg.appendChild(subj);
    root.appendChild(msg);

    const author = document.createElement("div");
    author.className = "git-author-cell";
    author.title = c.author;
    const av = el('<span class="git-avatar"></span>');
    av.style.background = avatarColor(c.author);
    av.textContent = (c.author || "?").trim()[0] || "?";
    author.appendChild(av);
    const nm = el('<span class="git-author-name"></span>');
    nm.textContent = c.author;
    author.appendChild(nm);
    root.appendChild(author);

    const hash = el('<span class="git-hash-cell"></span>');
    hash.textContent = c.short;
    root.appendChild(hash);

    const date = el('<span class="git-date-cell"></span>');
    date.textContent = fmtDate(c.date);
    date.title = c.date;
    root.appendChild(date);

    root.onclick = (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (compareBase === c.sha) { compareBase = null; } else { compareBase = c.sha; }
        refreshCompareSelection();
        return;
      }
      if (compareBase && compareBase !== c.sha) {
        // Second commit selected — show compare diff
        document.querySelectorAll(".git-commit-row.active").forEach((x) => x.classList.remove("active"));
        root.classList.add("active");
        showCompareDiff(compareBase, c.sha);
        return;
      }
      document.querySelectorAll(".git-commit-row.active").forEach((x) => x.classList.remove("active"));
      root.classList.add("active");
      showCommitDetail(c.sha);
    };
    root.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); showCommitMenu(c, e.clientX, e.clientY); };
    return root;
  }

  async function loadHistory() {
    historyList.innerHTML = '<div class="empty-state">loading…</div>';
    const cwd = selectedCwd();
    if (!cwd) { historyList.innerHTML = '<div class="empty-state">no directory set</div>'; return; }
    const { res, data } = await api("/git/log", { cwd, limit: 200, all: 1 });
    if (!res.ok || !data.ok) { historyList.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    const commits = data.commits || data.entries || [];
    if (!commits.length) { historyList.innerHTML = '<div class="empty-state">no commits yet</div>'; return; }
    const graph = buildGraph(commits);
    historyList.innerHTML = "";
    for (const row of graph.rows) historyList.appendChild(commitRow(row, graph.colors));
    if (compareBase) refreshCompareSelection();
  }

  function setDetailTab(mode) {
    // redirect legacy "files" tab to "changes" (file tree is now a sidebar)
    if (mode === "files") mode = "changes";
    detailMode = mode;
    document.querySelectorAll(".git-detail-tab").forEach((t) => t.classList.toggle("active", t.dataset.dtab === mode));
    if (currentDetail) renderDetail(mode, currentDetail);
  }

  // ─── Compare two commits ──────────────────────────────────────────────────
  function refreshCompareSelection() {
    document.querySelectorAll(".git-commit-row.compare-selected").forEach((x) => x.classList.remove("compare-selected"));
    if (compareBase) {
      const row = document.querySelector(`.git-commit-row[data-sha="${CSS.escape(compareBase)}"]`);
      if (row) row.classList.add("compare-selected");
    }
    const bar = $("#git-compare-bar");
    if (compareBase) {
      if (!bar) {
        const b = document.createElement("div");
        b.id = "git-compare-bar";
        b.className = "git-compare-bar";
        b.innerHTML = `<span>Diff base: <code></code></span><button class="btn-sm" id="btn-clear-compare">✕ clear</button>`;
        b.querySelector("code").textContent = compareBase.slice(0, 8);
        b.querySelector("#btn-clear-compare").onclick = () => { compareBase = null; refreshCompareSelection(); };
        const pane = $("#git-tab-history");
        pane.insertBefore(b, pane.firstChild);
      } else {
        bar.querySelector("code").textContent = compareBase.slice(0, 8);
        bar.hidden = false;
      }
    } else if (bar) {
      bar.hidden = true;
    }
  }

  async function showCompareDiff(sha1, sha2) {
    detailPane.hidden = false;
    detailBody.innerHTML = '<div class="empty-state">loading diff…</div>';
    if (!fullscreen) enterFullscreen();
    document.querySelectorAll(".git-detail-tab").forEach((t) => t.classList.remove("active"));
    const cwd = selectedCwd();
    const params = { cwd, sha1 };
    if (sha2 !== "WORKTREE") params.sha2 = sha2;
    const { res, data } = await api("/git/compare", params);
    if (!res.ok) { detailBody.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    currentDetail = { _compare: true, sha1, sha2, diff: data.diff, stat: data.stat };
    detailMode = "compare";
    compareBase = null;
    refreshCompareSelection();
    renderCompare(data);
  }

  function renderCompare(data) {
    detailBody.innerHTML = "";
    const hdr = document.createElement("div");
    hdr.className = "git-compare-header";
    hdr.innerHTML = `<span class="git-detail-hash">${esc(data.sha1.slice(0,8))}</span> ↔ <span class="git-detail-hash">${esc(data.sha2.slice(0,8))}</span>` +
      (data.stat ? `<span class="git-detail-sub">${esc(data.stat)}</span>` : "");
    detailBody.appendChild(hdr);

    const modeBar = document.createElement("div");
    modeBar.className = "git-diff-mode";
    const render = () => {
      const existing = modeBar.querySelector("button");
      if (existing) existing.remove();
      modeBar.appendChild(modeToggle(render));
    };
    render();
    detailBody.appendChild(modeBar);
    detailBody.appendChild(renderDiffWithImages(data.diff || "", {
      oldRev: data.sha1,
      newRev: data.sha2 === "WORKTREE" ? "WORKTREE" : data.sha2,
    }));
  }

  // ─── Fullscreen detail pane ────────────────────────────────────────────────
  function enterFullscreen() {
    fullscreen = true;
    detailPane.classList.add("fs");
    const btn = $("#git-fs-toggle");
    if (btn) btn.textContent = "⛶ exit";
    document.body.style.overflow = "hidden";
  }

  function exitFullscreen() {
    fullscreen = false;
    detailPane.classList.remove("fs");
    const btn = $("#git-fs-toggle");
    if (btn) btn.textContent = "⛶";
    document.body.style.overflow = "";
    if (detailMode === "compare" || (currentDetail && currentDetail._compare)) {
      detailPane.hidden = true;
      detailMode = "commit";
      currentDetail = null;
      ensureFsToggle();
      return;
    }
    if (currentDetail) renderDetail(detailMode, currentDetail);
  }

  function toggleFullscreen() {
    if (fullscreen) exitFullscreen(); else enterFullscreen();
    if (!fullscreen && currentDetail) renderDetail(detailMode, currentDetail);
  }

  // ─── Changes tab fullscreen ───────────────────────────────────────────────
  function toggleChangesFullscreen() {
    changesFs = !changesFs;
    const pane = $("#git-tab-changes");
    if (changesFs) {
      pane.classList.add("fs");
      document.body.style.overflow = "hidden";
    } else {
      pane.classList.remove("fs");
      document.body.style.overflow = "";
    }
    renderChangesDiff();
  }

  function exitChangesFullscreen() {
    if (!changesFs) return;
    changesFs = false;
    const pane = $("#git-tab-changes");
    if (pane) pane.classList.remove("fs");
    document.body.style.overflow = "";
    renderChangesDiff();
  }

  function ensureFsToggle() {
    let btn = $("#git-fs-toggle");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "git-fs-toggle";
      btn.className = "git-detail-tab";
      btn.style.cssText = "margin-left:auto;font-size:14px";
      btn.textContent = "⛶";
      btn.title = "Toggle fullscreen (Esc to exit)";
      btn.onclick = toggleFullscreen;
      const tabs = document.querySelector(".git-detail-tabs");
      if (tabs) tabs.appendChild(btn);
    }
    btn.style.display = (currentDetail && !currentDetail._compare) ? "" : "none";
  }

  async function showCommitDetail(sha) {
    detailPane.hidden = false;
    detailBody.innerHTML = '<div class="empty-state">loading…</div>';
    if (fullscreen) exitFullscreen();
    const cwd = selectedCwd();
    const { res, data } = await api("/git/show", { cwd, sha });
    if (!res.ok) { detailBody.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    currentDetail = data;
    setDetailTab(detailMode === "compare" ? "commit" : detailMode);
    ensureFsToggle();
  }

  // ── Parse unified diff into per-file sections ─────────────────────────────
  function parseDiffSections(diffText) {
    const sections = [];
    const lines = diffText.split("\n");
    let currentPath = null;
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^diff --git a\/(.+) b\/(.+)$/);
      if (m) {
        if (currentPath && start >= 0) {
          sections.push({ path: currentPath, diff: lines.slice(start, i).join("\n") });
        }
        currentPath = m[2]; // use b/ path
        start = i;
      }
    }
    if (currentPath && start >= 0) {
      sections.push({ path: currentPath, diff: lines.slice(start).join("\n") });
    }
    return sections;
  }

  function renderDetail(mode, data) {
    detailBody.innerHTML = "";
    if (mode === "compare") {
      if (data._compare) renderCompare(data);
      else detailBody.innerHTML = '<div class="git-diff-empty">no comparison data</div>';
      return;
    }
    if (mode === "changes" || mode === "files") {
      const fullDiff = data.diff || "";
      const sections = parseDiffSections(fullDiff);
      // The two sides this commit's diff compares: its first parent (none for
      // a root commit) and the commit itself. Image sections use these to load
      // the bytes git's textual diff cannot show.
      const revs = { oldRev: (data.parents || [])[0] || "", newRev: data.sha || "" };

      const layout = document.createElement("div");
      layout.className = "git-changes-layout";

      // Sidebar
      const sidebar = document.createElement("div");
      sidebar.className = "git-changes-sidebar";

      let activeFile = null; // null = "all files"

      const renderSidebar = () => {
        sidebar.innerHTML = "";

        // "All files" entry
        const allEntry = document.createElement("div");
        allEntry.className = "git-changes-sidebar-file" + (activeFile === null ? " active" : "");
        allEntry.innerHTML = '<span class="git-file-icon">📁</span><span>All files</span>';
        allEntry.onclick = () => { activeFile = null; renderSidebar(); renderMain(); };
        sidebar.appendChild(allEntry);

        // Individual file entries
        for (const s of sections) {
          const entry = document.createElement("div");
          entry.className = "git-changes-sidebar-file" + (activeFile === s.path ? " active" : "");
          entry.innerHTML = `<span class="git-file-icon">${isImagePath(s.path) ? "🖼" : "📄"}</span><span>${esc(s.path)}</span>`;
          entry.title = s.path;
          entry.onclick = () => { activeFile = s.path; renderSidebar(); renderMain(); };
          sidebar.appendChild(entry);
        }
      };

      // Main content
      const main = document.createElement("div");
      main.className = "git-changes-main";

      const renderMain = () => {
        main.innerHTML = "";
        const bar = document.createElement("div");
        bar.className = "git-diff-mode";
        // No text layout to switch when a single image pair is on screen.
        if (!(activeFile && isImagePath(activeFile))) bar.appendChild(modeToggle(renderMain));
        main.appendChild(bar);

        if (activeFile === null) {
          main.appendChild(renderDiffWithImages(fullDiff, revs));
          return;
        }
        const section = sections.find(s => s.path === activeFile);
        if (section && isImagePath(section.path)) {
          main.appendChild(imageBlock(section.path, revs));
          return;
        }
        main.appendChild(renderDiffContent(section ? section.diff : ""));
      };

      renderSidebar();
      renderMain();
      layout.appendChild(sidebar);
      layout.appendChild(main);
      detailBody.appendChild(layout);
    } else {
      detailBody.appendChild(renderCommitInfo(data));
    }
  }

  function personRow(label, name, email, date) {
    return (
      `<div class="git-detail-person">` +
      `<div class="git-detail-person-avatar" style="background:${avatarColor(name)}">${esc((name || "?")[0])}</div>` +
      `<div class="git-detail-person-meta">` +
      `<div class="git-detail-label">${esc(label)}</div>` +
      `<div class="git-detail-name">${esc(name)}</div>` +
      (email ? `<div class="git-detail-sub">${esc(email)}</div>` : "") +
      (date ? `<div class="git-detail-sub">${esc(date)}</div>` : "") +
      `</div></div>`
    );
  }

  function renderCommitInfo(data) {
    const wrap = document.createElement("div");
    const parents = data.parents || [];
    wrap.innerHTML =
      personRow("Author", data.author, data.email, data.date) +
      personRow("Committer", data.committer, data.committerEmail, data.committerDate) +
      `<div class="git-detail-row"><span class="git-detail-label">SHA</span><span class="git-detail-hash">${esc(data.sha)}</span></div>` +
      (parents.length
        ? `<div class="git-detail-row"><span class="git-detail-label">Parents</span>` + parents.map((p) => `<span class="git-detail-hash">${esc(p.slice(0, 8))}</span>`).join(" ") + `</div>`
        : "") +
      `<div class="git-detail-msg">` +
      `<div class="git-detail-title">${issueLinkify(data.subject || "")}</div>` +
      (data.body ? `<div class="git-detail-msg-body">${issueLinkify(data.body)}</div>` : "") +
      `</div>` +
      `<div class="git-detail-label" style="margin-bottom:4px">Files changed</div>` +
      (data.files && data.files.length
        ? data.files.map((f) => `<div class="git-detail-file"><span class="git-file-icon">${isImagePath(f) ? "🖼" : "📄"}</span><span>${esc(f)}</span></div>`).join("")
        : `<div class="git-diff-empty">no files</div>`);
    return wrap;
  }

  // ─── Modal dialog (replaces browser prompt/confirm for Electron compat) ──
  function showGitModal({ title, message, input, select, confirmLabel, danger }) {
    return new Promise((resolve) => {
      closeMenu();
      const backdrop = document.createElement("div");
      backdrop.className = "git-modal-backdrop";
      const box = document.createElement("div");
      box.className = "git-modal-box";

      const hdr = document.createElement("div");
      hdr.className = "git-modal-title";
      hdr.textContent = title;
      box.appendChild(hdr);

      if (message) {
        const m = document.createElement("div");
        m.className = "git-modal-msg";
        m.textContent = message;
        box.appendChild(m);
      }

      let inputEl = null;
      if (input) {
        inputEl = document.createElement("input");
        inputEl.className = "git-modal-input";
        inputEl.placeholder = input.placeholder || "";
        inputEl.value = input.value || "";
        box.appendChild(inputEl);
        setTimeout(() => inputEl.focus(), 60);
      } else if (select) {
        inputEl = document.createElement("select");
        inputEl.className = "git-modal-input";
        for (const opt of select.options || []) {
          const o = document.createElement("option");
          o.value = opt.value;
          o.textContent = opt.label ?? opt.value;
          if (opt.value === select.value) o.selected = true;
          inputEl.appendChild(o);
        }
        box.appendChild(inputEl);
        setTimeout(() => inputEl.focus(), 60);
      }

      const actions = document.createElement("div");
      actions.className = "git-modal-actions";
      const cancel = document.createElement("button");
      cancel.className = "git-modal-btn";
      cancel.textContent = "Cancel";
      cancel.onclick = () => { backdrop.remove(); resolve(input || select ? null : false); };
      const ok = document.createElement("button");
      ok.className = "git-modal-btn" + (danger ? " danger" : " primary");
      ok.textContent = confirmLabel || "OK";
      ok.onclick = () => { const v = inputEl ? inputEl.value : true; backdrop.remove(); resolve(v); };
      actions.appendChild(cancel);
      actions.appendChild(ok);

      box.addEventListener("keydown", (e) => {
        if (e.key === "Enter") ok.click();
        if (e.key === "Escape") cancel.click();
      });
      box.appendChild(actions);
      backdrop.appendChild(box);
      document.body.appendChild(backdrop);
      // Ensure keyboard input works without clicking first
      box.tabIndex = -1;
      box.focus();
      if (!inputEl) ok.focus(); // auto-focus OK on confirm-only dialogs

      backdrop.addEventListener("mousedown", (e) => {
        if (e.target === backdrop) cancel.click();
      });
    });
  }

  // ─── Context menus (right-click) ─────────────────────────────────────────
  function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }

  // Build and position a floating menu. `build(add, sep)` populates it.
  function showMenu(x, y, build) {
    closeMenu();
    menuEl = document.createElement("div");
    menuEl.className = "git-menu";
    const add = (label, fn, danger, disabled) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "git-menu-item" + (danger ? " danger" : "");
      b.textContent = label;
      b.disabled = !!disabled;
      b.onclick = () => { closeMenu(); fn(); };
      menuEl.appendChild(b);
    };
    const sep = () => { const d = document.createElement("div"); d.className = "git-menu-sep"; menuEl.appendChild(d); };
    build(add, sep);
    document.body.appendChild(menuEl);
    const rect = menuEl.getBoundingClientRect();
    menuEl.style.left = Math.min(x, window.innerWidth - rect.width - 8) + "px";
    menuEl.style.top = Math.min(y, window.innerHeight - rect.height - 8) + "px";
  }

  function copyRefName(ref) {
    navigator.clipboard.writeText(ref).catch(() => {});
    setStatus("copied " + ref);
  }

  // Right-click menu for a ref badge on a history row. The badge only carries the
  // ref name, so the branch list is fetched to decide whether that name is a
  // local branch (deletable), a remote-tracking branch (deletable on the remote),
  // or something else (e.g. a tag, where copying is the only safe action).
  async function showRefMenu(ref, isTag, x, y) {
    if (!ref) return;
    if (isTag) {
      showMenu(x, y, (add) => add("Copy tag name", () => copyRefName(ref)));
      return;
    }
    const cwd = selectedCwd(); if (!cwd) return;
    const { res, data } = await api("/git/branches", { cwd });
    if (!res.ok) { setStatus("load branches failed: " + (data.error || res.status), true); return; }
    const local = (data.branches || []).find((b) => b.name === ref);
    const remote = (data.remoteBranches || []).find((b) => b.name === ref);
    if (!local && !remote) {
      showMenu(x, y, (add) => add("Copy ref name", () => copyRefName(ref)));
      return;
    }
    showMenu(x, y, (add, sep) => {
      if (local) {
        const isCurrent = local.name === data.current;
        add(isCurrent ? `current branch “${ref}”` : `Delete branch “${ref}”…`,
          () => { if (!isCurrent) deleteLocalBranch(ref); }, true, isCurrent);
      } else {
        add(`Delete remote branch “${remote.name}”…`, () => deleteRemoteBranch(remote.name), true);
      }
      sep();
      add("Copy branch name", () => copyRefName(ref));
    });
  }

  // Right-click menu for a working-tree file row: navigate (Review / ignore)
  // plus the staging, discard and conflict actions.
  function showFileMenu(f, x, y) {
    showMenu(x, y, (add, sep) => {
      const staged = f.section === "staged";
      add("Open in Review diff", () => openInReview(f.path));
      add("Add to .gitignore", () => addToGitignore([f.path]));
      sep();
      if (staged) add("Unstage file", () => unstage([f.path]));
      else add("Stage file", () => stage([f.path]));
      if (f.section === "conflicted") add("Mark resolved", () => stage([f.path]));
      sep();
      if (f.section === "untracked") {
        add("Delete untracked file", () => discard([f.path], true), true);
      } else if (f.section === "unstaged") {
        add("Discard changes", () => discard([f.path], false), true);
      } else if (staged) {
        add("Unstage & discard changes", () => unstageThenDiscard([f.path]), true);
      }
    });
  }

  function showCommitMenu(c, x, y) {
    const sha = c.sha;
    const refs = (c.refs || "").split(",").map((s) => s.trim()).filter(Boolean);
    // Branch/tag refs pointing at this commit are the meaningful merge sources;
    // the checked-out branch and remote HEAD aliases can't be merged into
    // themselves, so they are left out.
    const mergeSources = refs
      .map((r) => (r.startsWith("HEAD ->") ? r.slice("HEAD ->".length).trim() : r.replace(/^tag:\s*/, "")))
      .filter((n) => n && n !== "HEAD" && n !== repo.branch && !n.endsWith("/HEAD"));
    showMenu(x, y, (add, sep) => {
    add("Checkout this commit", async () => {
      const ok = await showGitModal({ title: "Checkout Commit", message: "Checkout this commit as a detached HEAD?", confirmLabel: "Checkout" });
      if (ok) gitAction("checkout", sha);
    });
    add("Checkout branch…", async () => {
      const cwd = selectedCwd(); if (!cwd) return;
      const { res, data } = await api("/git/branches", { cwd });
      if (!res.ok) { setStatus("load branches failed: " + (data.error || res.status), true); return; }
      // Offer every branch except the one already checked out: local branches
      // switch directly, remote-tracking ones are checked out into a local
      // branch that tracks them (or reuse the existing local one).
      const localNames = (data.branches || []).map((b) => b.name).filter((n) => n && n !== data.current);
      const remoteNames = (data.remoteBranches || []).map((b) => b.name).filter(Boolean);
      const options = [
        ...localNames.map((name) => ({ value: "local:" + name, label: name })),
        ...remoteNames.map((name) => ({ value: "remote:" + name, label: name + "  (remote)" })),
      ];
      if (!options.length) { setStatus("no other branches to check out"); return; }
      const pick = await showGitModal({
        title: "Checkout Branch",
        select: { options, value: options[0].value },
        confirmLabel: "Checkout",
      });
      if (!pick) return;
      const idx = pick.indexOf(":");
      const kind = pick.slice(0, idx);
      const name = pick.slice(idx + 1);
      if (!name) return;
      if (kind === "remote") branchOp("checkout-remote", name);
      else branchOp("switch", name);
    });
    add("Create branch…", async () => {
      const n = await showGitModal({ title: "Create Branch", input: { placeholder: "New branch name…" }, confirmLabel: "Create" });
      if (n && n.trim()) gitAction("branch", sha, n.trim());
    });
    // Delete a local branch pointing at this commit. The branch list is fetched
    // because the decorations only carry ref names — abbreviated shas are what
    // tie a local branch to the row that was right-clicked. The checked-out
    // branch is never offered (git refuses to delete it).
    add("Delete branch…", async () => {
      const cwd = selectedCwd(); if (!cwd) return;
      const { res, data } = await api("/git/branches", { cwd });
      if (!res.ok) { setStatus("load branches failed: " + (data.error || res.status), true); return; }
      const local = data.branches || [];
      const atCommit = local.filter((b) => b.name && b.name !== data.current && sha.startsWith(b.sha));
      if (!atCommit.length) {
        const isCurrent = local.some((b) => b.name === data.current && sha.startsWith(b.sha));
        setStatus(isCurrent
          ? "the checked-out branch points at this commit — switch to another branch to delete it"
          : "no local branch points at this commit");
        return;
      }
      let name = atCommit[0].name;
      if (atCommit.length > 1) {
        const pick = await showGitModal({
          title: "Delete Branch",
          select: { options: atCommit.map((b) => ({ value: b.name, label: b.name })), value: name },
          confirmLabel: "Delete",
          danger: true,
        });
        if (!pick) return;
        name = pick;
      }
      await deleteLocalBranch(name);
    }, true);
    // The same commit may also carry remote-tracking refs; deleting one of those
    // is a push, so it gets its own item and a warning that it affects everyone.
    add("Delete remote branch…", async () => {
      const cwd = selectedCwd(); if (!cwd) return;
      const { res, data } = await api("/git/branches", { cwd });
      if (!res.ok) { setStatus("load branches failed: " + (data.error || res.status), true); return; }
      const atCommit = (data.remoteBranches || []).filter((b) => b.name && sha.startsWith(b.sha));
      if (!atCommit.length) { setStatus("no remote-tracking branch points at this commit"); return; }
      let name = atCommit[0].name;
      if (atCommit.length > 1) {
        const pick = await showGitModal({
          title: "Delete Remote Branch",
          select: { options: atCommit.map((b) => ({ value: b.name, label: b.name })), value: name },
          confirmLabel: "Delete",
          danger: true,
        });
        if (!pick) return;
        name = pick;
      }
      await deleteRemoteBranch(name);
    }, true);
    add("Create tag here…", async () => {
      const n = await showGitModal({ title: "Create Tag", input: { placeholder: "New tag name…" }, confirmLabel: "Create" });
      if (n && n.trim()) gitAction("tag", sha, n.trim());
    });
    // Merge the branch/tag at this commit into the checked-out branch. When the
    // row carries several refs the modal asks which one; a plain commit row
    // merges that exact commit.
    add(mergeSources.length === 1 ? `Merge ${mergeSources[0]} into current branch…` : "Merge into current branch…", async () => {
      let ref = sha;
      if (mergeSources.length === 1) {
        ref = mergeSources[0];
      } else if (mergeSources.length > 1) {
        const options = [...mergeSources, sha].map((v) => ({ value: v, label: v === sha ? `commit ${c.short}` : v }));
        const pick = await showGitModal({
          title: "Merge into current branch",
          select: { options, value: options[0].value },
          confirmLabel: "Merge",
        });
        if (!pick) return;
        ref = pick;
      }
      const source = ref === sha ? `commit ${c.short}` : `“${ref}”`;
      const target = repo.branch ? `“${repo.branch}”` : "the current branch";
      const ok = await showGitModal({
        title: "Merge",
        message: `Merge ${source} into ${target}?`,
        confirmLabel: "Merge",
      });
      if (ok) gitAction("merge", ref);
    });
    add("Cherry-pick this commit", async () => {
      const ok = await showGitModal({ title: "Cherry-pick", message: "Cherry-pick this commit?", confirmLabel: "Cherry-pick" });
      if (ok) gitAction("cherry-pick", sha);
    });
    add("Revert this commit", async () => {
      const ok = await showGitModal({ title: "Revert", message: "Revert this commit (creates a revert commit)?", confirmLabel: "Revert" });
      if (ok) gitAction("revert", sha);
    });
    add("Rebase current branch onto this commit", async () => {
      const ok = await showGitModal({ title: "Rebase", message: "Rebase the current branch onto this commit?", confirmLabel: "Rebase", danger: true });
      if (ok) gitAction("rebase", sha);
    }, true);
    sep();
    add("Reset current branch to here (mixed)", async () => {
      const ok = await showGitModal({ title: "Reset", message: "Reset the current branch to this commit (--mixed)? Uncommitted changes stay in the working tree.", confirmLabel: "Reset", danger: true });
      if (ok) gitAction("reset", sha);
    }, true);
    sep();
    add("Copy full hash", () => { navigator.clipboard.writeText(sha).catch(() => {}); setStatus("copied " + sha.slice(0, 8)); });
    sep();
    if (compareBase === sha) {
      add("✕ Clear diff selection", () => { compareBase = null; refreshCompareSelection(); });
    } else {
      add(compareBase ? `Compare ${compareBase.slice(0,8)} ↔ this commit` : "Select for diff", () => {
        compareBase = sha;
        refreshCompareSelection();
        setStatus("selected for diff — ⌘/Ctrl+click another commit, or right-click → Compare");
      });
    }
    add("Compare with working tree", async () => {
      compareBase = null;
      refreshCompareSelection();
      showCompareDiff(sha, "WORKTREE");
    });

    });
  }

  async function gitAction(action, sha, name) {
    const cwd = selectedCwd(); if (!cwd) return;
    setStatus(action + "…");
    const { res, data } = await api("/git/action", {}, { cwd, action, sha, name });
    if (!res.ok || !data.ok) {
      if (data.conflict) {
        // A conflict (rebase/cherry-pick) leaves the repo mid-operation; refresh
        // the Changes list to surface conflicted files, then keep the message.
        await loadStatus();
        setStatus(action + " conflict — resolve it in the terminal: " + (data.error || res.status), true);
      } else {
        setStatus(action + " failed: " + (data.error || res.status), true);
      }
      return;
    }
    // A merge reports whether it fast-forwarded, created a commit or had
    // nothing to do; surface git's first line so the result is visible without
    // opening the terminal. loadStatus() clears the status bar once it succeeds,
    // so the note is re-applied afterwards (a status error is left untouched).
    const mergeNote = action === "merge" ? (data.out || "").split("\n").map((s) => s.trim()).find(Boolean) || "" : "";
    const done = action + " ok" + (mergeNote ? " — " + mergeNote : "");
    setStatus(done);
    await loadStatus();
    if (!statusEl.textContent) setStatus(done);
  }

  async function loadBranches() {
    panes.branches.innerHTML = '<div class="empty-state">loading…</div>';
    const cwd = selectedCwd();
    if (!cwd) { panes.branches.innerHTML = '<div class="empty-state">no directory set</div>'; return; }
    const { res, data } = await api("/git/branches", { cwd });
    if (!res.ok) { panes.branches.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    const branches = data.branches || [];
    const remoteBranches = data.remoteBranches || [];
    panes.branches.innerHTML = "";
    const form = el('<div class="git-new-branch"></div>');
    const inp = document.createElement("input");
    inp.placeholder = "new branch name…";
    const create = listBtn("＋ create & switch", async () => { const n = inp.value.trim(); if (n) await branchOp("create", n); });
    form.appendChild(inp);
    form.appendChild(create);
    panes.branches.appendChild(form);

    // Local branches — the ones you can switch to directly.
    panes.branches.appendChild(el(`<div class="git-section-title">local <span class="git-count">${branches.length}</span></div>`));
    if (!branches.length) panes.branches.appendChild(el('<div class="git-diff-empty">no local branches</div>'));
    for (const br of branches) {
      const row = el('<div class="git-branch-item"></div>');
      if (br.name === data.current) row.classList.add("current");
      const nm = el('<span class="gb-name"></span>');
      nm.textContent = br.name;
      nm.title = br.name;
      const meta = el('<span class="gb-meta"></span>');
      meta.textContent = `${br.sha}${br.upstream ? " → " + br.upstream : ""} · ${br.date}`;
      row.appendChild(nm);
      row.appendChild(meta);
      row.appendChild(listBtn(br.name === data.current ? "✓" : "switch", () => branchOp("switch", br.name)));
      // A branch you are on cannot be deleted, so only the other rows get the
      // delete button (the server would refuse with git's own error).
      if (br.name !== data.current) {
        const del = listBtn("delete", () => branchOp("delete", br.name), true);
        del.title = `Delete branch ${br.name}`;
        row.appendChild(del);
      }
      panes.branches.appendChild(row);
    }

    // Remote-tracking branches — read-only until checked out; the button creates
    // (or reuses) the local branch that tracks the selected one.
    if (remoteBranches.length) {
      // upstream ref → local branch name, to flag already-tracked remotes.
      const tracked = new Map();
      for (const br of branches) if (br.upstream) tracked.set(br.upstream, br.name);
      panes.branches.appendChild(el(`<div class="git-section-title">remote <span class="git-count">${remoteBranches.length}</span></div>`));
      for (const br of remoteBranches) {
        const row = el('<div class="git-branch-item remote"></div>');
        const nm = el('<span class="gb-name"></span>');
        nm.textContent = br.name;
        nm.title = br.name;
        const local = tracked.get(br.name);
        const meta = el('<span class="gb-meta"></span>');
        meta.textContent = `${br.sha}${local ? " → " + local : ""} · ${br.date}`;
        row.appendChild(nm);
        row.appendChild(meta);
        row.appendChild(listBtn(local ? "✓ " + local : "checkout", () => branchOp("checkout-remote", br.name)));
        // Remote-tracking branches are deletable too — that is a push, so the
        // confirmation spells out that it affects everyone using the remote.
        if (br.remote && br.short) {
          const del = listBtn("delete", () => deleteRemoteBranch(br.name), true);
          del.title = `Delete remote branch ${br.name}`;
          row.appendChild(del);
        }
        panes.branches.appendChild(row);
      }
    }
  }

  async function loadRemotes() {
    panes.remotes.innerHTML = '<div class="empty-state">loading…</div>';
    const cwd = selectedCwd();
    if (!cwd) { panes.remotes.innerHTML = '<div class="empty-state">no directory set</div>'; return; }
    const { res, data } = await api("/git/remotes", { cwd });
    if (!res.ok) { panes.remotes.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    const remotes = data.remotes || [];
    panes.remotes.innerHTML = "";
    const form = el('<div class="git-remote-form"></div>');
    const nameInp = document.createElement("input");
    nameInp.placeholder = "name (origin)";
    const urlInp = document.createElement("input");
    urlInp.placeholder = "url (git@github.com:…)";
    urlInp.style.flex = "1";
    const addBtn = listBtn("＋ add", async () => { const n = nameInp.value.trim(); const u = urlInp.value.trim(); if (n && u) await remoteOp2("add", n, u); });
    form.appendChild(nameInp);
    form.appendChild(urlInp);
    form.appendChild(addBtn);
    panes.remotes.appendChild(form);
    if (!remotes.length) panes.remotes.appendChild(el('<div class="git-diff-empty">no remotes configured</div>'));
    for (const r of remotes) {
      const row = el('<div class="git-remote-item"><span class="gr-name"></span><span class="gr-url"></span></div>');
      row.querySelector(".gr-name").textContent = r.name;
      const u = r.fetch || r.push;
      row.querySelector(".gr-url").textContent = u;
      row.querySelector(".gr-url").title = u;
      row.appendChild(listBtn("remove", () => remoteOp2("remove", r.name), true));
      panes.remotes.appendChild(row);
    }
  }

  async function submoduleOp(action, path, url) {
    const cwd = selectedCwd(); if (!cwd) return;
    if (action === "remove" && !confirm(`Remove submodule '${path}'?\n\nThis deinitializes and removes it from the working tree.`)) return;
    setStatus("submodule " + action + "…");
    const body = { cwd, action, path };
    if (url) body.url = url;
    const { res, data } = await api("/git/submodule", {}, body);
    if (!res.ok || !data.ok) { setStatus("submodule " + action + " failed: " + (data.error || res.status), true); return; }
    setStatus("submodule " + action + " ok");
    await loadStatus();
    loadSubmodules();
  }

  async function loadSubmodules() {
    panes.submodules.innerHTML = '<div class="empty-state">loading…</div>';
    const cwd = selectedCwd();
    if (!cwd) { panes.submodules.innerHTML = '<div class="empty-state">no directory set</div>'; return; }
    const { res, data } = await api("/git/submodules", { cwd });
    if (!res.ok) { panes.submodules.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    const items = data.items || [];
    panes.submodules.innerHTML = "";

    // Add submodule form
    const form = el('<div class="git-remote-form"></div>');
    const urlInp = document.createElement("input");
    urlInp.placeholder = "URL (git@github.com:…)";
    urlInp.style.flex = "1";
    const pathInp = document.createElement("input");
    pathInp.placeholder = "path (lib/foo)";
    const addBtn = listBtn("＋ add", async () => {
      const u = urlInp.value.trim();
      const p = pathInp.value.trim();
      if (u && p) await submoduleOp("add", p, u);
    });
    form.appendChild(urlInp);
    form.appendChild(pathInp);
    form.appendChild(addBtn);
    panes.submodules.appendChild(form);

    // Bulk actions
    if (items.length) {
      const bulk = el('<div class="git-submodule-bulk"></div>');
      bulk.appendChild(listBtn("Init all", () => submoduleOp("init", "")));
      bulk.appendChild(listBtn("Update all", () => submoduleOp("update", "")));
      bulk.appendChild(listBtn("Sync all", () => submoduleOp("sync", "")));
      panes.submodules.appendChild(bulk);
    }

    if (!items.length) {
      panes.submodules.appendChild(el('<div class="git-diff-empty">no submodules configured</div>'));
      return;
    }

    const STATUS_LABELS = { ok: "✓", uninitialized: "—", dirty: "±", "merge-conflict": "✕" };
    for (const sm of items) {
      const row = el(`<div class="git-branch-item submodule-item">
        <span class="gsm-status ${sm.status}" title="${esc(sm.status)}">${STATUS_LABELS[sm.status] || "?"}</span>
        <span class="gb-name" title="${esc(sm.url)}">${esc(sm.path)}</span>
        <span class="gb-meta">${sm.sha ? esc(sm.sha.slice(0, 8)) : ""} ${sm.ref ? esc(sm.ref) : ""}</span>
      </div>`);
      if (sm.status === "uninitialized") {
        row.appendChild(listBtn("init", () => submoduleOp("init", sm.path)));
        row.appendChild(listBtn("update", () => submoduleOp("update", sm.path)));
      } else {
        row.appendChild(listBtn("update", () => submoduleOp("update", sm.path)));
        row.appendChild(listBtn("deinit", () => submoduleOp("deinit", sm.path)));
      }
      row.appendChild(listBtn("sync", () => submoduleOp("sync", sm.path)));
      row.appendChild(listBtn("remove", () => submoduleOp("remove", sm.path), true));
      panes.submodules.appendChild(row);
    }
  }

  async function loadStashes() {
    panes.stashes.innerHTML = '<div class="empty-state">loading…</div>';
    const cwd = selectedCwd();
    if (!cwd) { panes.stashes.innerHTML = '<div class="empty-state">no directory set</div>'; return; }
    const { res, data } = await api("/git/stash", { cwd });
    if (!res.ok) { panes.stashes.innerHTML = `<div class="git-diff-empty">error: ${esc(data.error || res.status)}</div>`; return; }
    const items = data.items || [];
    panes.stashes.innerHTML = "";
    const form = el('<div class="git-new-branch"></div>');
    const inp = document.createElement("input");
    inp.placeholder = "stash message…";
    const push = listBtn("＋ stash", async () => { await stashOp("push", "", inp.value.trim()); });
    form.appendChild(inp);
    form.appendChild(push);
    panes.stashes.appendChild(form);
    if (!items.length) panes.stashes.appendChild(el('<div class="git-diff-empty">no stashes</div>'));
    for (const it of items) {
      const row = el('<div class="git-branch-item"><span class="gb-name"></span><span class="gb-meta"></span></div>');
      row.querySelector(".gb-name").textContent = it.ref;
      row.querySelector(".gb-meta").textContent = `${it.subject} · ${fmtRel(it.date)}`;
      row.appendChild(listBtn("pop", () => stashOp("pop", it.ref)));
      row.appendChild(listBtn("drop", () => stashOp("drop", it.ref), true));
      panes.stashes.appendChild(row);
    }
  }

  // ─── Main status load ─────────────────────────────────────────────────────
  async function loadStatus() {
    const cwd = selectedCwd();
    refreshCwd();
    if (!cwd) {
      branchChip.textContent = "…";
      syncEl.innerHTML = "";
      renderFiles([]);
      diffHeader.innerHTML = "";
      diffBody.innerHTML = '<div class="empty-state"><span class="icon">⛓</span>no working directory set — choose one in the Terminal pane</div>';
      setStatus("");
      return;
    }
    setStatus("scanning…");
    const { res, data } = await api("/git/status", { cwd });
    if (!res.ok) { setStatus(data.error || res.status, true); return; }
    if (!data.git) {
      branchChip.textContent = "not a repo";
      branchChip.classList.add("detached");
      syncEl.innerHTML = "";
      renderFiles([]);
      diffHeader.innerHTML = "";
      diffBody.innerHTML = '<div class="empty-state"><span class="icon">⛓</span>not a git repository</div>';
      setStatus("");
      return;
    }
    repo = data;
    branchChip.textContent = data.detached ? ("detached · " + (data.head || "")) : (data.branch || "detached");
    branchChip.classList.toggle("detached", !!data.detached);
    if (data.upstream) syncEl.innerHTML = `<span class="ahead">↑${data.ahead}</span> <span class="behind">↓${data.behind}</span>`;
    else if (data.detached) syncEl.innerHTML = "";
    else syncEl.textContent = "no upstream";
    renderFiles(data.files || []);
    setStatus("");
    // A cross-view request lands on the file's Changes diff, not on whichever
    // tab happened to be open last.
    if (pendingSelect) {
      const wanted = pendingSelect;
      pendingSelect = "";
      const f = (data.files || []).find((x) => x.path === wanted);
      if (f) { selectFile(f.path, f.section); return; }
      setStatus(`${wanted} is not modified`);
    }
    if (activeTab === "history") loadHistory();
    else if (activeTab === "branches") loadBranches();
    else if (activeTab === "stashes") loadStashes();
    else if (activeTab === "remotes") loadRemotes();
    else if (activeTab === "submodules") loadSubmodules();
    else {
      const files = data.files || [];
      const stillThere = selected.path && files.some((f) => f.path === selected.path && f.section === selected.section);
      if (stillThere) openDiff(selected.path, selected.cached, selected.section);
      else if (files.length) selectFile(files[0].path, files[0].section);
      else {
        diffHeader.innerHTML = "";
        diffBody.innerHTML = '<div class="empty-state"><span class="icon">✓</span>working tree clean</div>';
      }
    }
  }

  // ─── Wiring ───────────────────────────────────────────────────────────────
  btnRefresh.onclick = loadStatus;
  btnCommit.onclick = commit;
  if (btnGenMsg) btnGenMsg.onclick = generateMessage;
  btnStageAll.onclick = () => stage(null, true);
  btnUnstageAll.onclick = () => {
    const staged = repo.files.filter((f) => f.section === "staged").map((f) => f.path);
    if (staged.length) unstage(staged);
    else setStatus("nothing staged");
  };
  btnPush.onclick = () => remoteOp("push");
  btnPull.onclick = () => remoteOp("pull");
  btnFetch.onclick = () => remoteOp("fetch");
  commitMsg.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commit(); });
  document.querySelectorAll(".git-tab").forEach((t) => { t.onclick = () => setTab(t.dataset.tab); });
  document.querySelectorAll(".git-detail-tab").forEach((t) => { t.onclick = () => setDetailTab(t.dataset.dtab); });
  document.addEventListener("mousedown", (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (fullscreen) exitFullscreen(); else if (changesFs) exitChangesFullscreen(); else closeMenu(); } });
  window.addEventListener("blur", closeMenu);

  // ─── Resizable working-directory sidebar ────────────────────────────────
  (function initGitSideResizer() {
    const side = document.querySelector(".git-side");
    const resizer = document.getElementById("git-side-resizer");
    if (!side || !resizer) return;

    const MIN = 160, MAX = 640, KEY = "scope-git-side-width";

    function setWidth(w) { side.style.width = Math.round(w) + "px"; }
    try {
      const saved = parseInt(localStorage.getItem(KEY), 10);
      if (saved >= MIN && saved <= MAX) setWidth(saved);
    } catch {}

    resizer.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = side.getBoundingClientRect().width;
      resizer.classList.add("dragging");
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMove = (ev) => {
        setWidth(Math.min(MAX, Math.max(MIN, startW + (ev.clientX - startX))));
      };
      const onUp = () => {
        resizer.classList.remove("dragging");
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        try { localStorage.setItem(KEY, Math.round(side.getBoundingClientRect().width)); } catch {}
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  })();

  // ─── Resizable commit box (drag the handle above it) ────────────────────
  (function initGitCommitResizer() {
    const bar = document.querySelector(".git-commitbar");
    const resizer = document.getElementById("git-commit-resizer");
    if (!bar || !resizer) return;

    const MIN = 72, KEY = "scope-git-commit-height";
    let desired = null; // preferred bar height in px (kept unclamped)

    const maxHeight = () => Math.max(MIN, Math.round(window.innerHeight * 0.75));

    function render() {
      if (desired == null) {
        bar.style.height = "";
        resizer.removeAttribute("aria-valuenow");
        return;
      }
      const shown = Math.min(maxHeight(), Math.max(MIN, desired));
      bar.style.height = shown + "px";
      resizer.setAttribute("aria-valuemin", String(MIN));
      resizer.setAttribute("aria-valuemax", String(maxHeight()));
      resizer.setAttribute("aria-valuenow", String(shown));
    }

    function set(h, persist) {
      desired = Math.max(MIN, Math.round(h));
      render();
      if (persist) { try { localStorage.setItem(KEY, desired); } catch {} }
    }

    function reset() {
      desired = null;
      render();
      try { localStorage.removeItem(KEY); } catch {}
    }

    try {
      const saved = parseInt(localStorage.getItem(KEY), 10);
      if (saved >= MIN) { desired = saved; render(); }
    } catch {}

    resizer.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = desired ?? bar.getBoundingClientRect().height;
      resizer.classList.add("dragging");
      document.body.style.userSelect = "none";
      document.body.style.cursor = "row-resize";

      const onMove = (ev) => set(startH + (startY - ev.clientY), false);
      const onUp = () => {
        resizer.classList.remove("dragging");
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        if (desired != null) { try { localStorage.setItem(KEY, Math.round(bar.getBoundingClientRect().height)); } catch {} }
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    resizer.addEventListener("dblclick", reset);

    resizer.addEventListener("keydown", (e) => {
      const cur = desired ?? bar.getBoundingClientRect().height;
      const step = e.shiftKey ? 40 : 12;
      if (e.key === "ArrowUp") { e.preventDefault(); set(cur + step, true); }
      else if (e.key === "ArrowDown") { e.preventDefault(); set(cur - step, true); }
      else if (e.key === "Home" || e.key === "Delete") { e.preventDefault(); reset(); }
    });

    // Keep the box visible when the viewport shrinks (intent preserved).
    window.addEventListener("resize", () => { if (desired != null) render(); });
  })();

  /** Cross-view navigation: show one file's changes in the Git view. */
  window.SCOPE.openGitFile = function (path) {
    if (!path) return;
    pendingSelect = path;
    if (window.__SCOPE_STATE?.view !== "git") window.setView?.("git");
    else loadStatus();
  };

  window.__gitOnView = async function () {
    refreshCwd();
    // The host calls this hook without awaiting it, so neither half may reject.
    try { await loadStatus(); } catch { /* keep going: adoption still matters */ }
    try { await adoptCommitJob(); } catch { /* the view stays usable regardless */ }
  };
  window.__gitOnHide = function () { stopGenPoll(); };
  window.__gitOnSessions = function () {
    refreshCwd();
    const cwd = selectedCwd();
    if (cwd && cwd !== lastCwd) { lastCwd = cwd; loadStatus(); }
  };

  // Hooks bound — this script is parsed after app.js, so the boot setView() could
  // not deliver the first show (a deep link, or the Chat nav's full reload would
  // otherwise never adopt a draft started before the reload). See plugins.js
  // `ready`.
  window.SCOPE.Plugins?.ready?.("git");
})();
