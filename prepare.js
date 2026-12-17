/**
 * Host-side "prepare for update" helper.
 *
 * DSH Desktop waits for its host process's stdio pipes to close before an
 * update can replace the app. Long-lived children of the host that inherited
 * those pipes keep them open after the host is gone, so the updater reports
 * `dsh desktop host did not exit after SIGKILL`. Stdio MCP servers started at
 * host boot are the common culprits, and the MCP client reconnects them
 * automatically when they die.
 *
 * This module therefore:
 *   1. enumerates processes (PowerShell / Win32_Process, no dependencies),
 *   2. classifies the current host's descendants into safe-to-kill MCP servers
 *      (and orphaned MCP servers from a dead host) versus other children that
 *      could belong to a conversation or workspace and need confirmation,
 *   3. terminates the safe ones and, when confirmed, the others,
 *   4. starts one detached PowerShell guard that keeps terminating respawned
 *      MCP servers until the host is actually gone after the update.
 *
 * Nothing here touches the host itself, its ancestors, or unrelated processes.
 */
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SCAN_TIMEOUT_MS = 20_000;
const KILL_TIMEOUT_MS = 10_000;
/** Marker inside the scan command line so the helper never lists itself. */
const SCAN_MARKER = 'DSH_OPENCODE_USAGE_PREPARE_SCAN';
/** The detached guard is launched with `-File <this name>`; filter it out. */
const GUARD_SCRIPT_NAME = 'prepare-guard.ps1';

/**
 * Name the MCP server a command line belongs to, if any.
 * @param cmd - process command line (may be empty).
 * @param name - process image name, used to reject shells whose arguments
 *   merely mention an MCP package.
 * @returns the server label, or null for ordinary processes.
 */
export function mcpLabel(cmd, name = '') {
  if (typeof cmd !== 'string' || cmd === '') return null;
  const image = String(name ?? '').toLowerCase();
  if (image === 'mcp-for-blender.exe') return 'Blender MCP';
  if (image === 'godot-ai.exe') return 'Godot MCP';
  if (/^threejs-devtools-mcp/i.test(image)) return 'Three.js MCP';
  if (/^(uvx|uv)\.exe$/.test(image)) {
    if (/mcp-for-blender/i.test(cmd)) return 'Blender MCP';
    if (/godot-ai/i.test(cmd) && /\battach\b/i.test(cmd)) return 'Godot MCP';
    return null;
  }
  if (/^python(\d+(\.\d+)?)?\.exe$/.test(image)) {
    if (!/\\uv\\cache\\/i.test(cmd)) return null;
    if (/mcp-for-blender/i.test(cmd)) return 'Blender MCP';
    if (/godot-ai/i.test(cmd)) return 'Godot MCP';
    return null;
  }
  if (/^node(\.exe)?$/.test(image)) {
    if (/npx-cli\.js/i.test(cmd) && /threejs-devtools-mcp/i.test(cmd)) return 'Three.js MCP';
    if (/_npx[\\/].*threejs-devtools-mcp[\\/]dist[\\/]index\.js/i.test(cmd)) return 'Three.js MCP';
    return null;
  }
  if (/^cmd(\.exe)?$/.test(image)) {
    if (/\/c\s+.*threejs-devtools-mcp/i.test(cmd)) return 'Three.js MCP';
  }
  return null;
}

/**
 * Whether a process row is one of this module's own PowerShell helpers.
 * @param proc - normalized process row.
 * @returns true for the scan helper or the detached guard.
 */
function isOwnHelper(proc) {
  const cmd = proc.cmd;
  if (/powershell|pwsh/i.test(proc.name) === false && !/powershell/i.test(cmd)) return false;
  return cmd.includes(SCAN_MARKER) || cmd.toLowerCase().includes(GUARD_SCRIPT_NAME);
}

/**
 * Normalize `ConvertTo-Json` output into flat process rows.
 * @param raw - parsed JSON (object or array).
 * @returns `{ pid, ppid, name, cmd }` rows with numeric pids.
 */
export function normalizeProcesses(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const rows = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const pid = Number(item.ProcessId ?? item.pid);
    const ppid = Number(item.ParentProcessId ?? item.ppid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({
      pid,
      ppid: Number.isInteger(ppid) && ppid >= 0 ? ppid : 0,
      name: typeof item.Name === 'string' ? item.Name : typeof item.name === 'string' ? item.name : '',
      cmd: typeof item.CommandLine === 'string' ? item.CommandLine : typeof item.cmd === 'string' ? item.cmd : '',
    });
  }
  return rows;
}

