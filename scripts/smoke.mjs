// Comprehensive end-to-end smoke test for Triage Tree.
// Spins up an isolated fake T3 server, real TriageTree FastAPI/SivKit backend
// (serving built SPA), and headless Chromium driven via CDP over WebSocket.
// Touches zero user data (~/triage_tree_data, ~/.t3, ~/.config) or desktop apps.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const pythonBin =
  process.env.TRIAGE_SMOKE_PYTHON ??
  "/sync/projects/misli/dev_venv/bin/python";
const chromiumBin =
  process.env.TRIAGE_SMOKE_CHROMIUM ?? "/usr/bin/chromium";

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function waitFor(fn, label, timeout = 20000, interval = 120) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

function spawnManaged(executable, args, options = {}) {
  const child = spawn(executable, args, {
    ...options,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout = (stdout + chunk).slice(-256 * 1024);
  });
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-256 * 1024);
  });
  const exited = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    }
    const done = await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    if (!done && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
      await exited;
    }
  }
  return {
    child,
    exited,
    stop,
    logs: () => ({ stdout, stderr }),
  };
}

async function connectCdp(wsUrl) {
  const socket = new WebSocket(wsUrl);
  const pending = new Map();
  const pageErrors = [];
  const consoleErrors = [];
  let id = 0;

  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params?.exceptionDetails;
      const text =
        d?.exception?.description || d?.text || JSON.stringify(msg.params);
      pageErrors.push(text);
    } else if (
      msg.method === "Runtime.consoleAPICalled" &&
      msg.params?.type === "error"
    ) {
      const args = (msg.params.args || []).map(
        (a) => a.value ?? a.description ?? a.type
      );
      consoleErrors.push(args.join(" "));
    }
  });

  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const cur = ++id;
      const timer = setTimeout(() => {
        pending.delete(cur);
        reject(new Error(`CDP timeout: ${method}`));
      }, 10000);
      pending.set(cur, { method, resolve, reject, timer });
      socket.send(JSON.stringify({ id: cur, method, params }));
    });
  }

  await call("Runtime.enable");
  await call("Page.enable");
  await call("DOM.enable");

  async function evaluate(expression) {
    const res = await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "Evaluation failed"
      );
    }
    return res.result.value;
  }

  async function boxCenter(selector) {
    const rect = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "nearest" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, left: r.left, top: r.top };
    })()`);
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      throw new Error(`Element not visible for selector: ${selector}`);
    }
    return rect;
  }

  async function mouseClick(x, y, { button = "left", clickCount = 1, modifiers = 0 } = {}) {
    const buttons = button === "right" ? 2 : 1;
    await call("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      modifiers,
    });
    for (let n = 1; n <= clickCount; n++) {
      await call("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button,
        buttons,
        clickCount: n,
        modifiers,
      });
      await call("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button,
        buttons: 0,
        clickCount: n,
        modifiers,
      });
    }
  }

  async function click(selector, opts = {}) {
    const r = await boxCenter(selector);
    await mouseClick(r.x, r.y, opts);
  }

  async function dblclick(selector) {
    const r = await boxCenter(selector);
    await mouseClick(r.x, r.y, { clickCount: 2 });
  }

  async function rightClick(selector) {
    const r = await boxCenter(selector);
    await mouseClick(r.x, r.y, { button: "right", clickCount: 1 });
  }

  async function press(key, { ctrl = false, shift = false, alt = false, code, keyCode } = {}) {
    const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (shift ? 8 : 0);
    const special = {
      Enter: { code: "Enter", keyCode: 13, text: "\r" },
      Escape: { code: "Escape", keyCode: 27 },
      Backspace: { code: "Backspace", keyCode: 8 },
      Delete: { code: "Delete", keyCode: 46 },
      ArrowDown: { code: "ArrowDown", keyCode: 40 },
      ArrowUp: { code: "ArrowUp", keyCode: 38 },
      ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
      ArrowRight: { code: "ArrowRight", keyCode: 39 },
      " ": { code: "Space", keyCode: 32, text: " " },
    };
    const spec = special[key] || {};
    const resolvedCode =
      code ||
      spec.code ||
      (/^[a-zA-Z]$/.test(key)
        ? `Key${key.toUpperCase()}`
        : /^[0-9]$/.test(key)
          ? `Digit${key}`
          : key);
    const resolvedKeyCode =
      keyCode ||
      spec.keyCode ||
      (/^[a-zA-Z0-9]$/.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
    const text =
      ctrl || alt
        ? undefined
        : spec.text !== undefined
          ? spec.text
          : key.length === 1
            ? key
            : undefined;

    await call("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      key,
      code: resolvedCode,
      windowsVirtualKeyCode: resolvedKeyCode,
      nativeVirtualKeyCode: resolvedKeyCode,
      modifiers,
      ...(text ? { text, unmodifiedText: text } : {}),
    });
    await call("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code: resolvedCode,
      windowsVirtualKeyCode: resolvedKeyCode,
      nativeVirtualKeyCode: resolvedKeyCode,
      modifiers,
    });
  }

  async function type(text) {
    await call("Input.insertText", { text });
  }

  // Deterministic HTML5 Drag-and-Drop helper with real DataTransfer + coordinates.
  async function dragAndDrop(sourceSelector, targetSelector, { yFraction = 0.5, ctrlKey = false } = {}) {
    const ok = await evaluate(`(async () => {
      const src = document.querySelector(${JSON.stringify(sourceSelector)});
      const dst = document.querySelector(${JSON.stringify(targetSelector)});
      if (!src || !dst) return { ok: false, reason: !src ? "missing source" : "missing target" };
      const dt = new DataTransfer();
      const sRect = src.getBoundingClientRect();
      const dRect = dst.getBoundingClientRect();
      const targetY = dRect.top + dRect.height * ${Number(yFraction)};
      const targetX = dRect.left + dRect.width / 2;
      src.dispatchEvent(new DragEvent("dragstart", {
        bubbles: true, cancelable: true, dataTransfer: dt,
        clientX: sRect.left + sRect.width / 2, clientY: sRect.top + sRect.height / 2, ctrlKey: ${Boolean(ctrlKey)}
      }));
      await new Promise((r) => requestAnimationFrame(r));
      dst.dispatchEvent(new DragEvent("dragenter", {
        bubbles: true, cancelable: true, dataTransfer: dt, clientX: targetX, clientY: targetY, ctrlKey: ${Boolean(ctrlKey)}
      }));
      dst.dispatchEvent(new DragEvent("dragover", {
        bubbles: true, cancelable: true, dataTransfer: dt, clientX: targetX, clientY: targetY, ctrlKey: ${Boolean(ctrlKey)}
      }));
      // Flush React dropState update before firing drop
      await new Promise((r) => setTimeout(r, 40));
      dst.dispatchEvent(new DragEvent("dragover", {
        bubbles: true, cancelable: true, dataTransfer: dt, clientX: targetX, clientY: targetY, ctrlKey: ${Boolean(ctrlKey)}
      }));
      await new Promise((r) => setTimeout(r, 20));
      dst.dispatchEvent(new DragEvent("drop", {
        bubbles: true, cancelable: true, dataTransfer: dt, clientX: targetX, clientY: targetY, ctrlKey: ${Boolean(ctrlKey)}
      }));
      src.dispatchEvent(new DragEvent("dragend", {
        bubbles: true, cancelable: true, dataTransfer: dt, clientX: targetX, clientY: targetY, ctrlKey: ${Boolean(ctrlKey)}
      }));
      return { ok: true };
    })()`);
    if (!ok.ok) throw new Error(`dragAndDrop(${sourceSelector} -> ${targetSelector}): ${ok.reason}`);
  }

  async function navigate(url) {
    await call("Page.navigate", { url });
  }

  return {
    call,
    evaluate,
    boxCenter,
    mouseClick,
    click,
    dblclick,
    rightClick,
    press,
    type,
    dragAndDrop,
    navigate,
    pageErrors,
    consoleErrors,
    close: () => socket.close(),
  };
}

async function mcpCall(baseUrl, name, args = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 100000),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200, `MCP HTTP status for ${name}`);
  const payload = await res.json();
  assert.equal(payload.result?.isError, false, `MCP error for ${name}: ${JSON.stringify(payload)}`);
  return JSON.parse(payload.result.content[0].text);
}

async function run() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "triage-tree-smoke-"));
  const dataDir = path.join(tmpDir, "data");
  const t3Home = path.join(tmpDir, "t3home");
  const chromeProfile = path.join(tmpDir, "chrome-profile");
  const opensLog = path.join(tmpDir, "desktop-opens.jsonl");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(t3Home, { recursive: true });

  const t3Port = await freePort();
  const ttPort = await freePort();
  const cdpPort = await freePort();
  const baseUrl = `http://127.0.0.1:${ttPort}`;
  const fakeT3Url = `http://127.0.0.1:${t3Port}`;

  const isolatedEnv = {
    ...process.env,
    T3CODE_HOME: t3Home,
    XDG_CONFIG_HOME: path.join(tmpDir, "xdg-config"),
    TRIAGE_TREE_DATA_DIR: dataDir,
  };

  let t3Proc = null;
  let serverProc = null;
  let chromeProc = null;
  let page = null;

  const startTriageServer = async () => {
    serverProc = spawnManaged(
      pythonBin,
      [
        path.join(projectRoot, "scripts", "smoke_harness.py"),
        "--role",
        "server",
        "--port",
        String(ttPort),
        "--data-dir",
        dataDir,
        "--t3-port",
        String(t3Port),
        "--t3-home",
        t3Home,
        "--opens-log",
        opensLog,
      ],
      { cwd: projectRoot, env: isolatedEnv }
    );
    await waitFor(async () => {
      const r = await fetch(`${baseUrl}/api/tree`).catch(() => null);
      return r?.ok;
    }, "TriageTree HTTP server ready");
  };

  const step = (name) => console.log(`CHECK ${name}`);
  const apiJson = async (path, init = {}) => {
    const r = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init.headers || {}) },
    });
    if (!r.ok) throw new Error(`${path} failed: HTTP ${r.status} ${await r.text()}`);
    return r.json();
  };

  try {
    // 0. Start fake T3 server, real TriageTree server, and headless Chromium
    t3Proc = spawnManaged(
      pythonBin,
      [
        path.join(projectRoot, "scripts", "smoke_harness.py"),
        "--role",
        "t3",
        "--port",
        String(t3Port),
        "--t3-home",
        t3Home,
      ],
      { cwd: projectRoot, env: isolatedEnv }
    );
    await waitFor(async () => {
      const r = await fetch(`${fakeT3Url}/__fake_t3__/health`).catch(() => null);
      return r?.ok;
    }, "Fake T3 server ready");

    await startTriageServer();

    await waitFor(async () => {
      const st = await fetch(`${baseUrl}/api/t3/status`).then((r) => r.json());
      const agents = await fetch(`${baseUrl}/api/agents`).then((r) => r.json());
      return (
        st.connected &&
        agents.some((a) => a.id === "th-smoke-1" && a.parent_id === "__buffer_root__") &&
        agents.some((a) => a.id === "th-smoke-2" && a.parent_id === "__buffer_root__")
      );
    }, "T3Bridge connected and auto-added active agents to Buffer");

    chromeProc = spawnManaged(
      chromiumBin,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        `--user-data-dir=${chromeProfile}`,
        `--remote-debugging-port=${cdpPort}`,
        "--window-size=1440,900",
        baseUrl,
      ],
      { env: isolatedEnv }
    );

    const target = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).catch(() => null);
      if (!r?.ok) return null;
      const list = await r.json();
      return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && t.url.startsWith(baseUrl));
    }, "Chromium page target");

    page = await connectCdp(target.webSocketDebuggerUrl);

    // 1. App boot & live WS + T3 auto-added Buffer agents (2 active, excluding hidden subagent; no pull button)
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.conn-dot.online')) &&
           Boolean(document.querySelector('.tree-header-icon')) &&
           Boolean(document.querySelector('link[rel="icon"][href="/favicon.svg"]')) &&
           !document.querySelector('.buf-t3-pull-btn') &&
           Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-1"]')) &&
           Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-2"]')) &&
           !document.querySelector('.buffer-list [data-buffer-entity-id="thread:delegated-task:sub-smoke"]')`
        ),
      "app connected with tree icon, no import button, and 2 auto-added Buffer T3 agents"
    );
    for (const [iconPath, mimePrefix] of [
      ["/favicon.svg", "image/svg+xml"],
      ["/favicon.ico", "image/"],
      ["/manifest.webmanifest", "application/manifest+json"],
    ]) {
      const iconRes = await fetch(`${baseUrl}${iconPath}`);
      assert(
        iconRes.ok && (iconRes.headers.get("content-type") || "").includes(mimePrefix),
        `Expected ${iconPath} (${mimePrefix}), got ${iconRes.status} ${iconRes.headers.get("content-type")}`
      );
    }
    step("1. Boot, SivKit WS sync, app icon assets, and auto-added Buffer chats (no import button; subagent filtered)");

    // 2. Tree creation, DetailPane Project binding (T3 workspace), child creation via N, inline rename, Esc cancel, Undo/Redo
    await page.click(".tree-add-input");
    await page.type("Smoke Project");
    await page.press("Enter");
    const projectId = await waitFor(
      () =>
        page.evaluate(`(() => {
          const row = [...document.querySelectorAll('#treePane .row')].find(
            (r) => r.querySelector('.row-title')?.textContent === 'Smoke Project'
          );
          return row?.getAttribute('data-id') || null;
        })()`),
      "Smoke Project row"
    );

    // Open DetailPane via double-click, convert to Project, bind T3 workspace proj-smoke-1, add description & metadata, save with Ctrl+S
    await page.dblclick(`#treePane .row[data-id="${projectId}"] .row-main`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.detail-pane'))`), "DetailPane opened");
    await page.evaluate(`(() => {
      const chip = [...document.querySelectorAll('.detail-pane .ctx-chip')].find((b) => b.textContent.trim() === 'Project');
      if (!chip) throw new Error('Project chip missing');
      chip.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.detail-pane [data-detail-field="t3-workspace"]')) &&
           Boolean(document.querySelector('.detail-pane [data-detail-field="git-repo"]'))`
        ),
      "T3 Workspace & Git Repo selectors"
    );
    // Verify legacy custom-path input / Bind / Clear / refresh controls are removed
    assert.equal(
      await page.evaluate(
        `Boolean(document.querySelector('.detail-wt-repo-block')) ||
         [...document.querySelectorAll('.detail-pane button')].some((b) => b.textContent.trim() === 'Bind')`
      ),
      false,
      "Legacy custom-path repo block and Bind button should be removed"
    );
    await page.evaluate(`(() => {
      const sel = document.querySelector('.detail-pane [data-detail-field="t3-workspace"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'proj-smoke-1');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const repoSel = document.querySelector('.detail-pane [data-detail-field="git-repo"]');
      setter.call(repoSel, '/tmp/smoke-misli');
      repoSel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    // Save-only check: selecting Git Repo must NOT persist ProjectWorkspace before Ctrl+S
    const beforeSaveTree = await fetch(`${baseUrl}/api/tree`).then((r) => r.json());
    assert.equal(
      beforeSaveTree.nodes[0]?.type_name,
      "Note",
      "Unsaved Project & Git Repo edits must not persist before Save"
    );
    await page.click("#detailNotes");
    await page.type("Top-level smoke project description");
    await page.click('.detail-meta-add input[placeholder*="key"]');
    await page.type("repo");
    await page.click('.detail-meta-add input[placeholder="value"]');
    await page.type("triage-tree");
    await page.press("s", { ctrl: true });
    await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "DetailPane saved & closed via Ctrl+S");

    // Verify project binding + Git Repo synced over SivKit WS to server
    const treeSnap1 = await waitFor(async () => {
      const snap = await fetch(`${baseUrl}/api/tree`).then((r) => r.json());
      return snap.nodes[0]?.type_name === "Folder" ? snap : null;
    }, "Smoke Project Folder synced to server");
    assert.equal(treeSnap1.nodes[0].t3_project_id, "proj-smoke-1");
    assert.equal(treeSnap1.nodes[0].metadata.repo, "triage-tree");
    const wtSnap1 = await waitFor(async () => {
      const data = await fetch(`${baseUrl}/api/projects/${projectId}/worktrees`).then((r) => r.json());
      return data.worktrees?.some((s) => s.worktree_path === "/tmp/smoke-misli") ? data : null;
    }, "ProjectWorkspace repo_path synced on Save");
    assert.equal(wtSnap1.worktrees[0].worktree_path, "/tmp/smoke-misli");

    // Reopen DetailPane, clear Git Repo back to None via Save, and verify worktree resets to virtual main
    await page.dblclick(`#treePane .row[data-id="${projectId}"]`);
    await waitFor(
      () => page.evaluate(`document.querySelector('.detail-pane [data-detail-field="git-repo"]')?.value === '/tmp/smoke-misli'`),
      "DetailPane reopened with saved Git Repo"
    );
    await page.evaluate(`(() => {
      const repoSel = document.querySelector('.detail-pane [data-detail-field="git-repo"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(repoSel, '');
      repoSel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.press("s", { ctrl: true });
    await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "DetailPane saved cleared Git Repo");
    await waitFor(async () => {
      const data = await fetch(`${baseUrl}/api/projects/${projectId}/worktrees`).then((r) => r.json());
      return Array.isArray(data.worktrees) && data.worktrees.length === 0 ? data : null;
    }, "ProjectWorkspace & WorktreeSlots cleared on Save");
    assert.equal(
      await page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${projectId}"] .project-wt-badge'))`),
      false,
      "Unbound Project must not display any worktree badge"
    );

    const selectTreeRow = async (id) => {
      const alreadySole = await page.evaluate(`(() => {
        const sel = document.querySelectorAll('#treePane .row.selected');
        return sel.length === 1 && sel[0].getAttribute('data-id') === ${JSON.stringify(id)};
      })()`);
      if (!alreadySole) {
        await page.click(`#treePane .row[data-id="${id}"] .row-main`);
      } else {
        await page.evaluate(`document.getElementById('treePane')?.focus({ preventScroll: true })`);
      }
    };

    // 3. Auto-add live new T3 chat to Buffer (even when a Project bound to the same t3_project_id
    //    is present and selected — Bug fciit8e0 regression), plus dismiss + undo/redo!
    await selectTreeRow(projectId);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${projectId}"]')?.classList.contains('selected')`),
      "Smoke Project selected"
    );
    const liveNewRes = await fetch(`${fakeT3Url}/__fake_t3__/thread-update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "th-smoke-live",
        projectId: "proj-smoke-1",
        title: "Gamma Live Agent",
        status: "running",
      }),
    });
    assert(liveNewRes.ok, "Fake T3 thread-update succeeded for th-smoke-live");
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-live"]')) &&
           Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-1"]')) &&
           Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-2"]'))`
        ),
      "live new chat auto-added to Buffer"
    );
    const folderLobbyAfterAutoAdd = await page.evaluate(
      `document.querySelectorAll('#treePane .row[data-id="${projectId}"] .project-lobby-agents .agent-pill').length`
    );
    assert.equal(folderLobbyAfterAutoAdd, 0, "Auto-added chats must NOT land in bound/selected folder lobby (fciit8e0)");

    // Dismiss th-smoke-live from Buffer -> stays dismissed even on subsequent T3 updates; Undo/Redo restores & re-dismisses
    await page.evaluate(`(() => {
      const btn = document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-live"] button[title*="Dismiss from buffer"]');
      if (!btn) throw new Error('Dismiss button missing on th-smoke-live');
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-live"]')`),
      "th-smoke-live dismissed from Buffer"
    );
    await fetch(`${fakeT3Url}/__fake_t3__/thread-update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "th-smoke-live",
        projectId: "proj-smoke-1",
        title: "Gamma Live Agent Updated",
        status: "completed",
      }),
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
      await page.evaluate(`Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-live"]'))`),
      false,
      "Dismissed chat must stay out of Buffer on subsequent T3 updates"
    );
    await page.press("z", { ctrl: true });
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-live"]'))`),
      "undo dismiss restored th-smoke-live to Buffer"
    );
    await page.press("z", { ctrl: true, shift: true });
    await waitFor(
      () => page.evaluate(`!document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-live"]')`),
      "redo dismiss removed th-smoke-live from Buffer again"
    );
    step("2-3. Project creation, DetailPane Ctrl+S save, live auto-add to Buffer (fciit8e0) & dismiss undo/redo");

    // 4. Child creation via N, empty Escape cancellation, inline rename + undo/redo
    const createChildUnderProject = async (title) => {
      await selectTreeRow(projectId);
      await page.press("n");
      await waitFor(() => page.evaluate(`Boolean(document.querySelector('#treePane input.inline-input'))`), "inline input");
      await page.type(title);
      await page.press("Enter");
      return waitFor(
        () =>
          page.evaluate(`(() => {
            const row = [...document.querySelectorAll('#treePane .row.depth-1')].find(
              (r) => r.querySelector('.row-title')?.textContent === ${JSON.stringify(title)}
            );
            return row?.getAttribute('data-id') || null;
          })()`),
        `child row "${title}"`
      );
    };

    const taskA = await createChildUnderProject("Build smoke runner");
    const taskB = await createChildUnderProject("Polish priority queue");
    const taskC = await createChildUnderProject("Write release notes");

    // With DetailPane open on Smoke Project, creating a child via Cyrillic KeyN moves DetailPane
    // immediately to the newly created child; Escape cancels the blank child and returns DetailPane to the parent.
    const countBeforeEsc = await page.evaluate(`document.querySelectorAll('#treePane .row').length`);
    await page.dblclick(`#treePane .row[data-id="${projectId}"] .row-main`);
    await waitFor(
      () => page.evaluate(`document.getElementById('detailTitle')?.value === 'Smoke Project'`),
      "DetailPane opened on Smoke Project before creating child"
    );
    await page.press("н", { code: "KeyN" });
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const el = document.querySelector('#treePane input.inline-input');
          const detailTitle = document.getElementById('detailTitle');
          return Boolean(el) && el.value === '' && Boolean(detailTitle) && detailTitle.value === '';
        })()`),
      "blank inline input via Cyrillic KeyN tracked immediately by open DetailPane"
    );
    await page.press("Escape");
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane input.inline-input') &&
           document.querySelectorAll('#treePane .row').length === ${countBeforeEsc} &&
           document.getElementById('detailTitle')?.value === 'Smoke Project'`
        ),
      "Escape cancelled blank child creation and returned DetailPane to parent"
    );
    // Gutter-clicking another row while DetailPane is open keeps DetailPane synced to the new selection
    await page.click(`#treePane .row[data-id="${taskA}"] .row-select-col`);
    await waitFor(
      () => page.evaluate(`document.getElementById('detailTitle')?.value === 'Build smoke runner'`),
      "DetailPane tracked gutter-selected row"
    );
    await page.press("Escape");
    await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "DetailPane closed");

    // Non-Latin E opens DetailPane & focuses Title, non-Latin Ctrl+S saves & closes, and Ctrl+S is suppressed globally on the page
    await selectTreeRow(taskA);
    await page.press("у", { code: "KeyE" });
    await waitFor(
      () => page.evaluate(`document.activeElement?.id === 'detailTitle'`),
      "DetailPane opened and title focused via Cyrillic KeyE"
    );
    await page.click("#detailNotes");
    await page.type("Saved with Cyrillic Ctrl+S");
    await page.press("с", { ctrl: true, code: "KeyS" });
    await waitFor(
      () => page.evaluate(`!document.querySelector('.detail-pane')`),
      "DetailPane saved & closed via Cyrillic Ctrl+S"
    );
    await waitFor(async () => {
      const snap = await fetch(`${baseUrl}/api/tree`).then((r) => r.json());
      const node = snap.nodes[0]?.children?.find((n) => n.id === taskA);
      return Boolean(node?.text?.includes("Saved with Cyrillic Ctrl+S"));
    }, "Cyrillic Ctrl+S edit persisted to server");

    const ctrlSPreventedOnPage = await page.evaluate(`(() => {
      const evLatin = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true });
      const evCyr = new KeyboardEvent('keydown', { key: 'с', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true });
      document.body.dispatchEvent(evLatin);
      document.body.dispatchEvent(evCyr);
      return evLatin.defaultPrevented && evCyr.defaultPrevented;
    })()`);
    assert.equal(ctrlSPreventedOnPage, true, "Ctrl+S must be prevented globally on the page across layouts");

    // Inline rename on already-selected item (saved via Ctrl+S), then undo & redo
    await page.click(`#treePane .row[data-id="${taskB}"] .row-main`);
    await page.click(`#treePane .row[data-id="${taskB}"] .row-title`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('#treePane input.inline-input'))`), "rename inline input");
    await page.press("a", { ctrl: true });
    await page.type("Refine priority queue");
    await page.press("с", { ctrl: true, code: "KeyS" });
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskB}"] .row-title')?.textContent === 'Refine priority queue'`),
      "renamed taskB via Cyrillic Ctrl+S"
    );
    await page.press("z", { ctrl: true });
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskB}"] .row-title')?.textContent === 'Polish priority queue'`),
      "undo rename"
    );
    await page.press("z", { ctrl: true, shift: true });
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskB}"] .row-title')?.textContent === 'Refine priority queue'`),
      "redo rename"
    );

    // Pamet-style multi-note paste (\n\n delimiter) creates ordered child items under selected parent,
    // preserves single-newline note bodies, selects all pasted items, ignores pastes inside inputs, and undoes atomically
    await selectTreeRow(taskB);
    const pasteCountBefore = await page.evaluate(`document.querySelectorAll('#treePane .row').length`);
    await page.evaluate(`(() => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "Pasted one\\nfirst body line\\n\\nPasted two\\r\\n\\r\\n   \\n\\nPasted three");
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const rows = [...document.querySelectorAll('#treePane .row')];
          if (rows.length !== ${pasteCountBefore + 3}) return false;
          const bIdx = rows.findIndex((r) => r.getAttribute('data-id') === ${JSON.stringify(taskB)});
          if (bIdx < 0) return false;
          const titles = rows.slice(bIdx + 1, bIdx + 4).map((r) => r.querySelector('.row-title')?.textContent?.trim());
          return titles[0] === 'Pasted one' && titles[1] === 'Pasted two' && titles[2] === 'Pasted three';
        })()`),
      "pasted 3 ordered child items under taskB"
    );
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#treePane .row.selected').length`),
      3,
      "all 3 pasted child items are selected"
    );
    await waitFor(
      async () => {
        const notes = await apiJson(`/api/notes?parent_id=${encodeURIComponent(taskB)}`);
        return notes.some((n) => n.content?.text === "Pasted one\nfirst body line");
      },
      "single-newline body synced to server on pasted note"
    );
    // Pasting while an input is focused must NOT create tree rows
    await page.evaluate(`(() => {
      const inp = document.querySelector('.buffer-add input');
      inp.focus();
      const dt = new DataTransfer();
      dt.setData("text/plain", "Should stay in input\\n\\nNot a child");
      inp.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      inp.blur();
    })()`);
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#treePane .row').length`),
      pasteCountBefore + 3,
      "paste inside input did not create tree child items"
    );
    // Single Ctrl+Z undoes the entire batch paste cleanly
    await page.press("z", { ctrl: true });
    await waitFor(
      () => page.evaluate(`document.querySelectorAll('#treePane .row').length === ${pasteCountBefore}`),
      "atomic undo removed all 3 pasted child items"
    );
    step("4. Child creation (N), Escape cancel, inline rename, multi-note paste, undo/redo");

    // 5. Gutter multi-select, statuses (Ready / QA needed / Review needed), tomatoes, importance + Σ10 rescale, Hot/Freeze/Private, Dependencies
    await page.click(`#treePane .row[data-id="${taskA}"] .row-select-col`);
    await page.click(`#treePane .row[data-id="${taskC}"] .row-select-col`, { modifiers: 8 }); // Shift
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#treePane .row.selected').length`),
      3,
      "Shift-click gutter selected 3 rows"
    );
    // Single-click gutter on sole selected row deselects it
    await page.click(`#treePane .row[data-id="${taskA}"] .row-select-col`);
    await page.click(`#treePane .row[data-id="${taskA}"] .row-select-col`);
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#treePane .row.selected').length`),
      0,
      "Clicking already-selected gutter clears selection"
    );
    // Second single-click on row main area (outside title) also deselects sole selected row
    await page.evaluate(`(() => {
      const main = document.querySelector('#treePane .row[data-id="${taskA}"] .row-main');
      main.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    })()`);
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#treePane .row.selected').length`),
      1,
      "First click on row main area selects it"
    );
    await page.evaluate(`(() => {
      const main = document.querySelector('#treePane .row[data-id="${taskA}"] .row-main');
      main.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    })()`);
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#treePane .row.selected').length`),
      0,
      "Second single-click on already-selected row main area clears selection"
    );

    // Status menu: set taskA -> QA needed, taskB -> Ready
    const setStatusViaMenu = async (rowId, label) => {
      await page.click(`#treePane .row[data-id="${rowId}"] .status-menu-btn`);
      await waitFor(() => page.evaluate(`Boolean(document.querySelector('.status-menu'))`), "status menu");
      await page.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.status-menu .status-menu-item')].find(
          (b) => b.querySelector('.status-menu-label')?.textContent?.trim() === ${JSON.stringify(label)}
        );
        if (!btn) throw new Error('Missing status menu option ' + ${JSON.stringify(label)});
        btn.click();
      })()`);
    };
    await setStatusViaMenu(taskA, "QA needed");
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"] .status-menu-btn')?.classList.contains('state-qa-needed')`),
      "taskA status qa-needed"
    );
    await setStatusViaMenu(taskB, "Ready");
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-ready')`),
      "taskB status ready"
    );

    // Tomatoes: focus TomatoesCell on taskA and press + 3 times
    await page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"] .row-tomatoes-col').focus()`);
    await page.press("ArrowRight");
    await page.press("ArrowRight");
    await page.press("ArrowRight");
    await waitFor(
      () => page.evaluate(`document.querySelectorAll('#treePane .row[data-id="${taskA}"] .tomato-grid-icon').length === 3`),
      "3 tomatoes logged on taskA"
    );

    // Importance via hotkeys (8 on taskA, 4 on taskB) + incremental log-space Spread
    await page.click(`#treePane .row[data-id="${taskA}"] .row-main`);
    await page.press("8");
    await page.click(`#treePane .row[data-id="${taskB}"] .row-main`);
    await page.press("4");
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"] .imp-label')?.textContent === '8.0' && document.querySelector('#treePane .row[data-id="${taskB}"] .imp-label')?.textContent === '4.0'`),
      "importances set via digit keys"
    );
    assert.equal(
      await page.evaluate(`document.querySelector('.col-norm-btn')?.textContent?.trim()`),
      "Spread",
      "Tree header shows incremental Spread button"
    );
    await page.click(".col-norm-btn");
    const spreadPair = await waitFor(async () => {
      const vals = await page.evaluate(`[
        parseFloat(document.querySelector('#treePane .row[data-id="${taskA}"] .imp-label')?.textContent || '0'),
        parseFloat(document.querySelector('#treePane .row[data-id="${taskB}"] .imp-label')?.textContent || '0')
      ]`);
      return vals[0] > vals[1] && vals[1] > 0 && vals[0] / vals[1] > 2.05 ? vals : null;
    }, "incremental log-space Spread widens ratio while preserving rank");
    assert.ok(spreadPair[0] > spreadPair[1] && spreadPair[0] / spreadPair[1] > 2.05);

    // Hot (h) on taskB, Freeze (f) then unfreeze on taskC, Private (p) on taskC + header hide/show toggle
    await selectTreeRow(taskB);
    await page.press("h");
    await waitFor(() => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskB}"]')?.classList.contains('is-hot')`), "taskB hot");
    const hotSelectedStyle = await page.evaluate(`(() => {
      const row = document.querySelector('#treePane .row[data-id="${taskB}"]');
      const cs = getComputedStyle(row);
      return { bgColor: cs.backgroundColor, bgImage: cs.backgroundImage };
    })()`);

    await page.click(`#treePane .row[data-id="${taskC}"] .row-main`);
    const normalSelectedVsHotUnselected = await page.evaluate(`(() => {
      const normalSel = getComputedStyle(document.querySelector('#treePane .row[data-id="${taskC}"]'));
      const hotUnsel = getComputedStyle(document.querySelector('#treePane .row[data-id="${taskB}"]'));
      return { normalSelBg: normalSel.backgroundColor, hotUnselImage: hotUnsel.backgroundImage };
    })()`);
    assert.equal(
      hotSelectedStyle.bgColor,
      normalSelectedVsHotUnselected.normalSelBg,
      "Selected hot row must use the standard selection background color"
    );
    assert.equal(hotSelectedStyle.bgImage, "none", "Selected hot row must not mask selection background with hot gradient");
    assert.ok(
      normalSelectedVsHotUnselected.hotUnselImage.includes("linear-gradient"),
      "Unselected hot row keeps its warm gradient"
    );
    await page.press("p");
    await waitFor(() => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskC}"]')?.classList.contains('is-private')`), "taskC private");
    // Hide private items via header UserIcon button, confirm taskC disappears, then unhide
    await page.click('.tree-header button[aria-label*="private trees" i]');
    await waitFor(() => page.evaluate(`!document.querySelector('#treePane .row[data-id="${taskC}"]')`), "private taskC hidden");
    await page.click('.tree-header button[aria-label*="private trees" i]');
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${taskC}"]'))`), "private taskC shown again");
    await page.click(`#treePane .row[data-id="${taskC}"] .row-main`);
    await page.press("p"); // clear private so it participates in deps

    // Dependencies: taskC depends on taskA
    await page.click(`#treePane .row[data-id="${taskC}"] .dep-toggle`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.linking-banner'))`), "dep linking banner");
    await page.click(`#treePane .row[data-id="${taskA}"] .row-main`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('.linking-banner') && document.querySelector('#treePane .row[data-id="${taskC}"]')?.classList.contains('is-blocked')`),
      "taskC blocked by taskA"
    );
    await selectTreeRow(taskC);
    await waitFor(
      () => page.evaluate(`document.querySelectorAll('.dep-arrows-overlay path').length > 0`),
      "dependency arrow SVG rendered"
    );

    // Draft issue (taskC) keeps its visible yellow draft dot even when rated
    const taskCDraftVisible = await page.evaluate(`(() => {
      const btn = document.querySelector('#treePane .row[data-id="${taskC}"] .status-menu-btn.state-draft');
      return Boolean(btn && !btn.classList.contains('is-subtle') && btn.querySelector('.draft-dot'));
    })()`);
    assert.equal(taskCDraftVisible, true, "Active Draft issue must visibly render its yellow draft dot");

    // Tree collapse/expand via chevron click + collapsed project child status indicators
    const expandedProjHeight = await page.evaluate(
      `Math.round(document.querySelector('#treePane .row[data-id="${projectId}"]')?.getBoundingClientRect().height || 0)`
    );
    await page.click(`#treePane .row[data-id="${projectId}"] .chevron`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${taskA}"]') &&
           Boolean(document.querySelector('#treePane .row[data-id="${projectId}"] .project-status-rollup'))`
        ),
      "project collapsed hiding children and showing status rollup"
    );
    const rollupCheck = await page.evaluate(`(() => {
      const row = document.querySelector('#treePane .row[data-id="${projectId}"]');
      const rollup = row?.querySelector('.project-status-rollup');
      const grid = rollup?.querySelector('.project-status-grid');
      const chips = [...(rollup?.querySelectorAll('.project-status-chip') || [])];
      const classes = chips.map((c) => [...c.classList].find((k) => k.startsWith('state-')));
      const qaIdx = classes.indexOf('state-qa-needed');
      const readyIdx = classes.indexOf('state-ready');
      const draftIdx = classes.indexOf('state-draft');
      const rowHeight = Math.round(row?.getBoundingClientRect().height || 0);
      const fitsWidth = Boolean(rollup && grid && grid.getBoundingClientRect().width <= rollup.getBoundingClientRect().width + 1);
      return {
        hasQa: qaIdx >= 0,
        hasReady: readyIdx >= 0,
        hasDraft: draftIdx >= 0,
        ordered: qaIdx >= 0 && readyIdx > qaIdx && draftIdx > readyIdx,
        sameHeight: Math.abs(rowHeight - ${expandedProjHeight}) <= 1,
        fitsWidth,
      };
    })()`);
    assert.deepEqual(
      rollupCheck,
      { hasQa: true, hasReady: true, hasDraft: true, ordered: true, sameHeight: true, fitsWidth: true },
      "Collapsed project row must show ordered child status indicators (including Draft yellow dots) within row height & width"
    );

    // Clicking a child status indicator on the collapsed project expands the project and selects that item
    await page.click(`#treePane .row[data-id="${projectId}"] .project-status-chip.state-qa-needed`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${taskA}"]')) &&
           document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('selected') &&
           !document.querySelector('#treePane .row[data-id="${projectId}"] .project-status-rollup')`
        ),
      "clicking collapsed project status indicator expanded project, selected taskA, and hid rollup"
    );

    // PhaseCell pointer drag to set leeway, then left-edge click to clear it
    const phaseBox = await page.boxCenter(`#treePane .row[data-id="${taskB}"] .row-phase-col`);
    await page.mouseClick(phaseBox.left + phaseBox.width * 0.4, phaseBox.y);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${taskB}"] .phase-label')?.textContent)`),
      "leeway set via PhaseCell click"
    );
    await page.mouseClick(phaseBox.left + 1, phaseBox.y);
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${taskB}"] .phase-label')`),
      "leeway cleared via PhaseCell left-edge click"
    );

    // Periodic template host (a hotkey) -> template child badge -> Spawn next occurrence into parent -> Undo -> restore
    await page.click(`#treePane .row[data-id="${taskC}"] .row-main`);
    await page.press("a");
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${taskC}"]')?.classList.contains('is-periodic-host') &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskC}"] .periodic-host-badge')) &&
           !document.querySelector('#treePane .row[data-id="${taskC}"] .row-phase-col.draggable-freeze') &&
           !document.querySelector('#treePane .row[data-id="${taskC}"] .row-phase-col .phase-label')`
        ),
      "taskC converted to Periodic template host via 'a' with no automatic leeway bar"
    );

    // Add a template child under taskC -> taskC becomes a Periodic schedule group (badge count, no inline Leeway/Imp bars)
    await selectTreeRow(taskC);
    await page.press("n");
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('#treePane .inline-input'))`), "inline input for template child");
    await page.type("Check changelog");
    await page.press("Enter");
    const tplChildId = await waitFor(
      () =>
        page.evaluate(`(() => {
          const row = [...document.querySelectorAll('#treePane .row.in-periodic-template')].find((r) =>
            r.querySelector('.row-title')?.textContent === 'Check changelog' &&
            r.querySelector('.periodic-template-badge')?.textContent === 'Template'
          );
          return row?.getAttribute('data-id') || null;
        })()`),
      "template child rendered with explicit Template badge"
    );
    assert.equal(
      await page.evaluate(`(() => {
        const host = document.querySelector('#treePane .row[data-id="${taskC}"]');
        return Boolean(
          host?.classList.contains('is-periodic-group') &&
          host.querySelector('.periodic-host-badge.is-group .periodic-host-count')?.textContent?.includes('1') &&
          !host.querySelector('.row-phase-col.draggable-freeze') &&
          !host.querySelector('.row-phase-col .phase-label')
        );
      })()`),
      true,
      "Periodic folder with template children switches to schedule group style with count and empty inline Leeway bar"
    );

    // Selecting a periodic template item shows selected row background instead of staying green
    await page.click(`#treePane .row[data-id="${tplChildId}"] .row-main`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const row = document.querySelector('#treePane .row[data-id="${tplChildId}"]');
          if (!row?.classList.contains('selected')) return false;
          const probe = document.createElement('div');
          probe.className = 'row selected';
          row.parentElement.appendChild(probe);
          const expectedBg = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return getComputedStyle(row).backgroundColor === expectedBg;
        })()`),
      "selected periodic template row uses selected background instead of green template tint"
    );

    // Open Periodic host properties (1w: no Anchor input needed) -> Spawn current & Spawn next flip to Respawn
    await page.dblclick(`#treePane .row[data-id="${taskC}"] .row-main`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.detail-pane .gcal-spawn-actions'))`), "periodic properties spawn buttons");
    assert.equal(
      await page.evaluate(`Boolean(document.querySelector('.detail-pane .gcal-phase-row .detail-freeze-date'))`),
      false,
      "1w periodic hides unnecessary Anchor date input"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .gcal-spawn-actions button')].find((b) => b.textContent.trim() === 'Spawn current');
      if (!btn || btn.disabled) throw new Error('Spawn current button missing or disabled');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const spawned = [...document.querySelectorAll('#treePane .row:not(.in-periodic-template)')].find((r) =>
            /^Check changelog \\(\\d{2}\\.\\d{2}\\.\\d{4}\\)$/.test(r.querySelector('.row-title')?.textContent || '')
          );
          const flipped = [...document.querySelectorAll('.detail-pane .gcal-spawn-actions button')].some(
            (b) => b.textContent.trim() === 'Respawn current'
          );
          return Boolean(spawned && !spawned.querySelector('.row-phase-col.has-phase') && flipped);
        })()`),
      "Spawn current dumped occurrence into parent with no auto leeway and button flipped to Respawn current"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .gcal-spawn-actions button')].find((b) => b.textContent.trim() === 'Spawn next');
      if (!btn || btn.disabled) throw new Error('Spawn next button missing or disabled');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const spawned = [...document.querySelectorAll('#treePane .row:not(.in-periodic-template)')].filter((r) =>
            /^Check changelog \\(\\d{2}\\.\\d{2}\\.\\d{4}\\)$/.test(r.querySelector('.row-title')?.textContent || '')
          );
          const flipped = [...document.querySelectorAll('.detail-pane .gcal-spawn-actions button')].some(
            (b) => b.textContent.trim() === 'Respawn next'
          );
          return spawned.length === 2 && flipped;
        })()`),
      "Spawn next dumped upcoming occurrence and button flipped to Respawn next"
    );
    await page.press("Escape"); // close DetailPane
    await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "DetailPane closed");
    // Undo both manual spawns (Spawn next, then Spawn current), delete template child, and toggle periodic off
    await page.press("z", { ctrl: true });
    await page.press("z", { ctrl: true });
    await waitFor(
      () =>
        page.evaluate(
          `![...document.querySelectorAll('#treePane .row .row-title')].some((el) => /^Check changelog \\(\\d{2}\\.\\d{2}\\.\\d{4}\\)$/.test(el.textContent || ''))`
        ),
      "Ctrl+Z undid both manual periodic spawns"
    );
    await page.click(`#treePane .row[data-id="${tplChildId}"] .row-select-col`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${tplChildId}"]')?.classList.contains('selected')`),
      "template child selected"
    );
    await page.press("Delete");
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${tplChildId}"]')`),
      "template child deleted"
    );
    await selectTreeRow(taskC);
    await page.press("a");
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${taskC}"]')?.classList.contains('is-periodic-host')`),
      "taskC restored from Periodic back to regular issue"
    );

    // DetailPane Cancel & Resource attachment (.review.md -> GR badge -> detach)
    await page.dblclick(`#treePane .row[data-id="${taskC}"] .row-main`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.detail-pane'))`), "DetailPane for taskC");
    await page.click("#detailTitle");
    await page.type(" (temp edit)");
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.detail-unsaved-badge'))`), "Unsaved badge");
    assert.equal(
      await page.evaluate(`Boolean([...document.querySelectorAll('.detail-footer button.danger')].find((b) => b.textContent.trim() === 'Delete'))`),
      true,
      "Red Delete button remains visible while editing"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-footer button')].find((b) => b.textContent.trim() === 'Cancel');
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('.detail-unsaved-badge') && document.getElementById('detailTitle')?.value === 'Write release notes'`),
      "DetailPane Cancel restored baseline"
    );
    const smokePlanPath = path.join(tmpDir, "smoke-plan.review.md");
    await fs.writeFile(smokePlanPath, "# Smoke Plan\n", "utf8");
    await page.click('.detail-pane input[placeholder*="file://"]');
    await page.type(smokePlanPath);
    await page.press("Enter");
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.detail-pane .note-doc-badge.is-gr')) && Boolean(document.querySelector('#treePane .note-row'))`),
      "GR review doc linked and rendered as ResourceNoteRow"
    );
    // Delete reference keeps the file on disk
    await page.click('.detail-pane .detail-meta-del[title^="Delete reference"]');
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .note-row')`),
      "GR review doc reference deleted"
    );
    await fs.access(smokePlanPath);
    // Re-link and permadelete via right-click context menu + confirmation modal
    await page.click('.detail-pane input[placeholder*="file://"]');
    await page.type(smokePlanPath);
    await page.press("Enter");
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .note-row'))`),
      "GR review doc re-linked"
    );
    await page.press("Escape");
    await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "DetailPane closed");
    await page.rightClick("#treePane .note-row");
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.link-ctx-menu'))`),
      "Link context menu opened"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.link-ctx-menu .item-ctx-primary')].find((b) =>
        b.textContent.includes('Delete file permanently')
      );
      if (!btn) throw new Error('Delete file permanently menu item missing');
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.confirm-delete-modal'))`),
      "Delete file confirmation modal opened"
    );
    await page.click(".confirm-delete-modal .detail-btn.danger-solid");
    await waitFor(
      () => page.evaluate(`!document.querySelector('.confirm-delete-modal') && !document.querySelector('#treePane .note-row')`),
      "GR review doc permanently deleted"
    );
    let existsAfterPermadelete = true;
    try {
      await fs.access(smokePlanPath);
    } catch {
      existsAfterPermadelete = false;
    }
    assert.equal(existsAfterPermadelete, false, "Permadeleted file must be removed from disk");
    step("5. Gutter multi-select, statuses, tomatoes, importance + Σ10, Hot/Private, deps, collapse, phase/periodic, DetailPane discard & attachments");

    // 6. Buffer Notes, Drag Agent to Issue, Dispatch Prompt, Agent Rename/State, Live Active T3 & Context Pie, Spawn New Agent
    await page.click(`#treePane .row[data-id="${projectId}"] .chevron`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${taskA}"]')`),
      "project collapsed before Buffer capture"
    );
    await page.click(".buffer-add input");
    await page.type("smoke project: Fix captured issue; Details from the Buffer");
    await page.press("Enter");
    const capturedIssue = await waitFor(async () => {
      const snap = await fetch(`${baseUrl}/api/tree`).then((r) => r.json());
      const project = snap.nodes.find((node) => node.id === projectId);
      return project?.children?.find((child) => child.title === "Fix captured issue" &&
        child.description === "Details from the Buffer");
    }, "Buffer capture became a child of Smoke Project");
    await waitFor(
      () => page.evaluate(
        `document.querySelector('.buffer-add input').value === '' &&
         document.activeElement?.id === 'treePane' &&
         document.querySelector('#treePane .row[data-id="${capturedIssue.id}"] .row-select-col')?.textContent === '✓'`
      ),
      "Buffer capture revealed and selected the issue and focused the tree"
    );
    await page.press("z", { ctrl: true });
    await waitFor(async () => {
      const snap = await fetch(`${baseUrl}/api/tree`).then((r) => r.json());
      const project = snap.nodes.find((node) => node.id === projectId);
      return project && !project.children?.some((child) => child.title === "Fix captured issue");
    }, "Undo removed the routed issue");

    // Nested folder Buffer capture with [ready] state tag (collapsing both project & UI folder)
    const nestedUiFolder = await apiJson("/api/folders", {
      method: "POST",
      body: JSON.stringify({ title: "UI", parent_id: projectId }),
    });
    const nestedModalsFolder = await apiJson("/api/folders", {
      method: "POST",
      body: JSON.stringify({ title: "Modals", parent_id: nestedUiFolder.id }),
    });
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${nestedModalsFolder.id}"]'))`),
      "UI › Modals subfolders rendered under Smoke Project"
    );
    await page.click(`#treePane .row[data-id="${nestedUiFolder.id}"] .chevron`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${nestedModalsFolder.id}"]')`),
      "UI subfolder collapsed before nested Buffer capture"
    );
    await page.click(`#treePane .row[data-id="${projectId}"] .chevron`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${nestedUiFolder.id}"]')`),
      "project collapsed before nested Buffer capture"
    );
    await page.click(".buffer-add input");
    await page.type("smoke project:UI:Modals: Polish button [ready]; Keep contrast");
    await page.press("Enter");
    const nestedCaptured = await waitFor(async () => {
      const snap = await fetch(`${baseUrl}/api/tree`).then((r) => r.json());
      const project = snap.nodes.find((node) => node.id === projectId);
      const uiFolder = project?.children?.find((child) => child.id === nestedUiFolder.id);
      const modalsFolder = uiFolder?.children?.find((child) => child.id === nestedModalsFolder.id);
      return modalsFolder?.children?.find(
        (child) =>
          child.title === "Polish button" &&
          child.description === "Keep contrast" &&
          child.status === "ready"
      );
    }, "Nested Buffer capture routed into Smoke Project › UI › Modals with ready status");
    await waitFor(
      () => page.evaluate(
        `document.querySelector('.buffer-add input').value === '' &&
         document.activeElement?.id === 'treePane' &&
         document.querySelector('#treePane .row[data-id="${nestedCaptured.id}"] .row-select-col')?.textContent === '✓' &&
         Boolean(document.querySelector('#treePane .row[data-id="${nestedCaptured.id}"] .status-menu-btn.state-ready'))`
      ),
      "Nested Buffer capture revealed ancestors, selected issue, and rendered ready status"
    );
    await page.press("z", { ctrl: true });
    await waitFor(async () => {
      const snap = await fetch(`${baseUrl}/api/tree`).then((r) => r.json());
      const project = snap.nodes.find((node) => node.id === projectId);
      const uiFolder = project?.children?.find((child) => child.id === nestedUiFolder.id);
      const modalsFolder = uiFolder?.children?.find((child) => child.id === nestedModalsFolder.id);
      return modalsFolder && !(modalsFolder.children || []).some((child) => child.id === nestedCaptured.id);
    }, "Undo removed the nested routed issue");
    await page.click(`#treePane .row[data-id="${nestedUiFolder.id}"] .row-main`);
    await page.press("Delete");
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${nestedUiFolder.id}"]')`),
      "temporary UI subfolder cleaned up"
    );

    await page.click(".buffer-add input");
    await page.type("Investigate flaky reconnect");
    await page.press("Enter");
    const bufNoteId = await waitFor(
      () =>
        page.evaluate(`(() => {
          const card = [...document.querySelectorAll('.buffer-list [data-buffer-entity-id]')].find(
            (c) => c.textContent.includes('Investigate flaky reconnect')
          );
          return card?.getAttribute('data-buffer-entity-id') || null;
        })()`),
      "Buffer note created"
    );

    // Transfer selection from the tree to the Buffer, then delete and restore the note.
    const taskARow = `#treePane .row[data-id="${taskA}"]`;
    const bufNoteCard = `.buffer-list [data-buffer-entity-id="${bufNoteId}"]`;
    await selectTreeRow(taskA);
    await waitFor(
      () => page.evaluate(`document.querySelector('${taskARow} .row-select-col')?.textContent === '✓'`),
      "tree row selected before selecting the Buffer note"
    );
    await page.click(`${bufNoteCard} .buf-card-title`);
    await waitFor(
      () => page.evaluate(
        `document.querySelector('${bufNoteCard}.selected') &&
         document.querySelector('${taskARow} .row-select-col')?.textContent !== '✓'`
      ),
      "Buffer note selected and tree row deselected"
    );
    await page.press("Delete");
    await waitFor(
      () => page.evaluate(
        `!document.querySelector('${bufNoteCard}') && Boolean(document.querySelector('${taskARow}'))`
      ),
      "Delete removed only the selected Buffer note"
    );
    await page.press("z", { ctrl: true });
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('${bufNoteCard}'))`),
      "Undo restored the Buffer note"
    );

    // Drag Alpha Agent (th-smoke-1) from Buffer onto taskA
    await page.dragAndDrop(
      '.buffer-list [data-buffer-entity-id="th-smoke-1"]',
      `#treePane .row[data-id="${taskA}"]`,
      { yFraction: 0.5 }
    );
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-1"]') &&
           document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill-title')?.textContent === 'Alpha Agent' &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskA}"] .agent-dispatch-main'))`
        ),
      "th-smoke-1 assigned to taskA with pending dispatch button"
    );
    // taskA is qa-needed -> default dispatch button says "QA"
    assert.equal(
      await page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"] .agent-dispatch-main')?.textContent?.includes('QA')`),
      true,
      "qa-needed issue suggests QA dispatch"
    );

    // Click dispatch button -> sends message.dispatch to fake T3 server & clears pending dispatch
    await page.click(`#treePane .row[data-id="${taskA}"] .agent-dispatch-main`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${taskA}"] .agent-dispatch-restore'))`),
      "dispatch completed and cleared pending state"
    );
    const cmdsAfterDispatch = await fetch(`${fakeT3Url}/__fake_t3__/commands`).then((r) => r.json());
    const dispatchCmd = cmdsAfterDispatch.find((c) => c.type === "message.dispatch" && c.threadId === "th-smoke-1");
    assert.ok(dispatchCmd, "Fake T3 received message.dispatch");
    assert.ok(dispatchCmd.text.includes(taskA) && dispatchCmd.text.includes("Build smoke runner"));

    // Switching taskA status to review-needed automatically resurfaces pending dispatch as "Guided review"
    await page.click(`#treePane .row[data-id="${taskA}"] .status-menu-btn`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.status-menu'))`), "status menu open");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.status-menu .status-menu-item')].find(
        (b) => b.textContent.includes('Review needed')
      );
      if (!btn) throw new Error('Review needed status item missing');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${taskA}"] .agent-dispatch-main')?.textContent?.includes('Guided review')`
        ),
      "status change to review-needed resurfaced Guided review button"
    );
    await page.click(`#treePane .row[data-id="${taskA}"] .agent-dispatch-main`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${taskA}"] .agent-dispatch-restore'))`),
      "Guided review dispatch completed and cleared pending state"
    );
    const cmdsAfterGr = await fetch(`${fakeT3Url}/__fake_t3__/commands`).then((r) => r.json());
    const grCmd = [...cmdsAfterGr].reverse().find((c) => c.type === "message.dispatch" && c.threadId === "th-smoke-1");
    assert.ok(
      grCmd &&
        grCmd.text.includes("guidedReview_openSession") &&
        grCmd.text.includes("triage_attach_note"),
      "Guided review dispatch sent GR workflow prompt"
    );

    // Right-click agent pill -> Rename -> "Alpha Renamed"
    await page.rightClick(`#treePane .row[data-id="${taskA}"] .agent-pill`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.agent-ctx-menu'))`), "agent context menu");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.agent-ctx-menu .agent-state-menu-item')].find(
        (b) => b.textContent.includes('Rename') && !b.textContent.includes('Random')
      );
      if (!btn) throw new Error('Rename menu item missing');
      btn.click();
    })()`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.agent-rename-box input'))`), "agent rename input");
    await page.press("a", { ctrl: true });
    await page.type("Alpha Renamed");
    await page.press("Enter");
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill-title')?.textContent === 'Alpha Renamed'`),
      "agent renamed live"
    );

    // Change agent state via state badge menu -> Read (local) -> Settled (T3 RPC)
    await page.click(`#treePane .row[data-id="${taskA}"] .agent-pill-state`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.agent-state-menu'))`), "agent state menu");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.agent-state-menu .agent-state-menu-item')].find(
        (b) => b.querySelector('.agent-state-menu-label')?.textContent?.trim() === 'Read'
      );
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill')?.classList.contains('state-regular')`),
      "agent marked Read"
    );

    // Verify live active Vii highlight + 75% context pie, then hot-swap target to T3 and back
    await page.click(`#treePane .row[data-id="${taskA}"] .agent-pill-body`);
    await fetch(`${fakeT3Url}/__fake_t3__/context-usage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thread_id: "th-smoke-1", used_tokens: 150_000, max_tokens: 200_000 }),
    });
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill')?.getAttribute('data-context-percent') === '75' &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill-ctx-pie')) &&
           document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill')?.getAttribute('data-active-chat-target') === 'vii' &&
           document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill-active-chat-tag')?.textContent?.trim() === 'Vii'`
        ),
      "live 75% context pie and active Vii highlight"
    );

    // Hot-swap Settings target -> T3 Code and verify badge switches to T3, then switch back to Vii Chat
    await page.click('.hdr-btn[title*="Settings"]');
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.settings-modal'))`), "settings modal open for target swap");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.settings-choice-card')].find(
        (b) => b.querySelector('.settings-choice-title')?.textContent?.trim() === 'T3 Code'
      );
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill')?.getAttribute('data-active-chat-target') === 't3' &&
           document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill-active-chat-tag')?.textContent?.trim() === 'T3'`
        ),
      "active chat highlight hot-swapped to T3"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.settings-choice-card')].find(
        (b) => b.querySelector('.settings-choice-title')?.textContent?.trim() === 'Vii Chat'
      );
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill')?.getAttribute('data-active-chat-target') === 'vii' &&
           document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill-active-chat-tag')?.textContent?.trim() === 'Vii'`
        ),
      "active chat highlight hot-swapped back to Vii"
    );
    await page.click('.settings-modal .panel-close-btn');
    await waitFor(() => page.evaluate(`!document.querySelector('.settings-modal')`), "settings modal closed after target swap");

    // Right-click taskB -> AssignNewAgentMenu -> verify "New child item" is first, then spawn new agent via one-click
    await page.rightClick(`#treePane .row[data-id="${taskB}"] .row-main`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.item-ctx-menu'))`), "item context menu");
    const firstCtxItemTitle = await page.evaluate(
      `document.querySelector('.item-ctx-menu > :first-child .item-ctx-title')?.textContent?.trim() ?? ''`
    );
    assert.equal(firstCtxItemTitle, "New child item", "New child item is first in context menu");
    await page.click(".item-ctx-menu .item-ctx-split .item-ctx-primary");
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.item-ctx-menu') &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskB}"] .agent-pill'))`
        ),
      "new agent spawned and assigned to taskB"
    );
    // Drag Beta Agent (th-smoke-2) to Smoke Project folder lobby, then unpark back to Buffer
    await page.dragAndDrop(
      '.buffer-list [data-buffer-entity-id="th-smoke-2"]',
      `#treePane .row[data-id="${projectId}"]`,
      { yFraction: 0.5 }
    );
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-2"]') &&
           document.querySelector('#treePane .row[data-id="${projectId}"] .project-lobby-agents .agent-pill-title')?.textContent === 'Beta Agent'`
        ),
      "th-smoke-2 parked in Smoke Project lobby"
    );
    await page.rightClick(`#treePane .row[data-id="${projectId}"] .project-lobby-agents .agent-pill`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.agent-ctx-menu'))`), "lobby agent context menu");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.agent-ctx-menu .agent-state-menu-item')].find((b) => b.textContent.includes('Move to Buffer'));
      if (!btn) throw new Error('Move to Buffer missing');
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-2"]'))`),
      "th-smoke-2 unparked back to Buffer"
    );

    // Human assignee: Assign taskC to Me -> drag human badge to taskB? Keep taskB agent; unassign taskC via pill menu
    await page.rightClick(`#treePane .row[data-id="${taskC}"] .row-main`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.item-ctx-menu'))`), "taskC context menu");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.item-ctx-menu .item-ctx-primary')].find((b) => b.textContent.includes('Assign to Me'));
      if (!btn) throw new Error('Assign to Me missing');
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${taskC}"] .agent-pill-avatar.is-human'))`),
      "human assignee rendered on taskC"
    );
    await page.rightClick(`#treePane .row[data-id="${taskC}"] .agent-pill`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.agent-ctx-menu'))`), "human pill context menu");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.agent-ctx-menu .agent-state-menu-item')].find((b) => b.textContent.includes('Unassign'));
      if (!btn) throw new Error('Unassign missing');
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${taskC}"] .agent-pill')`),
      "human assignee unassigned"
    );

    // Ctrl+drag Alpha Renamed from taskA onto taskC to fork a local T3 agent!
    await page.dragAndDrop(
      `#treePane .row[data-id="${taskA}"] .row-assignee-slot`,
      `#treePane .row[data-id="${taskC}"]`,
      { yFraction: 0.5, ctrlKey: true }
    );
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${taskC}"] .agent-pill'))`),
      "forked agent assigned to taskC"
    );
    const cmdsAfterFork = await fetch(`${fakeT3Url}/__fake_t3__/commands`).then((r) => r.json());
    assert.ok(
      cmdsAfterFork.some((c) => c.type === "thread.fork" && c.sourceThreadId === "th-smoke-1"),
      "Fake T3 received thread.fork command"
    );

    // Direct drag of a Buffer note into the Tree (preserves same ID)
    await page.click(".buffer-add input");
    await page.type("Direct dragged buffer note");
    await page.press("Enter");
    const directBufId = await waitFor(
      () =>
        page.evaluate(`(() => {
          const card = [...document.querySelectorAll('.buffer-list [data-buffer-entity-id]')].find(
            (c) => c.textContent.includes('Direct dragged buffer note')
          );
          return card?.getAttribute('data-buffer-entity-id') || null;
        })()`),
      "second Buffer note created"
    );
    await page.dragAndDrop(
      `.buffer-list [data-buffer-entity-id="${directBufId}"]`,
      `#treePane .row[data-id="${projectId}"]`,
      { yFraction: 0.5 }
    );
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.buffer-list [data-buffer-entity-id="${directBufId}"]') &&
           document.querySelector('#treePane .row[data-id="${directBufId}"] .row-title')?.textContent === 'Direct dragged buffer note'`
        ),
      "buffer note dragged directly into tree preserving ID"
    );
    // Delete that extra dragged note via Delete hotkey to keep tree tidy
    await selectTreeRow(directBufId);
    await page.press("Delete");
    await waitFor(() => page.evaluate(`!document.querySelector('#treePane .row[data-id="${directBufId}"]')`), "deleted dragged note");

    const opensAfterSpawn = (await fs.readFile(opensLog, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(opensAfterSpawn.some((e) => e.kind === "chat-window"), "Default threadOpenTarget opened chat-window stub");
    step("6. Buffer notes, Agent drag/assign/dispatch/rename/read/lobby/fork, human assignee, live context pie & active T3, spawn agent");

    // 7. Priority Pane (ordering, Buffer dirty badge, threshold, formula, skip/reset), menubar Horizon & 2D Priority column
    // Verify Horizon lives in the main menubar and updates cleanly
    await page.evaluate(`(() => {
      const sel = document.querySelector('.tree-header .hdr-horizon-select');
      if (!sel) throw new Error('Horizon selector missing from main menubar');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, '1m');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    assert.equal(
      await page.evaluate(`document.querySelector('.tree-header .hdr-horizon-select')?.value`),
      "1m",
      "Menubar Horizon updated to 1m"
    );

    // Toggle combined Priority column checkbox -> verify scalar display at rest, then hover-revealed stacked Leeway + Imp sliders
    await page.click('.col-combine-toggle input[type="checkbox"]');
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.tree-col-hdr-priority')) &&
           !document.querySelector('.tree-col-hdr-phase') &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskB}"] .priority-scalar-label')?.textContent)`
        ),
      "Combined Priority column active showing scalar Priority score at rest"
    );
    // Hover PriorityCell to reveal stacked Leeway + Imp tracks with watermarks, then drag Leeway track
    const prioCellBox = await page.boxCenter(`#treePane .row[data-id="${taskB}"] .row-priority-col`);
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: prioCellBox.x,
      y: prioCellBox.y,
    });
    await waitFor(
      () =>
        page.evaluate(
          `getComputedStyle(document.querySelector('#treePane .row[data-id="${taskB}"] .priority-hover-stack')).opacity === '1' &&
           document.querySelector('#treePane .row[data-id="${taskB}"] .priority-track-start .priority-track-watermark')?.textContent === 'leeway' &&
           document.querySelector('#treePane .row[data-id="${taskB}"] .priority-track-imp .priority-track-watermark')?.textContent === 'imp'`
        ),
      "Hover revealed stacked Leeway and Imp tracks with watermarks"
    );
    // Slide Leeway track on taskB and confirm floating target-date scrub pill appears while dragging, then clears on left-edge click
    const startTrackBox = await page.boxCenter(`#treePane .row[data-id="${taskB}"] .priority-track-start`);
    await page.call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: startTrackBox.left + startTrackBox.width * 0.45,
      y: startTrackBox.y,
      button: "left",
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.priority-scrub-pill .priority-scrub-date')?.textContent)`
        ),
      "Floating target-date scrub pill shown while sliding Leeway track"
    );
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: startTrackBox.left + startTrackBox.width * 0.45,
      y: startTrackBox.y,
      button: "left",
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.priority-scrub-pill') &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskB}"] .priority-track-start .priority-track-val')?.textContent) &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskB}"] .priority-stack-score.has-value')?.textContent)`
        ),
      "Stacked Leeway slider set leeway and updated live Priority score"
    );
    // Click left edge of Leeway track to clear leeway back cleanly
    await page.mouseClick(startTrackBox.left + 1, startTrackBox.y);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${taskB}"] .priority-track-start .priority-track-val')`
        ),
      "Stacked Leeway slider left edge cleared leeway"
    );
    await page.click('.col-combine-toggle input[type="checkbox"]');
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.tree-col-hdr-phase')) && Boolean(document.querySelector('.tree-col-hdr-importance'))`),
      "Unchecking restored separate Leeway and Importance columns"
    );

    await page.click('.tree-header button[title="Toggle Priority queue"]');
    await waitFor(() => page.evaluate(`!document.querySelector('.priority-pane')?.classList.contains('collapsed')`), "Priority pane opened");

    // Both counts fill separate, matching rows above the cards while Buffer still has entries.
    assert.equal(
      await page.evaluate(`(() => {
        const badges = document.querySelector('.priority-list-badges');
        const buffer = badges.querySelector('.priority-buffer-dirty-btn');
        const unrated = badges.querySelector('.priority-unrated-badge');
        const bufferRect = buffer.getBoundingClientRect();
        const unratedRect = unrated.getBoundingClientRect();
        const { paddingLeft, paddingRight } = getComputedStyle(badges);
        const contentWidth = badges.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
        return badges.nextElementSibling.matches('.priority-list') &&
          bufferRect.bottom <= unratedRect.top &&
          Math.abs(bufferRect.width - contentWidth) < 1 &&
          Math.abs(unratedRect.width - contentWidth) < 1 &&
          getComputedStyle(buffer).backgroundColor === getComputedStyle(unrated).backgroundColor;
      })()`),
      true,
      "Buffer and Unrated have matching full-width rows above the Priority list"
    );
    // Higher-scored taskA ranks #1 ahead of lower-scored Hot taskB; Hot tag remains visible on taskB's card; taskC is blocked -> excluded!
    const prioCards = await page.evaluate(
      `[...document.querySelectorAll('.priority-card')].map((el) => ({
        title: el.querySelector('.priority-card-title')?.textContent,
        hot: Boolean(el.querySelector('.priority-badge.hot')),
      }))`
    );
    const prioTitles = prioCards.map((c) => c.title);
    assert.equal(prioTitles[0], "Build smoke runner", "Higher-scored item ranks #1 ahead of lower-scored Hot item");
    assert.equal(prioTitles[1], "Refine priority queue", "Hot item stays ordered by priority score");
    assert.equal(prioCards[1].hot, true, "Hot item still displays its Hot badge in the Priority queue");
    assert.ok(!prioTitles.includes("Write release notes"), "Blocked item is excluded from Priority queue");

    // Priority card renders adaptive Importance badge (formula selector removed in favor of pure Importance + Leeway zones)
    assert.equal(
      await page.evaluate(`(() => {
        const pill = document.querySelector('.priority-card .priority-imp-pill');
        return Boolean(pill && /^\\d+\\.\\d{1,2}$/.test(pill.textContent.trim())) &&
          !document.getElementById('priority-formula-select');
      })()`),
      true,
      "Priority card shows adaptive Importance badge without formula dropdown"
    );

    // Dragging an item's importance slider shows a horizontal insert line in Priority queue,
    // temporarily scrolls the list to reveal/follow it, and restores scrollTop on release.
    const origTaskAImp = await page.evaluate(
      `parseFloat(document.querySelector('#treePane .row[data-id="${taskA}"] .imp-label')?.textContent || '8')`
    );
    const savedScroll = await page.evaluate(`(() => {
      const list = document.querySelector('.priority-list');
      list.style.maxHeight = '90px';
      list.style.flex = '0 0 90px';
      list.scrollTop = 12;
      return list.scrollTop;
    })()`);
    assert.ok(savedScroll > 0, "Priority list should be scrollable for temporary-scroll check");
    const taskAImpBox = await page.boxCenter(`#treePane .row[data-id="${taskA}"] .row-importance-col`);
    // Press near left edge (~0.15 on log scale) so taskA previews at the bottom of the Priority queue
    await page.call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: taskAImpBox.left + taskAImpBox.width * 0.12,
      y: taskAImpBox.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const list = document.querySelector('.priority-list');
          const line = list?.querySelector('.priority-insert-line');
          if (!line) return false;
          const cards = list.querySelectorAll('.priority-card');
          const slot = Number(line.getAttribute('data-insert-index'));
          const lr = list.getBoundingClientRect();
          const ir = line.getBoundingClientRect();
          return slot === cards.length &&
            list.scrollTop > ${savedScroll} &&
            ir.top >= lr.top && ir.top <= lr.bottom &&
            Boolean(list.querySelector('.priority-card.is-preview-source'));
        })()`),
      "Dragging importance low shows bottom insert line and temporarily scrolls Priority queue to reveal it"
    );
    // Drag right to restore high importance (~8.5+ on log scale) -> insert line moves up to slot 0 (above Hot taskB)
    const highX = taskAImpBox.left + taskAImpBox.width * 0.96;
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: highX,
      y: taskAImpBox.y,
      button: "left",
      buttons: 1,
    });
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const list = document.querySelector('.priority-list');
          const line = list?.querySelector('.priority-insert-line');
          if (!line) return false;
          const slot = Number(line.getAttribute('data-insert-index'));
          const lr = list.getBoundingClientRect();
          const ir = line.getBoundingClientRect();
          return slot === 0 && ir.top >= lr.top && ir.top <= lr.bottom;
        })()`),
      "Dragging importance high moves insert line to slot 0 and follows scroll"
    );
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: highX,
      y: taskAImpBox.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const list = document.querySelector('.priority-list');
          return !list?.querySelector('.priority-insert-line') &&
            Math.abs(list.scrollTop - ${savedScroll}) <= 1;
        })()`),
      "Releasing importance clears insert line and restores prior Priority queue scrollTop"
    );
    await page.evaluate(`(() => {
      const list = document.querySelector('.priority-list');
      list.style.maxHeight = '';
      list.style.flex = '';
      list.scrollTop = 0;
    })()`);

    // Test Threshold slider: keeps below-threshold items visible and dimmed under the threshold divider + Reset to All
    const prioCountAll = await page.evaluate(`document.querySelectorAll('.priority-card').length`);
    assert.ok(prioCountAll >= 2);
    const sliderStep = await page.evaluate(`document.getElementById('priority-threshold-slider')?.step`);
    assert.equal(sliderStep, "0.01", "threshold slider must use 0.01 step for 2-decimal px-level precision");
    await page.evaluate(`(() => {
      const sl = document.getElementById('priority-threshold-slider');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(sl, '9.47');
      sl.dispatchEvent(new Event('input', { bubbles: true }));
      sl.dispatchEvent(new Event('change', { bubbles: true }));
      sl.focus();
    })()`);
    await waitFor(
      () => page.evaluate(`(() => {
        const divider = document.querySelector('.priority-threshold-divider');
        const pill = document.querySelector('.priority-threshold-pill')?.textContent || '';
        const valText = document.querySelector('.priority-threshold-val')?.textContent || '';
        const below = document.querySelectorAll('.priority-card.is-below-threshold').length;
        const total = document.querySelectorAll('.priority-card').length;
        return Boolean(divider) && pill.includes('9.47') && valText.includes('9.47') && below > 0 && total === ${prioCountAll};
      })()`),
      "threshold slider placed lower-importance items dimmed below 2-decimal threshold divider"
    );

    // Copy shortcut (Ctrl+C) works even when a non-text control like Threshold slider or Horizon select had focus,
    // after gutter-click selection, and via Priority card right-click Copy reference.
    await page.evaluate(`(() => {
      window.__copiedTexts = [];
      if (navigator.clipboard && navigator.clipboard.writeText) {
        const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = async (txt) => {
          window.__copiedTexts.push(txt);
          try { await orig(txt); } catch {}
        };
      } else {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (txt) => { window.__copiedTexts.push(txt); } },
        });
      }
    })()`);
    // Select taskA via row click, focus Threshold slider, then press Ctrl+C -> must still copy taskA ref!
    await selectTreeRow(taskA);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('selected')`),
      "taskA selected in tree"
    );
    await page.evaluate(`document.getElementById('priority-threshold-slider')?.focus()`);
    await page.press("c", { ctrl: true });
    await waitFor(
      () => page.evaluate(`window.__copiedTexts.some((t) => t.includes(${JSON.stringify(taskA)}) && t.includes('Build smoke runner')) && Boolean(document.querySelector('.status-banner.info')?.textContent?.includes('Copied ref:'))`),
      "Ctrl+C copied selected item ref even while Threshold slider held focus"
    );
    // Focus Horizon <select>, select taskB via gutter click, and press Ctrl+C
    await page.evaluate(`document.querySelector('.hdr-horizon-select')?.focus()`);
    await page.click(`#treePane .row[data-id="${taskB}"] .row-select-col`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskB}"]')?.classList.contains('selected')`),
      "taskB selected via gutter"
    );
    await page.press("c", { ctrl: true });
    await waitFor(
      () => page.evaluate(`window.__copiedTexts[window.__copiedTexts.length - 1]?.includes(${JSON.stringify(taskB)})`),
      "Ctrl+C copied taskB ref after Horizon select focus and gutter click"
    );

    await page.click(".priority-threshold-val");
    await waitFor(
      () => page.evaluate(`!document.querySelector('.priority-threshold-divider') && document.querySelectorAll('.priority-card.is-below-threshold').length === 0`),
      "threshold reset restored all priority items above threshold"
    );

    // Test Policy box documents Zones & relative nudging
    await page.click(".priority-info-btn");
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.priority-policy-box'))`), "priority policy box");
    assert.equal(
      await page.evaluate(`document.querySelector('.priority-policy-list')?.textContent?.includes('Hot')`),
      false,
      "Priority policy sort order must not claim Hot items sort first"
    );
    await page.click(".priority-info-btn");

    // Test midpoint nudging (▲/▼) on selected Priority card + stationary position + undo restore
    await page.click(`.priority-card[data-id="${taskB}"] .priority-card-title`);
    await waitFor(
      () => page.evaluate(`document.querySelectorAll('.priority-card[data-id="${taskB}"] .priority-nudge-btn').length === 2`),
      "selecting priority card revealed up/down midpoint nudge arrows"
    );
    const beforeNudgeTop = await page.evaluate(
      `document.querySelector('.priority-card[data-id="${taskB}"]').getBoundingClientRect().top`
    );
    await page.click(`.priority-card[data-id="${taskB}"] .priority-nudge-btn[aria-label="Raise importance one slot"]`);
    await waitFor(
      () => page.evaluate(`(() => {
        const cards = [...document.querySelectorAll('.priority-card')];
        return cards[0]?.getAttribute('data-id') === ${JSON.stringify(taskB)};
      })()`),
      "nudging taskB up promoted it above taskA with midpoint importance"
    );
    const afterNudgeTop = await page.evaluate(
      `document.querySelector('.priority-card[data-id="${taskB}"]').getBoundingClientRect().top`
    );
    assert.ok(
      Math.abs(afterNudgeTop - beforeNudgeTop) <= 4,
      `nudged priority card stayed stationary under pointer (before=${beforeNudgeTop}, after=${afterNudgeTop})`
    );
    // Nudge back down so taskA is #1 again
    await page.click(`.priority-card[data-id="${taskB}"] .priority-nudge-btn[aria-label="Lower importance one slot"]`);
    await waitFor(
      () => page.evaluate(`document.querySelector('.priority-card')?.getAttribute('data-id') === ${JSON.stringify(taskA)}`),
      "nudging taskB down moved it back below taskA"
    );

    // Test right-click Priority card context menu: Copy reference & Skip for today (moves into Upcoming leeway, visible even on Horizon=Today)
    await page.rightClick(`.priority-card[data-id="${taskB}"] .priority-card-title`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.priority-ctx-menu'))`), "priority context menu opened");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.priority-ctx-menu .status-menu-item')].find((b) => b.textContent.includes('Copy reference'));
      btn?.click();
    })()`);
    await waitFor(
      () => page.evaluate(`window.__copiedTexts[window.__copiedTexts.length - 1]?.includes(${JSON.stringify(taskB)})`),
      "Priority context menu Copy reference copied taskB ref"
    );

    // Switch Horizon to Today, then Skip for today -> pushes taskB into Leeway group (never hidden);
    // switching Horizon back to 2w pulls tomorrow's leeway back into Actionable.
    await page.evaluate(`(() => {
      const sel = document.querySelector('.hdr-horizon-select');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'today');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.rightClick(`.priority-card[data-id="${taskB}"] .priority-card-title`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.priority-ctx-menu'))`), "priority context menu reopened");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.priority-ctx-menu .status-menu-item')].find((b) => b.textContent.includes('Skip for today'));
      btn?.click();
    })()`);
    await waitFor(
      () => page.evaluate(`document.querySelector('.priority-card[data-id="${taskB}"]')?.getAttribute('data-zone') === 'upcoming'`),
      "Skip for today pushed taskB into Leeway group under Horizon Today"
    );
    await page.evaluate(`(() => {
      const sel = document.querySelector('.hdr-horizon-select');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, '2w');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(
      () => page.evaluate(`document.querySelector('.priority-card[data-id="${taskB}"]')?.getAttribute('data-zone') === 'actionable'`),
      "Wider Horizon (2w) pulled tomorrow leeway back into Actionable"
    );
    await page.press("z", { ctrl: true });
    await waitFor(
      () => page.evaluate(`!document.querySelector('.priority-card[data-id="${taskB}"] .priority-badge.upcoming')`),
      "Undo cleared Skip for today leeway on taskB"
    );

    // Multiplicative Importance Prism, center 1.0 magnetic snap, ancestor highlight,
    // Priority Queue parent collapsing, and ancestor leeway inheritance.
    const prismFolder = (
      await apiJson("/api/folders", {
        method: "POST",
        body: JSON.stringify({ title: "Prism Epic", parent_id: projectId }),
      })
    ).id;
    const prismChildA = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ title: "Prism Child A", parent_id: prismFolder }),
      })
    ).id;
    const prismChildB = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ title: "Prism Child B", parent_id: prismFolder, status: "ready" }),
      })
    ).id;
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${prismChildA}"]') && document.querySelector('#treePane .row[data-id="${prismChildB}"]'))`
        ),
      "Prism folder and unrated children appeared in tree"
    );
    // Unrated children start in Priority Queue and Review unrated count
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.priority-card[data-id="${prismChildA}"]') && document.querySelector('.priority-card[data-id="${prismChildB}"]') && !document.querySelector('.priority-card[data-id="${prismFolder}"]'))`
        ),
      "Unrated children appear in Priority Queue while unrated folder does not"
    );
    const getReviewBtnCount = () =>
      page.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.hdr-btn')].find((b) => /Review \\(\\d+\\)/.test(b.textContent || ''));
        return Number((btn?.textContent || '').match(/\\((\\d+)\\)/)?.[1] || '-1');
      })()`);
    const reviewCountBeforePrism = await getReviewBtnCount();
    assert.ok(reviewCountBeforePrism >= 2, "Unrated Prism children included in Review button count");

    // Click near center (52%) of Prism Epic's log importance slider -> snaps magnetically to 1.0
    const epicImpBox = await page.boxCenter(`#treePane .row[data-id="${prismFolder}"] .row-importance-col`);
    await page.call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: epicImpBox.left + epicImpBox.width * 0.52,
      y: epicImpBox.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: epicImpBox.left + epicImpBox.width * 0.52,
      y: epicImpBox.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${prismFolder}"] .imp-label')?.textContent === '1.0'`
        ),
      "Log slider center magnetically snapped Prism Epic to 1.0"
    );

    // Rate Prism Epic = 2 via digit hotkey -> children inherit 2.0, collapse in Priority Queue, and leave Review
    await page.click(`#treePane .row[data-id="${prismFolder}"] .row-main`);
    await page.press("2");
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const cA = document.querySelector('#treePane .row[data-id="${prismChildA}"] .row-importance-col');
          const cB = document.querySelector('#treePane .row[data-id="${prismChildB}"] .row-importance-col');
          const fCard = document.querySelector('.priority-card[data-id="${prismFolder}"]');
          return Boolean(
            cA?.classList.contains('is-inherited') &&
            cA?.querySelector('.imp-label')?.textContent === '2.0' &&
            cB?.classList.contains('is-inherited') &&
            fCard &&
            fCard.classList.contains('is-folder-entry') &&
            !fCard.querySelector('.priority-kanban-btn') &&
            fCard.querySelector('.priority-badge.folder-entry')?.textContent === 'Folder · 2' &&
            !document.querySelector('.priority-card[data-id="${prismChildA}"]') &&
            !document.querySelector('.priority-card[data-id="${prismChildB}"]')
          );
        })()`),
      "Rated Folder cascades inherited 2.0 and collapses unrated children into single Folder · 2 queue card"
    );
    const reviewCountAfterPrism = await getReviewBtnCount();
    assert.equal(
      reviewCountAfterPrism,
      reviewCountBeforePrism - 2,
      "Rating parent Folder excludes its 2 unrated children from Review count"
    );

    // Hovering Prism Child A's importance cell highlights ancestor Prism Epic cell
    const childAImpBox = await page.boxCenter(`#treePane .row[data-id="${prismChildA}"] .row-importance-col`);
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: childAImpBox.x,
      y: childAImpBox.y,
    });
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${prismFolder}"] .row-importance-col')?.classList.contains('is-prism-ancestor')`
        ),
      "Hovering child under prism highlights rated ancestor importance cell"
    );

    // Drag Prism Child A to left half (~20% -> sub-1 local multiplier) -> shows scrub pill while dragging,
    // surfaces Child A at parent × local in Priority Queue, and updates Folder badge to Folder · 1
    const subOneX = childAImpBox.left + childAImpBox.width * 0.22;
    await page.call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: subOneX,
      y: childAImpBox.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.priority-scrub-pill .priority-scrub-delta')?.textContent?.startsWith('×0.'))`
        ),
      "Dragging child under prism shows local multiplier scrub pill"
    );
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: subOneX,
      y: childAImpBox.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const cA = document.querySelector('#treePane .row[data-id="${prismChildA}"] .row-importance-col');
          const cCard = document.querySelector('.priority-card[data-id="${prismChildA}"]');
          const fBadge = document.querySelector('.priority-card[data-id="${prismFolder}"] .priority-badge.folder-entry')?.textContent;
          const lbl = cA?.querySelector('.imp-label')?.textContent || '';
          return Boolean(cA && !cA.classList.contains('is-inherited') && /^0\\.\\d{2}$/.test(lbl) && cCard && fBadge === 'Folder · 1');
        })()`),
      "Explicitly rated sub-1 child displays 2-decimal effective importance and surfaces alongside Folder · 1"
    );

    // Set leeway on Prism Epic -> Child A inherits leeway in tree & Priority Queue
    const epicPhaseBox = await page.boxCenter(`#treePane .row[data-id="${prismFolder}"] .row-phase-col`);
    await page.call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: epicPhaseBox.left + epicPhaseBox.width * 0.7,
      y: epicPhaseBox.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: epicPhaseBox.left + epicPhaseBox.width * 0.7,
      y: epicPhaseBox.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const cPhase = document.querySelector('#treePane .row[data-id="${prismChildA}"] .row-phase-col');
          const cCard = document.querySelector('.priority-card[data-id="${prismChildA}"]');
          return Boolean(cPhase?.classList.contains('is-inherited') && cCard?.getAttribute('data-zone') === 'upcoming');
        })()`),
      "Ancestor leeway cascades as inherited phase in tree and moves child to upcoming zone in Priority Queue"
    );

    // Clean up temporary Prism Epic subtree before continuing smoke checks
    await selectTreeRow(prismFolder);
    await page.press("Delete");
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${prismFolder}"]')`),
      "Temporary Prism Epic cleaned up"
    );

    // Verify Priority card stacks add-to-selected-kanban button above the tree StatusMenuButton
    const actionStackOk = await page.evaluate(`(() => {
      const card = document.querySelector('.priority-card[data-id="${taskB}"]');
      const kanbanBtn = card?.querySelector('.priority-kanban-btn');
      const statusBtn = card?.querySelector('.status-menu-btn');
      if (!kanbanBtn || !statusBtn) return false;
      const kr = kanbanBtn.getBoundingClientRect();
      const sr = statusBtn.getBoundingClientRect();
      return kr.width > 0 && sr.width > 0 && sr.top >= kr.bottom - 1;
    })()`);
    assert.equal(actionStackOk, true, "Priority card must stack status button under add-to-Kanban button");

    // Selecting a hot Priority card keeps selection border/background over the hot tint
    assert.equal(
      await page.evaluate(`document.querySelector('.priority-card[data-id="${taskB}"]')?.classList.contains('is-hot')`),
      true,
      "taskB priority card should be hot"
    );
    await page.click(`.priority-card[data-id="${taskB}"] .priority-card-title`);
    await waitFor(
      () => page.evaluate(`(() => {
        const card = document.querySelector('.priority-card[data-id="${taskB}"]');
        if (!card?.classList.contains('selected')) return false;
        const probe = document.createElement('div');
        probe.className = 'priority-card selected';
        probe.style.transition = 'none';
        card.parentElement.appendChild(probe);
        const expected = getComputedStyle(probe);
        const actual = getComputedStyle(card);
        const ok =
          actual.backgroundColor === expected.backgroundColor &&
          actual.borderTopColor === expected.borderTopColor;
        probe.remove();
        return ok;
      })()`),
      "selected hot priority card shows selected background and border"
    );

    // Change taskB status via Priority card's status menu and verify tree + priority card stay in sync
    await page.click(`.priority-card[data-id="${taskB}"] .status-menu-btn`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.status-menu'))`), "priority status menu opened");
    await page.evaluate(`(() => {
      const item = [...document.querySelectorAll('.status-menu .status-menu-item')].find(
        (el) => el.querySelector('.status-menu-label')?.textContent?.trim() === 'In Progress'
      );
      item?.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.priority-card[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-in-progress') &&
           document.querySelector('#treePane .row[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-in-progress')`
        ),
      "Priority card status menu updated taskB to In Progress"
    );
    await page.click(`.priority-card[data-id="${taskB}"] .status-menu-btn`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.status-menu'))`), "priority status menu reopened");
    await page.evaluate(`(() => {
      const item = [...document.querySelectorAll('.status-menu .status-menu-item')].find(
        (el) => el.querySelector('.status-menu-label')?.textContent?.trim() === 'Ready'
      );
      item?.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.priority-card[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-ready') &&
           document.querySelector('#treePane .row[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-ready')`
        ),
      "Priority card status menu restored taskB to Ready"
    );

    // Select a card whose tree row has yet to mount because its parent is collapsed.
    const priorityRow = `#treePane .row[data-id="${taskB}"]`;
    const priorityCard = `.priority-card[data-id="${taskB}"] .priority-card-title`;
    const priorityRowIsVisible = () => page.evaluate(`(() => {
      const pane = document.querySelector('#treePane');
      const row = document.querySelector('${priorityRow}.selected');
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      const addTop = pane.querySelector('.tree-add-row').getBoundingClientRect().top;
      return rect.top >= pane.getBoundingClientRect().top - 1 && rect.bottom <= addTop + 1;
    })()`);
    await page.click(`#treePane .row[data-id="${projectId}"] .chevron`);
    await waitFor(() => page.evaluate(`!document.querySelector('${priorityRow}')`), "priority target collapsed");
    await page.click(priorityCard);
    await waitFor(priorityRowIsVisible, "priority card expanded its parent and revealed the selected row");

    // In a short tree viewport, put the still-selected row behind the sticky add row.
    assert.equal(await page.evaluate(`(() => {
      const pane = document.querySelector('#treePane');
      const row = document.querySelector('${priorityRow}');
      const add = pane.querySelector('.tree-add-row');
      pane.style.maxHeight = (row.offsetHeight + add.offsetHeight) + 'px';
      pane.scrollTop += row.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom;
      const rect = row.getBoundingClientRect();
      return rect.bottom <= pane.getBoundingClientRect().bottom + 1 &&
        rect.bottom > add.getBoundingClientRect().top;
    })()`), true, "selected tree row lies inside the scrollport but behind the add row");
    await page.click(priorityCard);
    await waitFor(priorityRowIsVisible, "reselecting the same card revealed the row above the sticky add row");
    await page.evaluate(`document.querySelector('#treePane').style.removeProperty('max-height')`);

    // Opening details changes the tree viewport. The selected row should stay visible.
    await page.dblclick(priorityCard);
    await waitFor(async () =>
      await page.evaluate(`document.getElementById('detailTitle')?.value === 'Refine priority queue'`) &&
      await priorityRowIsVisible(), "priority card opened details with its tree row visible");
    await page.click('.detail-pane button[title="Close panel (Esc)"]');

    // Kanban board starts open by default; verify toggle collapse -> reopen works cleanly
    assert.equal(
      await page.evaluate(`Boolean(document.querySelector('.kanban-pane'))`),
      true,
      "Kanban pane visible by default"
    );
    await page.click('.tree-header button[title="Toggle Kanban board"]');
    await waitFor(() => page.evaluate(`!document.querySelector('.kanban-pane')`), "Kanban pane collapsed");
    await page.click('.tree-header button[title="Toggle Kanban board"]');
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.kanban-pane'))`), "Kanban pane reopened");
    await page.click(".kanban-add-col button");
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.kanban-add-col-form input'))`), "new column input");
    await page.type("Today");
    await page.press("Enter");
    await waitFor(
      () => page.evaluate(`[...document.querySelectorAll('.kanban-col-title')].some((el) => el.textContent === 'Today')`),
      "Kanban column 'Today'"
    );
    await page.click(".kanban-col .kanban-col-add input");
    await page.type("Daily standup");
    await page.press("Enter");
    await waitFor(
      () => page.evaluate(`[...document.querySelectorAll('.kanban-card-title')].some((el) => el.textContent === 'Daily standup')`),
      "standalone Kanban card"
    );

    // Drag taskA card from Priority pane onto Kanban column -> becomes linked Kanban card & leaves Priority queue
    await page.dragAndDrop(
      '.priority-card:nth-child(1)',
      '.kanban-col',
      { yFraction: 0.5 }
    );
    await waitFor(
      () =>
        page.evaluate(
          `[...document.querySelectorAll('.kanban-card.linked .kanban-card-title')].some((el) => el.textContent === 'Build smoke runner') &&
           ![...document.querySelectorAll('.priority-card .priority-card-title')].some((el) => el.textContent === 'Build smoke runner')`
        ),
      "linked Kanban card created from Priority drag"
    );
    // Add a 'Selected' Kanban column after 'Today' and click the Priority card Kanban button on taskB -> targets 'Selected' column
    await page.click(".kanban-add-col button");
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.kanban-add-col-form input'))`), "Selected column input");
    await page.type("Selected");
    await page.press("Enter");
    await waitFor(
      () => page.evaluate(`[...document.querySelectorAll('.kanban-col-title')].some((el) => el.textContent === 'Selected')`),
      "Kanban column 'Selected'"
    );
    await page.click(`.priority-card[data-id="${taskB}"] .priority-kanban-btn`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const cols = [...document.querySelectorAll('.kanban-col')];
          const selectedCol = cols.find((c) => c.querySelector('.kanban-col-title')?.textContent === 'Selected');
          const inSelected = Boolean(
            selectedCol &&
            [...selectedCol.querySelectorAll('.kanban-card.linked .kanban-card-title')].some((el) => el.textContent === 'Refine priority queue')
          );
          const goneFromPriority = !document.querySelector('.priority-card[data-id="${taskB}"]');
          return inSelected && goneFromPriority;
        })()`),
      "Priority add-to-selected-kanban button moved taskB into Selected column"
    );

    // Clicking linked Kanban card scrolls its TreeRow into view too
    const kanbanScrollWorked = await page.evaluate(`(async () => {
      const row = document.querySelector('#treePane .row[data-id="${taskA}"]');
      let called = false;
      const orig = row.scrollIntoView.bind(row);
      row.scrollIntoView = (...args) => { called = true; return orig(...args); };
      const card = [...document.querySelectorAll('.kanban-card.linked .kanban-card-title')].find((c) => c.textContent === 'Build smoke runner');
      card.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      row.scrollIntoView = orig;
      return called;
    })()`);
    assert.equal(kanbanScrollWorked, true, "Clicking linked Kanban card must scroll its TreeRow into view");

    // Private flag (direct or inherited from an ancestor) hides linked Kanban cards, updates column counts, and excludes them from Priority's Kanban count
    // taskA is already selected from clicking its linked Kanban card above
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('selected')`
        ),
      "taskA selected before marking private"
    );
    await page.press("p");
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.kanban-card.linked.is-private[data-linked-id="${taskA}"]'))`
        ),
      "taskA Kanban card marked private while visible"
    );
    await page.click(".priority-info-btn");
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.priority-policy-hint')?.textContent?.includes('2 on Kanban'))`
        ),
      "Priority policy hint counts both visible Kanban cards"
    );
    await page.click('.tree-header button[aria-label*="private trees" i]');
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const todayCol = [...document.querySelectorAll('.kanban-col')].find(
            (c) => c.querySelector('.kanban-col-title')?.textContent === 'Today'
          );
          return Boolean(
            todayCol &&
            !document.querySelector('.kanban-card.linked[data-linked-id="${taskA}"]') &&
            todayCol.querySelector('.kanban-col-count')?.textContent === '1' &&
            [...todayCol.querySelectorAll('.kanban-card-title')].some((el) => el.textContent === 'Daily standup') &&
            document.querySelector('.priority-policy-hint')?.textContent?.includes('1 on Kanban')
          );
        })()`),
      "hiding private items hides private Kanban card, updates column count, and excludes it from Priority Kanban count"
    );
    await page.click('.tree-header button[aria-label*="private trees" i]');
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const todayCol = [...document.querySelectorAll('.kanban-col')].find(
            (c) => c.querySelector('.kanban-col-title')?.textContent === 'Today'
          );
          return Boolean(
            todayCol &&
            document.querySelector('.kanban-card.linked[data-linked-id="${taskA}"]') &&
            todayCol.querySelector('.kanban-col-count')?.textContent === '2'
          );
        })()`),
      "showing private items restores private Kanban card and column count"
    );
    // Clear private on taskA, then verify ancestor privacy hides linked child cards on Kanban too
    await page.click(`#treePane .row[data-id="${taskA}"] .row-title`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('selected')`
        ),
      "taskA selected before clearing private"
    );
    await page.press("p");
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.kanban-card.linked.is-private[data-linked-id="${taskA}"]')`
        ),
      "taskA private flag cleared"
    );
    await page.click(`#treePane .row[data-id="${projectId}"] .row-title`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${projectId}"]')?.classList.contains('selected') &&
           !document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('selected')`
        ),
      "projectId single-selected before marking private"
    );
    await page.press("p");
    await page.click('.tree-header button[aria-label*="private trees" i]');
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const todayCol = [...document.querySelectorAll('.kanban-col')].find(
            (c) => c.querySelector('.kanban-col-title')?.textContent === 'Today'
          );
          return Boolean(
            todayCol &&
            !document.querySelector('.kanban-card.linked[data-linked-id="${taskA}"]') &&
            !document.querySelector('.kanban-card.linked[data-linked-id="${taskB}"]') &&
            todayCol.querySelector('.kanban-col-count')?.textContent === '1'
          );
        })()`),
      "hiding private parent folder hides descendant linked Kanban cards"
    );
    await page.click('.tree-header button[aria-label*="private trees" i]');
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.kanban-card.linked[data-linked-id="${taskA}"]')) &&
           Boolean(document.querySelector('.kanban-card.linked[data-linked-id="${taskB}"]'))`
        ),
      "unhiding private parent folder restores descendant Kanban cards"
    );
    await page.click(`#treePane .row[data-id="${projectId}"] .row-title`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${projectId}"]')?.classList.contains('selected')`
        ),
      "projectId selected before clearing private"
    );
    await page.press("p");
    await page.click(".priority-info-btn");
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.priority-policy-box') &&
           !document.querySelector('#treePane .row[data-id="${projectId}"]')?.classList.contains('is-private')`
        ),
      "cleared parent private flag and closed Priority policy box"
    );

    // Kanban make-done button appears on linked cards (not standalone cards), marks item done & removes card atomically
    const kanbanButtonsOk = await page.evaluate(`(() => {
      const standalone = [...document.querySelectorAll('.kanban-card:not(.linked)')].find(
        (c) => c.querySelector('.kanban-card-title')?.textContent === 'Daily standup'
      );
      const linked = document.querySelector('.kanban-card.linked[data-linked-id="${taskB}"]');
      return Boolean(
        standalone &&
        !standalone.querySelector('.kanban-icon-done') &&
        standalone.querySelector('.kanban-icon-del') &&
        linked &&
        linked.querySelector('.kanban-icon-done') &&
        linked.querySelector('.kanban-icon-del')
      );
    })()`);
    assert.equal(kanbanButtonsOk, true, "Linked Kanban cards must show make-done alongside remove; standalone cards only remove");

    await page.click(`.kanban-card.linked[data-linked-id="${taskB}"] .kanban-icon-done`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.kanban-card.linked[data-linked-id="${taskB}"]') &&
           document.querySelector('#treePane .row[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-done') &&
           !document.querySelector('.priority-card[data-id="${taskB}"]')`
        ),
      "Kanban make-done button marked taskB done, removed its card, and kept it out of Priority"
    );

    // Undo restores both the Kanban card and taskB's previous Ready status atomically
    await page.press("z", { ctrl: true });
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.kanban-card.linked[data-linked-id="${taskB}"]')) &&
           document.querySelector('#treePane .row[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-ready')`
        ),
      "Undo restored taskB to Kanban and Ready status atomically"
    );

    await page.click(`.kanban-card.linked[data-linked-id="${taskB}"] .kanban-icon-done`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.kanban-card.linked[data-linked-id="${taskB}"]') &&
           document.querySelector('#treePane .row[data-id="${taskB}"] .status-menu-btn')?.classList.contains('state-done')`
        ),
      "Re-completing taskB from Kanban succeeded"
    );

    // Kanban columns max 600px (2x), squeeze without horizontal overflow, and collapse into vertical slips
    const kanbanFitInfo = await page.evaluate(`(() => {
      const container = document.querySelector('.kanban-columns');
      const cols = [...document.querySelectorAll('.kanban-col:not(.collapsed)')];
      if (!container || cols.length < 2) return null;
      const widths = cols.map((c) => c.getBoundingClientRect().width);
      return {
        noOverflow: container.scrollWidth <= container.clientWidth + 1,
        allWithinMax: widths.every((w) => w >= 239 && w <= 601),
        firstWidth: widths[0],
        containerWidth: container.clientWidth,
      };
    })()`);
    assert.ok(kanbanFitInfo, "Kanban columns measured");
    assert.equal(kanbanFitInfo.noOverflow, true, "Expanded Kanban columns must squeeze without horizontal overflow");
    assert.equal(kanbanFitInfo.allWithinMax, true, "Expanded Kanban columns must fit between min width and 600px max");

    const selectedColId = await page.evaluate(`(() => {
      const col = [...document.querySelectorAll('.kanban-col')].find(
        (c) => c.querySelector('.kanban-col-title')?.textContent === 'Selected'
      );
      return col?.getAttribute('data-col-id') || '';
    })()`);
    assert.ok(selectedColId, "Selected column has data-col-id");

    // Collapse 'Selected' into a vertical slip -> 'Today' widens up to 600px max
    await page.click(`.kanban-col[data-col-id="${selectedColId}"] .kanban-icon-collapse`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const col = document.querySelector('.kanban-col[data-col-id="${selectedColId}"]');
          const today = [...document.querySelectorAll('.kanban-col:not(.collapsed)')][0];
          if (!col || !col.classList.contains('collapsed') || !today) return false;
          const title = col.querySelector('.kanban-col-title');
          const style = title ? getComputedStyle(title) : null;
          const todayW = today.getBoundingClientRect().width;
          return (
            col.getBoundingClientRect().width <= 48 &&
            !col.querySelector('.kanban-col-cards') &&
            style?.writingMode === 'vertical-rl' &&
            col.querySelector('.kanban-col-count')?.textContent === '0' &&
            todayW >= Math.min(599, ${kanbanFitInfo.containerWidth} - 200) &&
            todayW <= 601
          );
        })()`),
      "Selected column collapsed into a vertical slip and Today widened up to 600px max"
    );

    // Drag a card from 'Today' onto the collapsed 'Selected' vertical slip
    await page.dragAndDrop(
      '.kanban-card:not(.linked)',
      `.kanban-col[data-col-id="${selectedColId}"]`,
      { yFraction: 0.5 }
    );
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.kanban-col[data-col-id="${selectedColId}"] .kanban-col-count')?.textContent === '1'`
        ),
      "Card dropped onto collapsed vertical slip incremented its count"
    );

    // Collapsed column id persists in local UI state
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const raw = localStorage.getItem('triage-tree:ui-state:v1');
          const parsed = raw ? JSON.parse(raw) : null;
          return Array.isArray(parsed?.collapsedKanbanColumnIds) && parsed.collapsedKanbanColumnIds.includes(${JSON.stringify(selectedColId)});
        })()`),
      "Collapsed Kanban column id persisted to localStorage"
    );

    // Click collapsed vertical slip to expand it back and see the dropped card without overflow
    await page.click(`.kanban-col[data-col-id="${selectedColId}"] .kanban-col-slip`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const container = document.querySelector('.kanban-columns');
          const col = document.querySelector('.kanban-col[data-col-id="${selectedColId}"]');
          return Boolean(
            container &&
            container.scrollWidth <= container.clientWidth + 1 &&
            col &&
            !col.classList.contains('collapsed') &&
            col.getBoundingClientRect().width >= 239 &&
            col.getBoundingClientRect().width <= 601 &&
            [...col.querySelectorAll('.kanban-card-title')].some((el) => el.textContent === 'Daily standup')
          );
        })()`),
      "Clicking vertical slip expanded Selected column with dropped card visible and no overflow"
    );

    // Adding enough columns to fall below min width auto-collapses trailing column(s) into vertical slips
    const extraColNames = ["Review", "Waiting", "Later"];
    for (const name of extraColNames) {
      await page.click(".kanban-add-col button");
      await waitFor(() => page.evaluate(`Boolean(document.querySelector('.kanban-add-col-form input'))`), `add column input for ${name}`);
      await page.type(name);
      await page.press("Enter");
      await waitFor(
        () => page.evaluate(`[...document.querySelectorAll('.kanban-col-title')].some((el) => el.textContent === ${JSON.stringify(name)})`),
        `Kanban column '${name}' created`
      );
    }

    await waitFor(
      () =>
        page.evaluate(`(() => {
          const container = document.querySelector('.kanban-columns');
          const cols = [...document.querySelectorAll('.kanban-col')];
          const lastCol = cols[cols.length - 1];
          const expanded = cols.filter((c) => !c.classList.contains('collapsed'));
          return Boolean(
            container &&
            container.scrollWidth <= container.clientWidth + 1 &&
            lastCol?.classList.contains('collapsed') &&
            lastCol?.getAttribute('data-auto-collapsed') === 'true' &&
            expanded.length >= 1 &&
            expanded.every((c) => c.getBoundingClientRect().width >= 239)
          );
        })()`),
      "Trailing Kanban column(s) auto-collapsed into vertical slips without horizontal overflow"
    );

    // Clicking the auto-collapsed trailing slip expands it while keeping zero overflow
    const trailingSlipId = await page.evaluate(`(() => {
      const cols = [...document.querySelectorAll('.kanban-col')];
      const last = cols[cols.length - 1];
      return last?.getAttribute('data-col-id') || '';
    })()`);
    assert.ok(trailingSlipId, "Auto-collapsed trailing column id found");
    await page.click(`.kanban-col[data-col-id="${trailingSlipId}"] .kanban-col-slip`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const container = document.querySelector('.kanban-columns');
          const expandedCol = document.querySelector('.kanban-col[data-col-id="${trailingSlipId}"]');
          const autoSlips = document.querySelectorAll('.kanban-col[data-auto-collapsed="true"]');
          return Boolean(
            container &&
            container.scrollWidth <= container.clientWidth + 1 &&
            expandedCol &&
            !expandedCol.classList.contains('collapsed') &&
            autoSlips.length >= 1
          );
        })()`),
      "Clicking auto-collapsed trailing slip expanded it and auto-collapsed another column to stay overflow-free"
    );

    // Clean up temporary extra columns so downstream checks start with Today + Selected
    for (const name of [...extraColNames].reverse()) {
      const colId = await page.evaluate(`(() => {
        const col = [...document.querySelectorAll('.kanban-col')].find(
          (c) => c.querySelector('.kanban-col-title')?.textContent === ${JSON.stringify(name)}
        );
        return col?.getAttribute('data-col-id') || '';
      })()`);
      if (!colId) continue;
      // Expand if auto-collapsed so its delete button is visible
      const isSlip = await page.evaluate(
        `Boolean(document.querySelector('.kanban-col[data-col-id="${colId}"].collapsed'))`
      );
      if (isSlip) {
        await page.click(`.kanban-col[data-col-id="${colId}"] .kanban-col-slip`);
        await waitFor(
          () => page.evaluate(`!document.querySelector('.kanban-col[data-col-id="${colId}"]')?.classList.contains('collapsed')`),
          `expanded ${name} before cleanup`
        );
      }
      await page.click(`.kanban-col[data-col-id="${colId}"] .kanban-icon-del`);
      await waitFor(
        () => page.evaluate(`!document.querySelector('.kanban-col[data-col-id="${colId}"]')`),
        `deleted temporary column ${name}`
      );
    }
    step("7. Priority queue, Buffer dirty badge, Kanban board, squeezing & auto-collapsed vertical slips, linked cards, make-done & tree scroll-into-view");

    // 8. MCP Suggestions + Inline Buffer Promotion + Cross-Pane LinkOverlay + Edit/Accept/Decline
    // Switch side pane back to Buffer
    await page.click('.tree-header button[title="Toggle Buffer panel"]');
    await waitFor(() => page.evaluate(`!document.querySelector('.buffer-pane:not(.priority-pane)')?.classList.contains('collapsed')`), "Buffer reopened");

    const mcpSugg1 = await mcpCall(baseUrl, "triage_add_suggestions", {
      suggestions: [
        {
          note: "Promote buffer note into Smoke Project",
          tree_ops: [
            {
              op: "promote",
              id: bufNoteId,
              parent_id: projectId,
              title: "Fix flaky WS reconnect",
            },
          ],
        },
        {
          note: "Optional declined suggestion",
          tree_items: [{ title: "Discard me", parent_id: projectId }],
        },
      ],
    });
    assert.equal(mcpSugg1.added.length, 2);

    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.buf-inline-sugg')) &&
           Boolean(document.querySelector('.tandem-card')) &&
           document.querySelectorAll('.tree-tandem-slot').length >= 2 &&
           document.querySelectorAll('.tandem-link-overlay path').length > 0`
        ),
      "inline + standalone suggestions, tree slots, and LinkOverlay SVG paths"
    );

    // Edit the inline promoted suggestion before accepting
    await page.click('.buf-inline-sugg-actions button[title*="Edit"]');
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.sugg-edit-input'))`), "suggestion inline editor");
    await page.press("a", { ctrl: true });
    await page.type("Fix flaky WS reconnect (edited)");
    await page.click('.sugg-edit-bar button.primary');
    await waitFor(
      () => page.evaluate(`!document.querySelector('.sugg-edit-input') && document.querySelector('.buf-inline-sugg')?.textContent?.includes('(edited)')`),
      "edited suggestion saved"
    );
    await page.click('.buf-inline-sugg-actions button.primary');
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.buf-inline-sugg') &&
           [...document.querySelectorAll('#treePane .row .row-title')].some((el) => el.textContent === 'Fix flaky WS reconnect (edited)')`
        ),
      "accepted inline suggestion moved into tree"
    );

    // Decline the standalone suggestion
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.tandem-card .tandem-card-actions button')].find((b) => b.textContent.trim() === 'Decline');
      btn.click();
    })()`);
    await waitFor(() => page.evaluate(`document.querySelectorAll('.tandem-card').length === 0`), "declined standalone suggestion");
    step("8. MCP suggestions, LinkOverlay SVG connectors, inline edit, accept & decline");

    // 9. Queue an unrated ready item and an indefinite freeze, with ineligible items between them.
    const unratedBadge = () => page.evaluate(`document.querySelector('.priority-unrated-badge').textContent.trim()`);
    const unratedBefore = Number((await unratedBadge()).split(" ")[1]);
    const addReviewItem = (title, fields) => apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({ title, parent_id: projectId, ...fields }),
    });
    const startDate = "2099-01-01";
    const unratedReady = await addReviewItem("Unrated ready", { status: "ready", leeway_until: startDate });
    const ratedFrozen = await addReviewItem("Rated indefinite freeze", { frozen: true, importance: 3 });
    await addReviewItem("Unrated timed freeze", { frozen: true, leeway_until: startDate });
    const unratedFrozen = await addReviewItem("Unrated indefinite freeze", { frozen: true });
    await waitFor(async () => await unratedBadge() === `Unrated ${unratedBefore + 2}`, "only eligible items increased the Unrated badge");

    // Review expands the branch and starts at its first eligible item, even with a later item selected.
    await page.click(`#treePane .row[data-id="${unratedFrozen.id}"] .row-main`);
    await page.press("e");
    const propertiesOpen = () => page.evaluate(`Boolean(document.querySelector('.detail-pane'))`);
    await waitFor(propertiesOpen, "properties opened for the selected item");
    await page.click(`#treePane .row[data-id="${projectId}"] .chevron`);
    assert.equal(await unratedBadge(), `Unrated ${unratedBefore + 2}`);
    await page.press("r");
    const currentReviewId = () => page.evaluate(`document.querySelector('#treePane .review-current')?.dataset.id`);
    await waitFor(async () => await currentReviewId() === taskC, "Review starts at the first eligible item");
    assert.equal(await propertiesOpen(), false, "entering Review closes properties");

    // Navigation and rating leave the properties pane closed; rating keeps focus on current item & session cycle.
    await page.click(`#treePane .row[data-id="${unratedReady.id}"] .row-main`);
    await waitFor(async () => await currentReviewId() === unratedReady.id, "Review moved to the unrated ready item");
    await page.press(" ");
    await waitFor(async () => await currentReviewId() === unratedFrozen.id, "Review skips rated and timed freezes");
    assert.equal(await propertiesOpen(), false, "stepping through Review leaves properties closed");
    await page.press("ArrowUp");
    await waitFor(async () => await currentReviewId() === unratedReady.id, "Review returned to the unrated ready item");
    await page.press("5");
    await waitFor(async () => await unratedBadge() === `Unrated ${unratedBefore + 1}`, "rating decrements the Unrated count");
    assert.equal(await currentReviewId(), unratedReady.id, "rating does not change the active Review item");
    assert.equal(await propertiesOpen(), false, "rating leaves properties closed");
    await page.press(" ");
    await waitFor(async () => await currentReviewId() === unratedFrozen.id, "Space advances to the next Review item");
    await page.press("ArrowUp");
    await waitFor(async () => await currentReviewId() === unratedReady.id, "ArrowUp revisits item rated in this Review session");
    await page.press(" ");
    await waitFor(async () => await currentReviewId() === unratedFrozen.id, "Space moves back to the unrated freeze");
    await page.press("5");
    await waitFor(async () => await unratedBadge() === `Unrated ${unratedBefore}`, "rating an indefinite freeze clears it from the Unrated count");
    assert.equal(await currentReviewId(), unratedFrozen.id, "rating indefinite freeze keeps focus on it");

    // Selecting a dimmed non-review row during Review Mode un-dims it and Delete removes the selected row,
    // NOT the active review bookmark (`unratedFrozen`).
    await page.click(`#treePane .row[data-id="${ratedFrozen.id}"] .row-main`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const dimmed = document.querySelector('#treePane .row[data-id="${ratedFrozen.id}"]');
          return Boolean(
            dimmed?.classList.contains('selected') &&
            Number(getComputedStyle(dimmed).opacity) > 0.9 &&
            document.querySelector('#treePane .review-current')?.dataset.id === '${unratedFrozen.id}'
          );
        })()`),
      "Selected dimmed row during Review un-dims while review bookmark stays parked"
    );
    await page.press("Delete");
    await waitFor(
      () =>
        page.evaluate(`(() => {
          return !document.querySelector('#treePane .row[data-id="${ratedFrozen.id}"]') &&
            Boolean(document.querySelector('#treePane .row[data-id="${unratedFrozen.id}"].review-current'));
        })()`),
      "Delete during Review removes the selected dimmed row and preserves the review bookmark"
    );
    await page.press(" ");
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${unratedFrozen.id}"]')?.classList.contains('selected')`
        ),
      "Space snaps selection back onto the review agenda cursor"
    );

    await page.press("Escape");
    await waitFor(() => page.evaluate(`!document.querySelector('#treePane')?.classList.contains('review-mode')`), "Review mode exited");

    // Mark taskC's forked agent Settled + taskC Done, and archive both via Archive Settled modal
    await page.click(`#treePane .row[data-id="${taskC}"] .agent-pill-state`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.agent-state-menu'))`), "taskC agent state menu");
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.agent-state-menu .agent-state-menu-item')].find(
        (b) => b.querySelector('.agent-state-menu-label')?.textContent?.trim() === 'Settled'
      );
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskC}"] .agent-pill')?.classList.contains('state-settled')`),
      "forked agent marked Settled"
    );
    await setStatusViaMenu(taskC, "Done");
    // Link unratedReady -> taskC (Done blocker under Smoke Project) so we verify archived blockers do not draw arrows to their parent folder
    await page.click(`#treePane .row[data-id="${unratedReady.id}"] .dep-toggle`);
    await waitFor(() => page.evaluate(`Boolean(document.querySelector('.linking-banner'))`), "dep linking banner for unratedReady -> taskC");
    await page.click(`#treePane .row[data-id="${taskC}"] .row-title`);
    await waitFor(() => page.evaluate(`!document.querySelector('.linking-banner')`), "unratedReady linked to taskC");
    await page.click(`#treePane .row[data-id="${unratedReady.id}"] .row-title`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.dep-arrows-overlay .dep-arrow.blocker[data-target-id="${taskC}"]'))`),
      "resolved blocker arrow from taskC to unratedReady rendered before archiving"
    );
    await waitFor(
      () => page.evaluate(`!document.querySelector('.archive-settled-btn').disabled`),
      "Archive Settled button enabled"
    );
    await page.click(".archive-settled-btn");
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.archive-modal')) &&
           Boolean(document.querySelector('.archive-stat-pill.agent')) &&
           Boolean(document.querySelector('[data-testid="archive-org-summary"]'))`
        ),
      "Archive Settled modal opened showing settled item + settled agent + org activity summary"
    );
    await page.click(".archive-modal .archive-modal-footer button.primary, .archive-modal .tandem-btn.primary");
    await waitFor(
      () => page.evaluate(`!document.querySelector('.archive-modal') && !document.querySelector('#treePane .row[data-id="${taskC}"]')`),
      "taskC and its settled agent archived"
    );
    // Archived blocker (taskC) must not draw a line from Smoke Project to unratedReady, nor archived dependant from taskA to Smoke Project
    await page.click(`#treePane .row[data-id="${unratedReady.id}"] .row-title`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${unratedReady.id}"]')?.classList.contains('selected')`),
      "unratedReady selected after archiving blocker taskC"
    );
    await page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    assert.equal(
      await page.evaluate(`document.querySelectorAll('.dep-arrows-overlay .dep-arrow, .dep-arrows-overlay .dep-focal-badge').length`),
      0,
      "Archived blocker must not render a dependency line or blocked badge pointing to its folder parent"
    );
    await page.click(`#treePane .row[data-id="${taskA}"] .row-title`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('selected')`),
      "taskA selected after archiving dependant taskC"
    );
    await page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    assert.equal(
      await page.evaluate(`document.querySelectorAll('.dep-arrows-overlay .dep-arrow').length`),
      0,
      "Archived dependant must not render a dependency line pointing to its folder parent"
    );
    const cmdsAfterArchive = await fetch(`${fakeT3Url}/__fake_t3__/commands`).then((r) => r.json());
    assert.ok(
      cmdsAfterArchive.some((c) => c.type === "thread.archive"),
      "Archive Settled dispatched thread.archive for settled agent"
    );

    // Toggle Archive section & restore taskC
    await page.click(".archive-toggle-btn");
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.archive-section')) && document.querySelector('.archive-section').textContent.includes('Write release notes')`),
      "Archive section displays archived taskC"
    );
    await page.click(".archive-row .archive-action-btn.restore");
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${taskC}"]'))`),
      "taskC restored from Archive"
    );
    await page.click(`#treePane .row[data-id="${unratedReady.id}"] .row-title`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.dep-arrows-overlay .dep-arrow.blocker[data-target-id="${taskC}"]'))`),
      "blocker arrow reappeared after restoring taskC from Archive"
    );
    await page.click(".archive-toggle-btn");

    // Settled issue in Buffer must also be picked up for Archive Settled celebration & archived cleanly
    const bufSettled = await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({
        title: "Settled in buffer",
        parent_id: "__buffer_root__",
        status: "done",
      }),
    });
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('[data-buffer-entity-id="${bufSettled.id}"]'))`),
      "settled issue rendered in Buffer"
    );
    await waitFor(
      () => page.evaluate(`!document.querySelector('.archive-settled-btn').disabled`),
      "Archive Settled button enabled for settled Buffer issue"
    );
    await page.click(".archive-settled-btn");
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const rows = [...document.querySelectorAll('.archive-modal .archive-modal-row')];
          return rows.some(
            (r) =>
              r.querySelector('.archive-modal-row-title')?.textContent?.trim() === 'Settled in buffer' &&
              r.querySelector('.archive-modal-row-chain')?.textContent?.trim() === 'Buffer'
          );
        })()`),
      "Archive Settled modal lists settled Buffer issue with Buffer chain"
    );
    await page.click(".archive-modal .archive-confirm-btn");
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.archive-modal') && !document.querySelector('[data-buffer-entity-id="${bufSettled.id}"]')`
        ),
      "settled Buffer issue archived out of Buffer"
    );
    await page.click(".archive-toggle-btn");
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.archive-section')) && document.querySelector('.archive-section').textContent.includes('Settled in buffer')`
        ),
      "Archive section displays archived Buffer issue"
    );
    await page.click(".archive-toggle-btn");
    step("9. Review Mode, Archive Settled modal & Archive restore");

    // 10. Settings Modal -> ConfigStore sync to settings.json on disk
    await page.click('.tree-header button[aria-label="Settings"]');
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.settings-modal')) && document.querySelector('.settings-sync-pill')?.classList.contains('online')`),
      "Settings modal opened and ConfigStore synced"
    );
    await page.evaluate(`(() => {
      const card = [...document.querySelectorAll('.settings-choice-card')].find((c) => c.textContent.includes('T3 Code'));
      card.click();
      const wsSel = document.querySelector('#settings-default-t3-workspace');
      if (!wsSel) throw new Error('Default T3 Workspace select missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(wsSel, 'proj-smoke-1');
      wsSel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(async () => {
      const raw = await fs.readFile(path.join(dataDir, "settings.json"), "utf8").catch(() => "");
      return raw.includes('"t3"') && raw.includes('"proj-smoke-1"');
    }, "settings.json persisted thread_open_target=t3 and default_t3_project_id=proj-smoke-1");
    await page.press("Escape");
    await waitFor(() => page.evaluate(`!document.querySelector('.settings-modal')`), "Settings modal closed");

    // Verify clicking an agent pill now routes to T3 desktop (not chat-window) per updated setting!
    await page.click(`#treePane .row[data-id="${taskA}"] .agent-pill-body`);
    await waitFor(async () => {
      const lines = (await fs.readFile(opensLog, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      return lines.some((e) => e.kind === "t3-desktop" && e.url.includes("th-smoke-1"));
    }, "agent pill click routed to T3 desktop per thread_open_target=t3");
    step("10. Settings modal, ConfigStore persistence & threadOpenTarget routing");

    // 11. Full Server Restart & Browser Reload Persistence Check (SQLite WAL + settings.json)
    await serverProc.stop();
    serverProc = null;
    await startTriageServer();

    await page.navigate(baseUrl);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.conn-dot.online')) &&
           Boolean(document.querySelector('#treePane .row[data-id="${projectId}"]')) &&
           Boolean(document.querySelector('#treePane .row[data-id="${taskA}"]')) &&
           document.querySelectorAll('#treePane .row[data-id="${taskA}"] .tomato-grid-icon').length === 3 &&
           document.querySelector('#treePane .row[data-id="${taskA}"] .agent-pill-title')?.textContent === 'Alpha Renamed' &&
           Boolean(document.querySelector('.buffer-list [data-buffer-entity-id="th-smoke-2"]'))`
        ),
      "full state restored after TriageTree server restart"
    );
    // Check settings persisted across restart too
    await page.click('.tree-header button[aria-label="Settings"]');
    await waitFor(
      () =>
        page.evaluate(
          `[...document.querySelectorAll('.settings-choice-card')].find((c) => c.textContent.includes('T3 Code'))?.getAttribute('aria-checked') === 'true'`
        ),
      "Settings thread_open_target=t3 survived server restart"
    );
    await page.press("Escape");
    step("12. Full server restart + browser reload SQLite & settings.json persistence");

    // 12b. Project Worktree Lock, Next-Action Queue UI, Popover & Arced SVG Overlay
    const wtRepoDir = path.join(tmpDir, "wt-lock-repo");
    await fs.mkdir(wtRepoDir, { recursive: true });
    const wtProj = await apiJson("/api/folders", {
      method: "POST",
      body: JSON.stringify({ title: "WT Lock Project", is_project: true }),
    });
    const wtIssue1 = await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({ title: "WT Lock One", parent_id: wtProj.id, status: "ready" }),
    });
    const wtIssue2 = await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({ title: "WT Lock Two", parent_id: wtProj.id, status: "ready" }),
    });
    await apiJson(`/api/items/${wtIssue1.id}/assign-new-agent`, {
      method: "POST",
      body: JSON.stringify({ title: "WtAlpha", notify: false }),
    });
    await apiJson(`/api/items/${wtIssue2.id}/assign-new-agent`, {
      method: "POST",
      body: JSON.stringify({ title: "WtBeta", notify: false }),
    });

    // Without a bound repo, WT Lock Project must NOT render a fake worktree badge
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${wtProj.id}"]')) &&
           !document.querySelector('#treePane .row[data-id="${wtProj.id}"] .project-wt-badge')`
        ),
      "unbound WT Lock Project rendered with no worktree badge"
    );

    // Bind a local repo path -> worktree badge & locking activate
    await apiJson(`/api/projects/${wtProj.id}/workspace`, {
      method: "PUT",
      body: JSON.stringify({ repo_path: wtRepoDir }),
    });

    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${wtProj.id}"] .project-wt-badge')) &&
           document.querySelector('#treePane .row[data-id="${wtIssue1.id}"] .agent-dispatch-main')?.textContent.includes('Implement') &&
           document.querySelector('#treePane .row[data-id="${wtIssue2.id}"] .agent-dispatch-main')?.textContent.includes('Implement')`
        ),
      "worktree badge and Implement buttons rendered for WT Lock Project"
    );

    // Click Implement on WT Lock One -> locks worktree, draws SVG arc, switches WT Lock Two to Queue Implement
    await page.click(`#treePane .row[data-id="${wtIssue1.id}"] .agent-dispatch-main`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${wtProj.id}"] .project-wt-badge.is-locked')) &&
           document.querySelectorAll('.worktree-links-overlay path').length >= 1 &&
           document.querySelector('#treePane .row[data-id="${wtIssue2.id}"] .agent-dispatch-main')?.textContent.includes('Queue Implement')`
        ),
      "worktree locked, arced SVG path drawn, and sibling button switched to Queue Implement"
    );

    // Click Queue Implement on WT Lock Two -> shows #1 Queued · Implement & +1 badge
    await page.click(`#treePane .row[data-id="${wtIssue2.id}"] .agent-dispatch-main`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${wtIssue2.id}"] .agent-dispatch-split.is-queued')?.textContent.includes('#1') &&
           document.querySelector('#treePane .row[data-id="${wtProj.id}"] .project-wt-queue-count')?.textContent === '+1'`
        ),
      "WT Lock Two queued at #1 and Project badge shows +1"
    );

    // Click locked worktree badge -> popover shows active lock + queue; click Unlock -> WT Lock Two auto-drains
    await page.click(`#treePane .row[data-id="${wtProj.id}"] .project-wt-badge.is-locked`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.worktree-popover')) &&
           document.querySelector('#treePane .row[data-id="${wtProj.id}"] .project-wt-badge.is-locked')?.getAttribute('aria-expanded') === 'true' &&
           document.querySelector('.worktree-popover')?.textContent.includes('WT Lock One') &&
           document.querySelector('.worktree-popover')?.textContent.includes('WT Lock Two')`
        ),
      "WorktreePopover shows active lock holder and queued issue"
    );
    // Scrolling the tree pane must NOT dismiss the WorktreePopover
    await page.evaluate(`(() => {
      const pane = document.getElementById('treePane');
      if (pane) {
        pane.scrollTop = Math.max(0, pane.scrollTop + 40);
        pane.dispatchEvent(new Event('scroll', { bubbles: false }));
      }
      window.dispatchEvent(new Event('scroll'));
    })()`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.worktree-popover'))`),
      "WorktreePopover stays open on page scroll"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.worktree-popover button')].find(
        (b) => b.textContent.trim() === 'Unlock'
      );
      if (!btn) throw new Error('Unlock button not found');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${wtIssue2.id}"] .agent-dispatch-split.is-queued') &&
           Boolean(document.querySelector('#treePane .row[data-id="${wtIssue2.id}"] .status-menu-btn.state-in-progress')) &&
           Boolean(document.querySelector('#treePane .row[data-id="${wtProj.id}"] .project-wt-badge.is-locked'))`
        ),
      "Unlocking auto-drained WT Lock Two into in-progress and claimed the worktree lock"
    );
    // Clicking the same worktree badge again toggles the popover closed
    await page.click(`#treePane .row[data-id="${wtProj.id}"] .project-wt-badge.is-locked`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.worktree-popover') &&
           document.querySelector('#treePane .row[data-id="${wtProj.id}"] .project-wt-badge.is-locked')?.getAttribute('aria-expanded') === 'false'`
        ),
      "Clicking the worktree badge again toggles WorktreePopover closed"
    );
    step("12b. Worktree badge, lock, SVG arc overlay, Queue Implement & auto-drain popover");

    // 12c. Project row background: upload via DetailPane, framing modal Apply, Save, reload persistence & Remove
    await page.evaluate(`(() => {
      const row = document.querySelector('#treePane .row[data-id="${wtProj.id}"] .row-main');
      if (!row) throw new Error('wtProj row not found');
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.detail-pane .detail-bg-section input[type="file"]'))`
        ),
      "DetailPane Row Background section visible for Project"
    );
    await page.evaluate(`(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 80;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#182438';
      ctx.fillRect(0, 0, 160, 80);
      ctx.fillStyle = '#3b82f6';
      ctx.fillRect(20, 20, 120, 40);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const file = new File([blob], 'banner.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.querySelector('.detail-pane .detail-bg-section input[type="file"]');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.bg-framing-modal .bg-live-row-preview-wrap .row.has-bg'))`
        ),
      "ProjectBackgroundModal opened with live full-row preview"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.bg-framing-modal button')].find(
        (b) => b.textContent.trim() === 'Apply'
      );
      if (!btn) throw new Error('Apply button not found');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.bg-framing-modal') &&
           Boolean(document.querySelector('.detail-pane .detail-bg-thumb.has-bg')) &&
           [...document.querySelectorAll('.detail-pane .detail-bg-section button')].some(
             (b) => b.textContent.trim() === 'Copy'
           )`
        ),
      "Framing modal closed and DetailPane shows live background thumbnail + Copy button"
    );
    // Verify Copy button writes a PNG ClipboardItem and shows Copied feedback
    await page.evaluate(`(() => {
      window.__copiedCoverTypes = null;
      const origWrite = navigator.clipboard?.write?.bind(navigator.clipboard);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          ...navigator.clipboard,
          write: async (items) => {
            window.__copiedCoverTypes = items.flatMap((it) => it.types);
            const first = items[0];
            if (first && first.types.includes('image/png')) {
              const blob = await first.getType('image/png');
              window.__copiedCoverSize = blob.size;
            }
          },
          __origWrite: origWrite,
        },
      });
      const copyBtn = [...document.querySelectorAll('.detail-pane .detail-bg-section button')].find(
        (b) => b.textContent.trim() === 'Copy'
      );
      copyBtn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `Array.isArray(window.__copiedCoverTypes) &&
           window.__copiedCoverTypes.includes('image/png') &&
           window.__copiedCoverSize > 0 &&
           [...document.querySelectorAll('.detail-pane .detail-bg-section button')].some(
             (b) => b.textContent.trim() === 'Copied'
           )`
        ),
      "Cover Copy button wrote PNG image to clipboard and flashed Copied feedback"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .detail-footer button')].find(
        (b) => b.textContent.trim().startsWith('Save')
      );
      if (!btn || btn.disabled) throw new Error('Save button not enabled');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `(() => {
            const row = document.querySelector('#treePane .row[data-id="${wtProj.id}"].has-bg');
            const regularRow = document.querySelector('#treePane .row:not(.has-bg):not(.review-current)');
            const bgLayer = row?.querySelector('.row-bg-layer');
            const gutter = row?.querySelector('.row-select-col');
            const bgImg = row?.querySelector('.row-bg-image');
            const opacity = bgImg ? Number.parseFloat(bgImg.style.opacity || '1') : 1;
            const h = row ? row.getBoundingClientRect().height : 0;
            const regH = regularRow ? regularRow.getBoundingClientRect().height : 36;
            const bgLeft = bgLayer ? bgLayer.getBoundingClientRect().left : -1;
            const gutterRight = gutter ? gutter.getBoundingClientRect().right : -1;
            return Boolean(
              row &&
              Math.abs(h - regH) < 0.5 &&
              Math.abs(h - 36) <= 1 &&
              bgLayer &&
              gutter &&
              bgLeft >= gutterRight - 0.5 &&
              bgImg &&
              bgImg.style.backgroundImage.includes('/api/blobs/') &&
              opacity > 0.1 &&
              opacity < 0.9
            );
          })()`
        ),
      "Project row renders cover starting after selection column at standard 36px height"
    );

    // Reload page and confirm background persists from SivKit/SQLite + BlobStore
    await page.evaluate(`location.reload()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${wtProj.id}"].has-bg .row-bg-image'))`
        ),
      "Project row background persisted across page reload"
    );

    // Re-open DetailPane, Remove background, Save -> .has-bg cleared
    await page.evaluate(`(() => {
      const row = document.querySelector('#treePane .row[data-id="${wtProj.id}"] .row-main');
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    })()`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.detail-pane .detail-bg-thumb'))`),
      "DetailPane reopened with Remove button"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .detail-bg-section button')].find(
        (b) => b.textContent.trim() === 'Remove'
      );
      if (!btn) throw new Error('Remove button not found');
      btn.click();
    })()`);
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .detail-footer button')].find(
        (b) => b.textContent.trim().startsWith('Save')
      );
      if (!btn || btn.disabled) throw new Error('Save button not enabled after Remove');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${wtProj.id}"]:not(.has-bg)'))`
        ),
      "Project row background removed cleanly"
    );
    // Plain folder cover support + root-level issue regular font-weight vs bold folder/project
    const plainFolder = await apiJson("/api/folders", {
      method: "POST",
      body: JSON.stringify({
        title: "Illustrated Plain Folder",
        is_project: false,
      }),
    });
    const rootIssue = await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({
        title: "Root-level regular issue",
      }),
    });
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${plainFolder.id}"]') &&
                   document.querySelector('#treePane .row[data-id="${rootIssue.id}"]'))`
        ),
      "Plain folder and root-level issue rendered in tree"
    );
    const rootWeights = await page.evaluate(`(() => {
      const issueTitle = document.querySelector('#treePane .row[data-id="${rootIssue.id}"] .row-title');
      const folderTitle = document.querySelector('#treePane .row[data-id="${plainFolder.id}"] .row-title');
      const projTitle = document.querySelector('#treePane .row[data-id="${wtProj.id}"] .row-title');
      return {
        issueWeight: Number.parseInt(getComputedStyle(issueTitle).fontWeight, 10),
        folderWeight: Number.parseInt(getComputedStyle(folderTitle).fontWeight, 10),
        projWeight: Number.parseInt(getComputedStyle(projTitle).fontWeight, 10),
      };
    })()`);
    assert.equal(rootWeights.issueWeight, 400, "Root-level issue title must use regular font-weight");
    assert.equal(rootWeights.folderWeight, 600, "Folder title must be bold");
    assert.equal(rootWeights.projWeight, 600, "Project title must be bold");

    await page.evaluate(`(() => {
      const row = document.querySelector('#treePane .row[data-id="${plainFolder.id}"] .row-main');
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.detail-pane .detail-bg-section input[type="file"]')) &&
           !document.querySelector('.detail-pane [data-detail-field="t3-workspace"]') &&
           !document.querySelector('.detail-pane [data-detail-field="git-repo"]')`
        ),
      "Plain folder DetailPane shows Cover section without Project workspace/repo fields"
    );
    await page.evaluate(`(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 80;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#2d4a3e';
      ctx.fillRect(0, 0, 160, 80);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const file = new File([blob], 'folder-cover.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.querySelector('.detail-pane .detail-bg-section input[type="file"]');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.bg-framing-modal .bg-live-row-preview-wrap .row.has-bg')) &&
           !document.querySelector('.bg-framing-modal .project-worktree-badges')`
        ),
      "Folder cover modal opened without Project worktree preview badge"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.bg-framing-modal button')].find(
        (b) => b.textContent.trim() === 'Apply'
      );
      if (!btn) throw new Error('Apply button not found');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.bg-framing-modal') &&
           Boolean(document.querySelector('.detail-pane .detail-bg-thumb.has-bg'))`
        ),
      "Folder cover framing modal applied"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .detail-footer button')].find(
        (b) => b.textContent.trim().startsWith('Save')
      );
      if (!btn || btn.disabled) throw new Error('Save button not enabled for plain folder cover');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `(() => {
            const row = document.querySelector('#treePane .row[data-id="${plainFolder.id}"].has-bg:not(.is-project)');
            const bgLayer = row?.querySelector('.row-bg-layer');
            const gutter = row?.querySelector('.row-select-col');
            return Boolean(
              row &&
              bgLayer &&
              gutter &&
              bgLayer.getBoundingClientRect().left >= gutter.getBoundingClientRect().right - 0.5 &&
              row.querySelector('.row-bg-image')?.style.backgroundImage.includes('/api/blobs/')
            );
          })()`
        ),
      "Plain folder renders cover starting after selection column"
    );

    // Collapsed non-project folders (root and nested) aggregate child status icons like projects
    const plainSubFolder = await apiJson("/api/folders", {
      method: "POST",
      body: JSON.stringify({
        title: "Plain Nested Folder",
        parent_id: plainFolder.id,
        is_project: false,
      }),
    });
    const pfReview = await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({
        title: "Folder review child",
        parent_id: plainSubFolder.id,
        status: "review-needed",
      }),
    });
    const pfReady = await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({
        title: "Folder ready child",
        parent_id: plainSubFolder.id,
        status: "ready",
      }),
    });
    const pfDraft = await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({
        title: "Folder draft child",
        parent_id: plainSubFolder.id,
      }),
    });
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${pfReview.id}"]') &&
                   document.querySelector('#treePane .row[data-id="${pfReady.id}"]') &&
                   document.querySelector('#treePane .row[data-id="${pfDraft.id}"]'))`
        ),
      "Plain folder nested children rendered"
    );
    const expandedPlainFolderHeight = await page.evaluate(
      `Math.round(document.querySelector('#treePane .row[data-id="${plainFolder.id}"]')?.getBoundingClientRect().height || 0)`
    );
    await page.click(`#treePane .row[data-id="${plainFolder.id}"] .chevron`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${plainSubFolder.id}"]') &&
           Boolean(document.querySelector('#treePane .row[data-id="${plainFolder.id}"]:not(.is-project) .project-status-rollup'))`
        ),
      "Collapsed plain folder hides descendants and renders status rollup"
    );
    const folderRollupCheck = await page.evaluate(`(() => {
      const row = document.querySelector('#treePane .row[data-id="${plainFolder.id}"]:not(.is-project)');
      const rollup = row?.querySelector('.project-status-rollup');
      const grid = rollup?.querySelector('.project-status-grid');
      const chips = [...(rollup?.querySelectorAll('.project-status-chip') || [])];
      const classes = chips.map((c) => [...c.classList].find((k) => k.startsWith('state-')));
      const revIdx = classes.indexOf('state-review-needed');
      const readyIdx = classes.indexOf('state-ready');
      const draftIdx = classes.indexOf('state-draft');
      const rowHeight = Math.round(row?.getBoundingClientRect().height || 0);
      const fitsWidth = Boolean(rollup && grid && grid.getBoundingClientRect().width <= rollup.getBoundingClientRect().width + 1);
      return {
        count: chips.length,
        ordered: revIdx === 0 && readyIdx === 1 && draftIdx === 2,
        sameHeight: Math.abs(rowHeight - ${expandedPlainFolderHeight}) <= 1,
        fitsWidth,
      };
    })()`);
    assert.deepEqual(
      folderRollupCheck,
      { count: 3, ordered: true, sameHeight: true, fitsWidth: true },
      "Collapsed plain folder must aggregate ordered descendant status indicators within row height & width"
    );
    await page.click(`#treePane .row[data-id="${plainFolder.id}"] .project-status-chip.state-review-needed`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${pfReview.id}"]')) &&
           document.querySelector('#treePane .row[data-id="${pfReview.id}"]')?.classList.contains('selected') &&
           !document.querySelector('#treePane .row[data-id="${plainFolder.id}"] .project-status-rollup')`
        ),
      "Clicking collapsed plain folder status chip expands folder, selects descendant, and hides rollup"
    );
    // Nested plain folder also aggregates status icons when collapsed
    await page.click(`#treePane .row[data-id="${plainSubFolder.id}"] .chevron`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${pfReview.id}"]') &&
           document.querySelectorAll('#treePane .row[data-id="${plainSubFolder.id}"]:not(.is-project) .project-status-chip').length === 3`
        ),
      "Collapsed nested plain folder renders child status rollup"
    );
    // Clean up temporary nested folder and children (click gutter so rollup chips aren't hit)
    await page.click(`#treePane .row[data-id="${plainSubFolder.id}"] .row-select-col`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${plainSubFolder.id}"]')?.classList.contains('selected')`),
      "Temporary plain nested folder selected for cleanup"
    );
    await page.press("Delete");
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${plainSubFolder.id}"]')`),
      "Temporary plain nested folder cleaned up"
    );
    step("12c. Project & folder cover upload, non-gutter render, root issue weight, folder status rollup, reload & remove");

    // 12d. Theme switching (Light / Dark / Auto) via SettingsModal & persistence across reload
    await page.click('button[aria-label="Settings"]');
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.settings-modal [data-theme-option="dark"]'))`),
      "SettingsModal opened with Appearance theme options"
    );
    await page.click('.settings-modal [data-theme-option="dark"]');
    await waitFor(
      () =>
        page.evaluate(
          `document.documentElement.dataset.theme === 'dark' &&
           getComputedStyle(document.body).backgroundColor === 'rgb(19, 22, 28)'`
        ),
      "Switching to Dark theme updates data-theme and cool-slate surface tokens"
    );
    await page.press("Escape");
    await page.evaluate(`location.reload()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row')) &&
           document.documentElement.dataset.theme === 'dark' &&
           getComputedStyle(document.body).backgroundColor === 'rgb(19, 22, 28)'`
        ),
      "Dark theme preference persisted across page reload"
    );
    await page.click('button[aria-label="Settings"]');
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.settings-modal [data-theme-option="light"]'))`),
      "SettingsModal reopened after reload"
    );
    await page.click('.settings-modal [data-theme-option="light"]');
    await waitFor(
      () =>
        page.evaluate(
          `document.documentElement.dataset.theme === 'light' &&
           getComputedStyle(document.body).backgroundColor === 'rgb(255, 255, 255)'`
        ),
      "Switching back to Light theme restores light surface tokens"
    );
    await page.press("Escape");
    step("12d. Light/Dark theme switching via SettingsModal & reload persistence");

    // 12e. Organization/review action tracking: increment, ignore Undo/Redo, persist across reload, show in Archive Settled & reset
    const archiveBtnEnabledBefore12e = await page.evaluate(
      `!document.querySelector('.archive-settled-btn')?.disabled`
    );
    if (archiveBtnEnabledBefore12e) {
      await page.click(".archive-settled-btn");
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('.archive-modal'))`),
        "Archive Settled modal opened to establish clean baseline"
      );
      await page.click(".archive-modal .archive-confirm-btn");
      await waitFor(
        () =>
          page.evaluate(
            `!document.querySelector('.archive-modal') && Boolean(document.querySelector('.archive-settled-btn')?.disabled)`
          ),
        "Baseline settled and Archive Settled button disabled"
      );
    }

    // Perform 1 importance rating (+1 importance_rated), then Undo + Redo (must NOT add counts), then toggle freeze twice (+2 triaged)
    await page.click(`#treePane .row[data-id="${taskA}"] .row-title`);
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('selected')`),
      "taskA selected for org stats check"
    );
    await page.press("5");
    await waitFor(
      () => page.evaluate(`!document.querySelector('.archive-settled-btn')?.disabled`),
      "Archive Settled button enabled after rating importance"
    );
    await page.press("z", { ctrl: true });
    await page.evaluate(`new Promise((r) => setTimeout(r, 120))`);
    await page.press("z", { ctrl: true, shift: true });
    await page.evaluate(`new Promise((r) => setTimeout(r, 120))`);
    await page.press("f");
    await waitFor(
      () => page.evaluate(`document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('is-frozen')`),
      "taskA frozen via shortcut"
    );
    await page.press("f");
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane .row[data-id="${taskA}"]')?.classList.contains('is-frozen')`),
      "taskA unfrozen via shortcut"
    );

    // Reload page and confirm org stats persisted from SQLite and display accurately in Archive Settled modal
    await page.evaluate(`location.reload()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${taskA}"]')) &&
           !document.querySelector('.archive-settled-btn')?.disabled`
        ),
      "Org activity stats persisted across page reload"
    );
    await page.click(".archive-settled-btn");
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const summary = document.querySelector('[data-testid="archive-org-summary"]');
          const total = document.querySelector('[data-testid="archive-org-total"]')?.textContent?.trim();
          const rated = document.querySelector('[data-org-category="importance_rated"] .archive-org-pill-count')?.textContent?.trim();
          const triaged = document.querySelector('[data-org-category="triaged"] .archive-org-pill-count')?.textContent?.trim();
          return Boolean(summary) && total === '3 actions' && rated === '1' && triaged === '2';
        })()`),
      "Archive Settled modal displays persisted org action total and category pills (without counting Undo/Redo)"
    );
    await page.click(".archive-modal .archive-confirm-btn");
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.archive-modal') && Boolean(document.querySelector('.archive-settled-btn')?.disabled)`
        ),
      "Archive Settled confirm reset org activity stats"
    );
    await page.evaluate(`location.reload()`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('#treePane .row[data-id="${taskA}"]')) &&
           Boolean(document.querySelector('.archive-settled-btn')?.disabled)`
        ),
      "Reset org activity stats stayed cleared across reload"
    );
    step("12e. Organization/review action tracking, Undo/Redo exclusion, reload persistence & settle reset");

    // 12f. Priority Queue prism, folder collapsing, midpoint nudging, Skip for today, Horizon switch & Spread
    {
    const prismFolder = (
      await apiJson("/api/folders", {
        method: "POST",
        body: JSON.stringify({
          title: "Prism Smoke Folder",
          importance: 3.0,
        }),
      })
    ).id;
    const prismUnratedA = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ parent_id: prismFolder, title: "Prism Unrated A" }),
      })
    ).id;
    const prismUnratedB = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ parent_id: prismFolder, title: "Prism Unrated B" }),
      })
    ).id;
    const prismRatedC = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({
          parent_id: prismFolder,
          title: "Prism Rated C",
          importance: 2.0,
        }),
      })
    ).id;

    // Open Priority pane if collapsed
    const prioCollapsed12f = await page.evaluate(
      `Boolean(document.querySelector('.priority-pane.collapsed')) || !document.querySelector('.priority-pane')`
    );
    if (prioCollapsed12f) {
      await page.click('.hdr-btn[title*="Priority"]');
    }
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const folderCard = document.querySelector('.priority-card[data-id="${prismFolder}"]');
          const ratedCard = document.querySelector('.priority-card[data-id="${prismRatedC}"]');
          const unratedACard = document.querySelector('.priority-card[data-id="${prismUnratedA}"]');
          const unratedBCard = document.querySelector('.priority-card[data-id="${prismUnratedB}"]');
          if (!folderCard || !ratedCard || unratedACard || unratedBCard) return false;
          const folderImp = folderCard.querySelector('.priority-imp-pill')?.textContent?.trim();
          const ratedImp = ratedCard.querySelector('.priority-imp-pill')?.textContent?.trim();
          return folderCard.classList.contains('is-folder-entry') &&
            folderCard.textContent.includes('Folder · 2') &&
            folderImp === '3.0' &&
            ratedImp === '6.0';
        })()`),
      "Priority Queue collapsed unrated children into Folder card (+2) and multiplied rated child to 6.0"
    );

    // Select Folder card and nudge down -> verify its importance drops and rated child's multiplied score drops too
    await page.click(`.priority-card[data-id="${prismFolder}"]`);
    await waitFor(
      () =>
        page.evaluate(
          `Boolean(document.querySelector('.priority-card[data-id="${prismFolder}"] .priority-nudge-controls'))`
        ),
      "Nudge controls shown on selected Folder card"
    );
    const beforeNudgeFolderImp = await page.evaluate(
      `parseFloat(document.querySelector('.priority-card[data-id="${prismFolder}"] .priority-imp-pill')?.textContent || '0')`
    );
    await page.evaluate(`(() => {
      const btns = [...document.querySelectorAll('.priority-card[data-id="${prismFolder}"] .priority-nudge-btn')];
      const down = btns[1];
      if (!down || down.disabled) throw new Error('Nudge down button missing/disabled');
      down.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const cur = parseFloat(document.querySelector('.priority-card[data-id="${prismFolder}"] .priority-imp-pill')?.textContent || '0');
          const child = parseFloat(document.querySelector('.priority-card[data-id="${prismRatedC}"] .priority-imp-pill')?.textContent || '0');
          return cur > 0 && cur < ${beforeNudgeFolderImp} && Math.abs(child - cur * 2) < 0.25;
        })()`),
      "Folder nudge down updated Folder and propagated prism score to rated child"
    );

    // Right-click rated child -> Skip for today -> switch Horizon to 'today' -> moves to Leeway (upcoming) zone
    await page.rightClick(`.priority-card[data-id="${prismRatedC}"]`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.priority-ctx-menu'))`),
      "Priority card context menu opened"
    );
    await page.evaluate(`(() => {
      const item = [...document.querySelectorAll('.priority-ctx-menu .status-menu-item')]
        .find((b) => b.textContent?.includes('Skip for today'));
      if (!item) throw new Error('Skip for today menu item not found');
      item.click();
    })()`);
    await page.evaluate(`(() => {
      const sel = document.querySelector('.hdr-horizon-select');
      if (!sel) throw new Error('Horizon select missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'today');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.priority-card[data-id="${prismRatedC}"]')?.getAttribute('data-zone') === 'upcoming'`
        ),
      "Skip for today moved card into Leeway/upcoming zone under Today horizon"
    );
    await page.evaluate(`(() => {
      const sel = document.querySelector('.hdr-horizon-select');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, '2w');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.priority-card[data-id="${prismRatedC}"]')?.getAttribute('data-zone') === 'actionable'`
        ),
      "Restoring 2w horizon returned tomorrow-leeway card to Actionable zone"
    );

    // Click Spread -> effective order (prismRatedC > prismFolder) must stay intact
    await page.click(".col-norm-btn");
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const cards = [...document.querySelectorAll('.priority-card[data-zone="actionable"]')].map(c => c.getAttribute('data-id'));
          const iRated = cards.indexOf('${prismRatedC}');
          const iFolder = cards.indexOf('${prismFolder}');
          return iRated >= 0 && iFolder >= 0 && iRated < iFolder;
        })()`),
      "Spread preserved effective Priority Queue ordering"
    );
    step("12f. Priority Queue prism collapsing, Folder nudge, Skip for today, Horizon switch & Spread");
    }

    // 12g. DetailPane atomic kind conversions (Note -> Issue -> Periodic -> Project), metadata, discard & Undo/Redo
    {
    const convNote = (
      await apiJson("/api/notes", {
        method: "POST",
        body: JSON.stringify({ parent_id: projectId, text: "Convertible Smoke Note" }),
      })
    ).id;
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${convNote}"]'))`),
      "Convertible note rendered in tree"
    );
    await page.dblclick(`#treePane .row[data-id="${convNote}"] .row-title`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.detail-header-title')?.textContent?.trim() === 'Note'`
        ),
      "DetailPane opened on Note"
    );

    // Convert Note -> Issue + add metadata 'owner=qa' + Ctrl+S
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .ctx-chip')].find(b => b.textContent?.trim() === 'Issue');
      if (!btn) throw new Error('Issue kind chip not found');
      btn.click();
    })()`);
    await page.click('.detail-pane input[placeholder="key (e.g. repo)"]');
    await page.type("owner");
    await page.click('.detail-pane input[placeholder="value"]');
    await page.type("qa");
    await page.press("Enter");
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.detail-pane .detail-unsaved-badge'))`),
      "Unsaved badge shown before Ctrl+S"
    );
    await page.press("s", { ctrl: true });
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.detail-pane') &&
           !document.querySelector('#treePane .row[data-id="${convNote}"]')?.classList.contains('is-note')`
        ),
      "Saved Note -> Issue conversion and closed DetailPane"
    );

    // Reopen via `e` shortcut, confirm Issue + persisted metadata, then convert Issue -> Periodic
    await page.press("e");
    await waitFor(
      () =>
        page.evaluate(`(() => {
          const hdr = document.querySelector('.detail-header-title')?.textContent?.trim();
          const hasMeta = [...document.querySelectorAll('.detail-meta-row')].some(
            r => r.querySelector('.detail-meta-key')?.textContent === 'owner' &&
                 r.querySelector('.detail-meta-val')?.textContent === 'qa'
          );
          return hdr === 'Issue' && hasMeta && !document.querySelector('.detail-unsaved-badge');
        })()`),
      "Reopened DetailPane shows Issue with persisted metadata"
    );

    // Convert Issue -> Periodic
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .ctx-chip')].find(b => b.textContent?.trim() === 'Periodic');
      if (!btn) throw new Error('Periodic kind chip not found');
      btn.click();
    })()`);
    await page.press("s", { ctrl: true });
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.detail-pane') &&
           document.querySelector('#treePane .row[data-id="${convNote}"]')?.classList.contains('is-periodic-host')`
        ),
      "Saved Issue -> Periodic conversion"
    );

    // Reopen and convert Periodic -> Project
    await page.press("e");
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.detail-header-title')?.textContent?.trim() === 'Periodic'`
        ),
      "Reopened DetailPane on Periodic"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane .ctx-chip')].find(b => b.textContent?.trim() === 'Project');
      if (!btn) throw new Error('Project kind chip not found');
      btn.click();
    })()`);
    await page.press("s", { ctrl: true });
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.detail-pane') &&
           document.querySelector('#treePane .row[data-id="${convNote}"]')?.classList.contains('is-project')`
        ),
      "Saved Periodic -> Project conversion"
    );

    // Reopen, make dirty title edit, Cancel/discard cleanly, then close
    await page.press("e");
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('.detail-header-title')?.textContent?.trim() === 'Project'`
        ),
      "Reopened DetailPane on Project"
    );
    await page.click("#detailTitle");
    await page.type(" DIRTY");
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('.detail-unsaved-badge'))`),
      "Dirty edit marked unsaved"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-footer .detail-btn')].find(b => b.textContent?.trim() === 'Cancel');
      if (!btn) throw new Error('Cancel button missing');
      btn.click();
    })()`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('.detail-unsaved-badge') &&
           document.querySelector('#detailTitle')?.value === 'Convertible Smoke Note'`
        ),
      "Cancel discarded dirty DetailPane draft"
    );

    // Close DetailPane and verify Undo/Redo round-trips Project -> Periodic -> Issue -> Periodic -> Project
    await page.press("Escape");
    await waitFor(
      () => page.evaluate(`!document.querySelector('.detail-pane')`),
      "DetailPane closed"
    );
    await page.press("z", { ctrl: true });
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${convNote}"]')?.classList.contains('is-periodic-host')`
        ),
      "Undo reverted Project -> Periodic"
    );
    await page.press("z", { ctrl: true });
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${convNote}"]')?.classList.contains('is-folder')`
        ),
      "Second Undo reverted Periodic -> Issue"
    );
    await page.press("z", { ctrl: true, shift: true });
    await page.press("z", { ctrl: true, shift: true });
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${convNote}"]')?.classList.contains('is-project')`
        ),
      "Redo restored Project cleanly"
    );
    step("12g. DetailPane atomic kind conversions (Note/Issue/Periodic/Project), metadata, discard & Undo/Redo");
    }

    // 12h. Remote WS mutation, folder collapse & batch-Delete/Redo during Review Mode
    {
    const revParent = (
      await apiJson("/api/folders", {
        method: "POST",
        body: JSON.stringify({ title: "Review Sync Folder" }),
      })
    ).id;
    const revRated = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ parent_id: revParent, title: "Rev Rated Sibling", importance: 2.0 }),
      })
    ).id;
    const revA = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ parent_id: revParent, title: "Rev Unrated A" }),
      })
    ).id;
    const revB = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ parent_id: revParent, title: "Rev Unrated B" }),
      })
    ).id;
    const revC = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ parent_id: revParent, title: "Rev Unrated C" }),
      })
    ).id;
    const revOutside = (
      await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({ title: "Rev Outside After" }),
      })
    ).id;

    // Enter Review Mode and focus revB
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.hdr-btn')].find(b => b.textContent?.includes('Review'));
      if (!btn) throw new Error('Review toggle button not found');
      btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane.review-mode'))`),
      "Entered Review Mode for 12h"
    );
    await page.click(`#treePane .row[data-id="${revB}"] .row-title`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${revB}"]')?.classList.contains('review-current') &&
           document.querySelector('#treePane .row[data-id="${revB}"]')?.classList.contains('selected')`
        ),
      "revB focused as review-current and selected"
    );

    // Remotely mark revB done via server API (simulating another client over WebSocket) -> projector advances cursor to revC
    await apiJson(`/api/items/${revB}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status: "done" }),
    });
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${revC}"]')?.classList.contains('review-current') &&
           document.querySelector('#treePane .row[data-id="${revC}"]')?.classList.contains('selected')`
        ),
      "Remote WS completion of revB advanced Review bookmark and selection to revC"
    );

    // Collapse revParent while revC is review-current -> bookmark advances outside revParent to revOutside
    await page.click(`#treePane .row[data-id="${revParent}"] .chevron`);
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${revC}"]') &&
           document.querySelector('#treePane .row[data-id="${revOutside}"]')?.classList.contains('review-current') &&
           document.querySelector('#treePane .row[data-id="${revOutside}"]')?.classList.contains('selected')`
        ),
      "Collapsing parent of review-current advanced cursor to revOutside"
    );

    // Expand revParent, park on revA, Ctrl-click dimmed revRated, Delete both -> bookmark lands on revC; Undo + Redo lands on revC
    await page.click(`#treePane .row[data-id="${revParent}"] .chevron`);
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${revA}"]'))`),
      "revParent re-expanded"
    );
    await page.click(`#treePane .row[data-id="${revA}"] .row-title`);
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${revA}"]')?.classList.contains('review-current')`
        ),
      "Parked Review bookmark on revA"
    );
    await page.click(`#treePane .row[data-id="${revRated}"] .row-title`, { modifiers: 2 });
    await waitFor(
      () =>
        page.evaluate(
          `document.querySelector('#treePane .row[data-id="${revRated}"]')?.classList.contains('selected') &&
           document.querySelector('#treePane .row[data-id="${revA}"]')?.classList.contains('selected')`
        ),
      "Multi-selected revA + dimmed revRated"
    );
    await page.press("Delete");
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${revRated}"]') &&
           !document.querySelector('#treePane .row[data-id="${revA}"]') &&
           document.querySelector('#treePane .row[data-id="${revC}"]')?.classList.contains('review-current')`
        ),
      "Batch Delete of dimmed + review-current landed Review bookmark on revC"
    );
    await page.press("z", { ctrl: true });
    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${revA}"]'))`),
      "Undo restored batch-deleted items"
    );
    await page.click(`#treePane .row[data-id="${revA}"] .row-title`);
    await page.press("z", { ctrl: true, shift: true });
    await waitFor(
      () =>
        page.evaluate(
          `!document.querySelector('#treePane .row[data-id="${revA}"]') &&
           document.querySelector('#treePane .row[data-id="${revC}"]')?.classList.contains('review-current')`
        ),
      "Redo of batch Delete landed Review bookmark on revC consistently"
    );

    // Exit Review Mode
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.hdr-btn')].find(b => b.textContent?.includes('Review'));
      if (btn) btn.click();
    })()`);
    await waitFor(
      () => page.evaluate(`!document.querySelector('#treePane.review-mode')`),
      "Exited Review Mode after 12h"
    );
    step("12h. Remote WS mutation, folder collapse & batch-Delete/Redo during Review Mode");
    }

    // 12i. Periodic template effective importance & no automatic leeway on spawn
    {
    const ancLeeway = (
      await apiJson("/api/folders", {
        method: "POST",
        body: JSON.stringify({
          title: "Leeway Prism Ancestor",
          importance: 2.0,
        }),
      })
    ).id;
    const perHost = (
      await apiJson("/api/folders", {
        method: "POST",
        body: JSON.stringify({
          parent_id: ancLeeway,
          title: "Weekly Spawn Host",
          is_periodic: true,
          period: "1w",
        }),
      })
    ).id;
    await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({
        parent_id: perHost,
        title: "Tpl Spawn Child A",
        importance: 1.5,
      }),
    });
    await apiJson("/api/items", {
      method: "POST",
      body: JSON.stringify({
        parent_id: perHost,
        title: "Tpl Spawn Child B",
        importance: 1.0,
      }),
    });

    await waitFor(
      () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${perHost}"]'))`),
      "Periodic host rendered under rated ancestor"
    );
    await page.dblclick(`#treePane .row[data-id="${perHost}"] .row-title`);
    await waitFor(
      () =>
        page.evaluate(
          `[...document.querySelectorAll('.detail-pane button')].some(b => b.textContent?.includes('Spawn current'))`
        ),
      "Spawn current button visible in Periodic DetailPane"
    );
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.detail-pane button')].find(b => b.textContent?.includes('Spawn current'));
      if (!btn) throw new Error('Spawn current button missing');
      btn.click();
    })()`);
    await waitFor(async () => {
      const items = await apiJson("/api/items");
      const spawnedA = items.find(
        (it) => it.parent_id === ancLeeway && it.title.startsWith("Tpl Spawn Child A")
      );
      const spawnedB = items.find(
        (it) => it.parent_id === ancLeeway && it.title.startsWith("Tpl Spawn Child B")
      );
      return Boolean(
        spawnedA &&
          spawnedB &&
          Math.abs((spawnedA.importance ?? 0) - 1.5) < 0.05 &&
          spawnedA.leeway_until === null &&
          spawnedA.leeway_since === null &&
          spawnedB.leeway_until === null &&
          spawnedB.leeway_since === null
      );
    }, "Spawned periodic children preserved effective importance and started with no leeway");
    await page.press("Escape");
    step("12i. Periodic template effective importance & no automatic leeway on spawn");
    }

    // 12j. GH-like DetailPane size/layout, Markdown description click-to-edit, and Comments lifecycle
    {
      const mdIssue = await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({
          title: "GH Markdown Issue",
          description: "# Spec Heading\n\n- **bold** detail\n- [x] checked task",
        }),
      });
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${mdIssue.id}"]'))`),
        "GH Markdown Issue rendered in tree"
      );
      await page.dblclick(`#treePane .row[data-id="${mdIssue.id}"] .row-title`);
      await waitFor(
        () => page.evaluate(`document.getElementById('detailTitle')?.value === 'GH Markdown Issue'`),
        "DetailPane opened for GH Markdown Issue"
      );

      // Verify GH-like wide two-column layout (main column left of properties sidebar)
      const layoutMetrics = await page.evaluate(`(() => {
        const pane = document.querySelector('.detail-pane')?.getBoundingClientRect();
        const main = document.querySelector('.detail-main-col')?.getBoundingClientRect();
        const side = document.querySelector('.detail-sidebar-col')?.getBoundingClientRect();
        return pane && main && side
          ? { paneW: pane.width, mainRight: main.right, sideLeft: side.left, sideW: side.width }
          : null;
      })()`);
      assert(layoutMetrics && layoutMetrics.paneW >= 700, `Expected wide GH-like DetailPane (>=700px), got ${JSON.stringify(layoutMetrics)}`);
      assert(layoutMetrics.mainRight <= layoutMetrics.sideLeft + 2, `Expected 2-column layout (main left of sidebar), got ${JSON.stringify(layoutMetrics)}`);

      // Description displays rendered Markdown by default (no raw textarea until clicked)
      const descRendered = await page.evaluate(`(() => {
        const el = document.querySelector('[data-detail-md-preview="description"]');
        if (!el) return null;
        return {
          hasH1: el.querySelector('h1')?.textContent?.trim() === 'Spec Heading',
          hasBold: el.querySelector('strong')?.textContent?.trim() === 'bold',
          hasCheckedTask: Boolean(el.querySelector('input.md-task-check:checked')),
          hasTextarea: Boolean(document.querySelector('textarea#detailNotes')),
        };
      })()`);
      assert.deepEqual(descRendered, { hasH1: true, hasBold: true, hasCheckedTask: true, hasTextarea: false });

      // Click description preview -> enters raw textarea edit mode; switch to Preview tab and press Esc -> exits edit without closing pane
      await page.click("#detailNotes");
      await waitFor(
        () => page.evaluate(`document.activeElement?.tagName === 'TEXTAREA' && document.activeElement?.id === 'detailNotes'`),
        "Clicking Markdown description focused textarea"
      );
      await page.type("\n\nAdded `inline-code` note");
      await page.click('.detail-desc-card [role="tab"]:nth-child(2)');
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('.detail-desc-card .detail-md-preview-box code.md-inline-code'))`),
        "Description Preview tab rendered inline code"
      );
      await page.press("Escape");
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('[data-detail-md-preview="description"] code.md-inline-code')) && Boolean(document.querySelector('.detail-pane'))`),
        "Escape from Preview tab returned description to Markdown preview while keeping DetailPane open"
      );
      await page.press("s", { ctrl: true });
      await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "Saved updated Markdown description");

      // Reopen and exercise Comment add -> Markdown display -> click-to-edit -> update -> delete
      await page.dblclick(`#treePane .row[data-id="${mdIssue.id}"] .row-main`);
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('[data-detail-field="new-comment"]'))`),
        "Comment composer visible in reopened DetailPane"
      );
      await page.click('[data-detail-field="new-comment"]');
      await page.type("Look at *italic* and `snippet`");
      await page.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.detail-comment-composer button')].find(b => b.textContent?.trim() === 'Comment');
        if (!btn) throw new Error('Comment submit button missing');
        btn.click();
      })()`);

      const commentId = await waitFor(
        () => page.evaluate(`(() => {
          const card = document.querySelector('.detail-comment-card');
          if (!card) return null;
          const ok = card.querySelector('em')?.textContent?.trim() === 'italic' &&
            card.querySelector('code.md-inline-code')?.textContent?.trim() === 'snippet';
          return ok ? card.getAttribute('data-comment-id') : null;
        })()`),
        "New comment rendered as Markdown in timeline"
      );

      // Click rendered comment body -> inline editor -> edit -> Update comment
      await page.click(`[data-comment-preview="${commentId}"]`);
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('[data-comment-editor="${commentId}"]'))`),
        "Clicking comment preview opened inline Markdown editor"
      );
      await page.type(" **updated**");
      await page.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.detail-comment-card.is-editing button')].find(b => b.textContent?.trim() === 'Update comment');
        if (!btn) throw new Error('Update comment button missing');
        btn.click();
      })()`);
      await waitFor(
        () => page.evaluate(`document.querySelector('[data-comment-preview="${commentId}"] strong')?.textContent?.trim() === 'updated'`),
        "Updated comment rendered with bold Markdown"
      );

      // Verify comment persisted on server, then delete it
      const serverComments = await waitFor(async () => {
        const list = await apiJson(`/api/comments?parent_id=${mdIssue.id}`);
        return list.some((c) => c.id === commentId && c.body.includes("**updated**")) ? list : null;
      }, "Edited comment persisted on backend");
      assert.equal(serverComments.length, 1);

      await page.click(`[data-comment-id="${commentId}"] button[title="Delete comment"]`);
      await waitFor(
        () => page.evaluate(`!document.querySelector('[data-comment-id="${commentId}"]')`),
        "Deleted comment removed from DetailPane"
      );
      await waitFor(async () => {
        const list = await apiJson(`/api/comments?parent_id=${mdIssue.id}`);
        return list.length === 0 ? true : null;
      }, "Deleted comment removed from backend");
      await page.press("Escape");
      await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "DetailPane closed after 12j");
      step("12j. GH-like DetailPane layout, Markdown description click-to-edit, and Comments lifecycle");
    }

    // 12k. European DD.MM.YYYY date displays and Monday-first custom date picker
    {
      const euroIssue = await apiJson("/api/items", {
        method: "POST",
        body: JSON.stringify({
          title: "Euro Date Check",
          leeway_until: "2026-12-25",
        }),
      });
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('#treePane .row[data-id="${euroIssue.id}"]'))`),
        "Euro Date Check rendered in tree"
      );
      await page.dblclick(`#treePane .row[data-id="${euroIssue.id}"] .row-title`);
      await waitFor(
        () => page.evaluate(`document.getElementById('detailTitle')?.value === 'Euro Date Check'`),
        "DetailPane opened for Euro Date Check"
      );

      const initialEuro = await page.evaluate(`(() => ({
        nativeDateInputs: document.querySelectorAll('input[type="date"]').length,
        dueStatus: document.querySelector('.detail-due-status')?.textContent?.trim() || '',
        pickerVal: document.querySelector('.detail-freeze-date .euro-date-input')?.value || '',
        sliderTarget: document.querySelector('.freeze-slider-target')?.textContent?.trim() || '',
      }))()`);
      assert.equal(initialEuro.nativeDateInputs, 0, "No native browser <input type='date'> should exist");
      assert.equal(initialEuro.dueStatus, "Until 25.12.2026");
      assert.equal(initialEuro.pickerVal, "25.12.2026");
      assert.equal(initialEuro.sliderTarget, "25.12.2026");

      // Open calendar popover -> verify Monday-first header and select 28.12.2026
      await page.click(".detail-freeze-date .euro-date-trigger");
      await waitFor(
        () => page.evaluate(`Boolean(document.querySelector('.euro-cal-popover'))`),
        "European calendar popover opened"
      );
      const weekdays = await page.evaluate(
        `[...document.querySelectorAll('.euro-cal-popover .euro-cal-wd')].map((el) => el.textContent.trim())`
      );
      assert.deepEqual(weekdays, ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]);

      await page.click(`.euro-cal-popover .euro-cal-day[data-iso="2026-12-28"]`);
      await waitFor(
        () => page.evaluate(`document.querySelector('.detail-due-status')?.textContent?.trim() === 'Until 28.12.2026'`),
        "Calendar click updated leeway to 28.12.2026"
      );

      // Type a European date directly and save immediately via Ctrl+S
      await page.evaluate(`(() => {
        const input = document.querySelector('.detail-freeze-date .euro-date-input');
        input.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, '05.01.2027');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(
        () => page.evaluate(`document.querySelector('.detail-due-status')?.textContent?.trim() === 'Until 05.01.2027'`),
        "Live readout updated to Until 05.01.2027 while typing"
      );
      await page.press("s", { ctrl: true });
      await waitFor(() => page.evaluate(`!document.querySelector('.detail-pane')`), "DetailPane saved & closed via Ctrl+S");
      await waitFor(async () => {
        const items = await apiJson("/api/items");
        const saved = items.find((it) => it.id === euroIssue.id);
        return saved?.leeway_until === "2027-01-05" ? true : null;
      }, "Typed European date 05.01.2027 saved via Ctrl+S as 2027-01-05");
      step("12k. European DD.MM.YYYY date displays and Monday-first custom date picker");
    }

    // 13. Zero console errors / uncaught page exceptions gate
    assert.deepEqual(page.pageErrors, [], `Uncaught page errors: ${page.pageErrors.join("\n")}`);
    assert.deepEqual(page.consoleErrors, [], `Console errors: ${page.consoleErrors.join("\n")}`);
    step("13. Zero uncaught exceptions and zero console.error logs");

    console.log("FINISHED Triage Tree end-to-end smoke test passed.");
  } catch (err) {
    console.error("SMOKE FAILED:", err.stack || err.message);
    if (page) {
      const domDiag = await page.evaluate(`(() => ({
        url: location.href,
        rows: [...document.querySelectorAll('#treePane .row')].map(r => ({
          id: r.getAttribute('data-id'),
          cls: r.className,
          title: r.querySelector('.row-title')?.textContent,
          inputVal: r.querySelector('input.inline-input')?.value,
        })),
        activeTag: document.activeElement?.tagName,
        activeCls: document.activeElement?.className,
      }))()`).catch(() => null);
      if (domDiag) console.error("DOM diagnostic:", JSON.stringify(domDiag, null, 2));
      if (page.pageErrors.length) console.error("Page errors:", page.pageErrors);
      if (page.consoleErrors.length) console.error("Console errors:", page.consoleErrors);
    }
    if (serverProc) {
      const l = serverProc.logs();
      if (l.stderr || l.stdout) console.error("Server logs:\n", l.stdout.slice(-4000), l.stderr.slice(-4000));
    }
    if (t3Proc) {
      const l = t3Proc.logs();
      if (l.stderr || l.stdout) console.error("Fake T3 logs:\n", l.stdout.slice(-4000), l.stderr.slice(-4000));
    }
    process.exitCode = 1;
  } finally {
    if (page) page.close();
    await Promise.all([
      chromeProc?.stop(),
      serverProc?.stop(),
      t3Proc?.stop(),
    ]);
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => {});
  }
}

run();