/**
 * Split the live process table into the current host's descendants.
 * @param processes - normalized rows.
 * @param rootPid - the host process id.
 * @returns descendants, ancestors of the host, and pid lookup.
 */
function buildTree(processes, rootPid) {
  const byPid = new Map();
  const children = new Map();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    if (proc.pid === proc.ppid) continue;
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc.pid);
  }

  // Ancestors of the host (Electron, explorer, ...) are never targets.
  const ancestors = new Set();
  let cursor = byPid.get(rootPid)?.ppid;
  for (let i = 0; cursor && i < 64; i++) {
    if (ancestors.has(cursor) || cursor === rootPid) break;
    ancestors.add(cursor);
    cursor = byPid.get(cursor)?.ppid;
  }

  const descendants = new Set();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop();
    for (const child of children.get(pid) ?? []) {
      if (child === rootPid || ancestors.has(child) || descendants.has(child)) continue;
      descendants.add(child);
      stack.push(child);
    }
  }
  return { byPid, children, descendants, ancestors };
}

/**
 * Decide what a prepare run should kill.
 * @param processes - normalized rows.
 * @param rootPid - the host process id.
 * @returns `{ auto, confirm }`: safe kills (MCP trees, orphaned MCP servers)
 *   and children that need the user's confirmation.
 */
export function classifyProcesses(processes, rootPid) {
  const { byPid, children, descendants, ancestors } = buildTree(processes, rootPid);
  const auto = [];
  const confirm = [];

  // MCP servers among the host's descendants, plus every process below them.
  const mcpRoots = [];
  for (const pid of descendants) {
    const proc = byPid.get(pid);
    if (!proc || isOwnHelper(proc) || mcpLabel(proc.cmd, proc.name) === null) continue;
    let parent = proc.ppid;
    let underMcp = false;
    for (let i = 0; parent && i < 64; i++) {
      if (parent === rootPid || !descendants.has(parent)) break;
      const parentProc = byPid.get(parent);
      if (!parentProc) break;
      if (mcpLabel(parentProc.cmd, parentProc.name) !== null && !isOwnHelper(parentProc)) {
        underMcp = true;
        break;
      }
      parent = parentProc.ppid;
    }
    if (!underMcp) mcpRoots.push(proc);
  }

  const mcpTree = new Set();
  const queue = mcpRoots.map((proc) => proc.pid);
  while (queue.length > 0) {
    const pid = queue.pop();
    if (mcpTree.has(pid)) continue;
    mcpTree.add(pid);
    for (const child of children.get(pid) ?? []) {
      if (descendants.has(child)) queue.push(child);
    }
  }

  const toEntry = (proc, kind) => ({
    pid: proc.pid,
    name: proc.name || 'process',
    cmd: proc.cmd.length > 200 ? `${proc.cmd.slice(0, 200)}…` : proc.cmd,
    kind,
    mcp: mcpLabel(proc.cmd, proc.name),
  });
  // Console hosts are bound to a console app's lifetime and never hold the
  // host's pipes on their own; listing them would only add dialog noise.
  const isConsoleHost = (proc) => /^conhost\.exe$/i.test(proc.name);

  for (const pid of descendants) {
    const proc = byPid.get(pid);
    if (!proc || isOwnHelper(proc) || isConsoleHost(proc)) continue;
    if (mcpTree.has(pid)) auto.push(toEntry(proc, 'mcp'));
    else confirm.push(toEntry(proc, 'process'));
  }

  // Orphaned MCP servers left behind by a dead host: parent pid is no longer
  // live. A live non-related parent means another DSH instance owns it, so
  // that one needs confirmation instead of being killed automatically. Every
  // process below an orphaned server is part of the same dead tree.
  const orphanRoots = [];
  for (const proc of processes) {
    if (proc.pid === rootPid || descendants.has(proc.pid) || ancestors.has(proc.pid)) continue;
    if (isOwnHelper(proc)) continue;
    const label = mcpLabel(proc.cmd, proc.name);
    if (label === null) continue;
    const parentAlive = proc.ppid > 0 && byPid.has(proc.ppid) && proc.ppid !== proc.pid;
    if (parentAlive) confirm.push(toEntry(proc, 'foreign'));
    else orphanRoots.push(proc);
  }
  const orphanTree = new Set();
  const orphanQueue = orphanRoots.map((proc) => proc.pid);
  while (orphanQueue.length > 0) {
    const pid = orphanQueue.pop();
    if (orphanTree.has(pid) || descendants.has(pid) || ancestors.has(pid) || pid === rootPid) continue;
    if (!byPid.has(pid)) continue;
    orphanTree.add(pid);
    for (const child of children.get(pid) ?? []) orphanQueue.push(child);
  }
  for (const pid of orphanTree) {
    const proc = byPid.get(pid);
    if (proc && !isOwnHelper(proc) && !isConsoleHost(proc)) auto.push(toEntry(proc, 'orphan'));
  }

  const seen = new Set();
  const unique = (list) => list.filter((item) => (seen.has(item.pid) ? false : (seen.add(item.pid), true)));
  return { auto: unique(auto), confirm: unique(confirm) };
}

/**
 * Run the PowerShell scan and return the normalized process table.
 * @returns process rows.
 */
export async function scanProcesses() {
  const script = [
    `# ${SCAN_MARKER}`,
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress',
  ].join('\n');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: SCAN_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  if (text === '') throw new Error('empty process scan');
  return normalizeProcesses(JSON.parse(text));
}

/**
 * Terminate one process and its children.
 * @param pid - process id.
 */
async function killPid(pid) {
  try {
    await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: KILL_TIMEOUT_MS,
    });
  } catch {
    // Already gone: nothing to do.
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let guardStarted = false;
let guardPath = null;

/**
 * Start (once per host lifetime) the detached guard that keeps respawned MCP
 * servers from holding the host's stdio pipes open across the update.
 *
 * A direct `spawn('powershell.exe', ..., { detached: true })` exits 0 before
 * running the script on this machine, so a short-lived PowerShell starts the
 * guard with Start-Process instead. The intermediate runs with ignored stdio,
 * so the guard never holds the host's pipes.
 * @param rootPid - the host process id the guard looks after.
 * @returns the guard script path when started, or null.
 */
export function startGuard(rootPid = process.pid) {
  if (process.platform !== 'win32') return null;
  if (guardStarted) return guardPath;
  try {
    const script = fileURLToPath(new URL(`./${GUARD_SCRIPT_NAME}`, import.meta.url));
    const quote = (value) => `'"${String(value).replace(/'/g, "''").replace(/"/g, '\\"')}"'`;
    const args = [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-HostPid',
      String(rootPid),
    ];
    const command =
      "$ErrorActionPreference = 'Stop'; " +
      `Start-Process -FilePath 'powershell.exe' -ArgumentList @(${args.map(quote).join(', ')}) -WindowStyle Hidden`;
    const result = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { stdio: 'ignore', windowsHide: true, timeout: 8000 },
    );
    if (result.error || result.status !== 0) return null;
    guardStarted = true;
    guardPath = script;
    return script;
  } catch {
    return null;
  }
}

/**
 * Handle one prepare request: kill safe children, optionally confirm-kill the
 * rest, then verify with a fresh scan.
 * @param options - `{ dryRun?: boolean, confirm?: boolean }`.
 * @returns JSON-serializable result for the browser card.
 */
export async function prepareUpdate(options = {}) {
  const dryRun = options.dryRun === true;
  const confirmed = options.confirm === true;
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported-platform' };

  let first;
  try {
    first = await scanProcesses();
  } catch (error) {
    return { ok: false, reason: 'scan-failed', detail: String(error?.message ?? error).slice(0, 160) };
  }
  const plan = classifyProcesses(first, process.pid);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      hostPid: process.pid,
      guard: false,
      killed: [],
      auto: plan.auto,
      needsConfirm: plan.confirm,
      remaining: plan.confirm,
      ready: plan.auto.length === 0 && plan.confirm.length === 0,
    };
  }

  const guard = startGuard(process.pid) !== null;

  const killed = [];
  for (const item of plan.auto) {
    await killPid(item.pid);
    killed.push(item);
  }

  if (confirmed) {
    await sleep(120);
    let fresh = null;
    try {
      fresh = classifyProcesses(await scanProcesses(), process.pid);
    } catch {
      fresh = null;
    }
    const toKill = fresh !== null ? fresh.confirm : plan.confirm;
    for (const item of toKill) {
      await killPid(item.pid);
      killed.push(item);
    }
  }

  await sleep(300);
  let remaining;
  let after = null;
  try {
    after = classifyProcesses(await scanProcesses(), process.pid);
  } catch {
    after = null;
  }
  remaining = after !== null ? after.confirm : confirmed ? [] : plan.confirm;
  const ready = after !== null && remaining.length === 0 && (confirmed || plan.confirm.length === 0);
  // Without confirmation only the safe MCP kills have happened; whatever
  // non-MCP children are still alive is what the dialog must list.
  const needsConfirm = confirmed ? remaining : after !== null ? remaining : plan.confirm;

  return {
    ok: true,
    dryRun: false,
    hostPid: process.pid,
    guard,
    killed,
    needsConfirm,
    remaining,
    ready,
  };
}
