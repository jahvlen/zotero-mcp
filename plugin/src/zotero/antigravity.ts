// Antigravity desktop app integration: ensures the workspace is bound to a native project (default "Zotero-Agent")
// and pre-creates / syncs cascade conversations via the App's local LanguageServerService so chats opened from
// Zotero appear immediately in the Antigravity desktop client. Runs via Node through Spawner to avoid Gecko localhost
// restrictions and keep upstream agent/ files minimal.
import type { AgentSession, ChatEvent, Spawner } from "../types.ts";
import { cleanEnv, findBinary } from "../agent/env.ts";

export interface AntigravitySyncResult {
  agentSessionId: string;
  freshNativeSession: boolean;
}

const NODE_SCRIPT = String.raw`
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL, fileURLToPath } = require('node:url');

const req = JSON.parse(process.env.ZMC_AGY_REQ || '{}');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const key = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const uuid = (v) => {
  const h = createHash('sha256').update(v).digest('hex');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-5' + h.slice(13, 16) + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32);
};
async function exists(f) { try { await fs.access(f); return true; } catch { return false; } }

function client(port, token, timeoutMs = 15000) {
  return async (method, data) => {
    const r = await fetch('http://127.0.0.1:' + port + '/exa.language_server_pb.LanguageServerService/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-codeium-csrf-token': token },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const res = await r.json();
    if (!r.ok) throw Error('Antigravity ' + method + ': ' + String(res.message || res.code || r.status).slice(0, 300));
    return res;
  };
}

async function withService(baseDir, run) {
  const daemon = path.join(baseDir, 'antigravity', 'daemon');
  const files = (await fs.readdir(daemon).catch(() => [])).filter((f) => /^hub_\d+\.json$/.test(f));
  const records = (await Promise.all(files.map(async (f) => {
    try { const p = path.join(daemon, f); return { d: JSON.parse(await fs.readFile(p, 'utf8')), m: (await fs.stat(p)).mtimeMs }; }
    catch { return null; }
  }))).filter(Boolean).sort((a, b) => b.m - a.m);

  for (const { d } of records) {
    let call;
    try {
      process.kill(d.pid, 0);
      const probe = client(d.httpPort, d.csrfToken, 4000);
      await probe('ListProjects', { backend: 1 });
      call = client(d.httpPort, d.csrfToken);
    } catch { continue; }
    return await run(call);
  }

  const candidates = [
    process.env.ZOTERO_AGENT_ANTIGRAVITY_SERVER,
    process.platform === 'win32' && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'),
    '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
    '/opt/Antigravity/resources/bin/language_server',
    '/opt/antigravity/resources/bin/language_server',
  ].filter(Boolean);

  let exe;
  for (const c of candidates) if (await exists(c)) { exe = c; break; }
  if (!exe) throw Error('Antigravity App language_server not found');

  const token = randomUUID();
  const proc = spawn(exe, [
    '--standalone', '--headless', '--override_ide_name', 'antigravity', '--subclient_type', 'hub',
    '--gemini_dir', baseDir, '--app_data_dir', 'antigravity', '--http_server_port', '0',
    '--csrf_token', token, '--disable_telemetry',
  ], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  proc.stdin.end();
  const closed = new Promise((r) => proc.once('close', r));
  let call, ownDaemon;
  try {
    for (let i = 0; i < 150; i++) {
      if (proc.exitCode !== null) throw Error('Antigravity language_server exited early');
      if (!call) {
        for (const f of await fs.readdir(daemon).catch(() => [])) {
          if (!/^hub_\d+\.json$/.test(f)) continue;
          try {
            const fp = path.join(daemon, f);
            const d = JSON.parse(await fs.readFile(fp, 'utf8'));
            if (d.pid === proc.pid && d.csrfToken === token) { call = client(d.httpPort, token); ownDaemon = fp; break; }
          } catch {}
        }
      }
      if (call) {
        try { await call('ListProjects', { backend: 1 }); break; } catch {}
      }
      await pause(100);
    }
    if (!call) throw Error('Antigravity language_server startup timed out');
    return await run(call);
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await Promise.race([closed, pause(1500)]);
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGKILL'); await closed; }
    if (ownDaemon) await fs.unlink(ownDaemon).catch(() => {});
  }
}

async function ensureProject(call, cwd, name) {
  let id = uuid('zotero-agent-project:' + name);
  const listed = await call('ListProjects', { backend: 1 });
  const uri = pathToFileURL(cwd).href;
  const norm = (u) => key(u.replace(/\/$/, ''));
  const projects = [];
  for (const cid of listed.projectIds || []) {
    const found = (await call('ReadProject', { id: cid })).project;
    if (found) projects.push(found);
  }
  const hasCwd = (p) => (p.projectResources?.resources || []).some((r) => r.folderUri && norm(r.folderUri) === norm(uri));
  const project = projects.find((p) => p.id === id)
    || projects.find((p) => p.name === name && hasCwd(p))
    || projects.find((p) => hasCwd(p))
    || projects.find((p) => p.name === name);
  if (project) id = project.id;
  if (!project) {
    await call('CreateProject', { project: { id, name, projectResources: { resources: [{ folderUri: uri }] } }, backend: 1 });
  } else if (!hasCwd(project)) {
    const resources = project.projectResources?.resources || [];
    await call('UpdateProject', { project: { ...project, projectResources: { ...project.projectResources, resources: [...resources, { folderUri: uri }] } } });
  }
  return id;
}

async function importLegacy(baseDir, id) {
  if (!validId(id)) return;
  const target = path.join(baseDir, 'antigravity', 'conversations', id + '.db');
  if (await exists(target)) return;
  const source = path.join(baseDir, 'antigravity-cli', 'conversations', id + '.db');
  if (!await exists(source)) return;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = target + '.' + randomUUID() + '.tmp';
  const { DatabaseSync, backup } = await import('node:sqlite');
  const db = new DatabaseSync(source, { readOnly: true });
  try { await backup(db, tmp); await fs.link(tmp, target); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  finally { db.close(); await fs.unlink(tmp).catch(() => {}); }
  const brainSrc = path.join(baseDir, 'antigravity-cli', 'brain', id);
  const brainDst = path.join(baseDir, 'antigravity', 'brain', id);
  if (await exists(brainSrc) && !await exists(brainDst)) await fs.cp(brainSrc, brainDst, { recursive: true, force: false, errorOnExist: true });
}

(async () => {
  const baseDir = path.resolve(process.env.ZOTERO_AGENT_GEMINI_DIR || path.join(os.homedir(), '.gemini'));
  if (req.op === 'rename') {
    if (!validId(req.agentSessionId) || !req.title) return console.log('{}');
    await withService(baseDir, async (call) => {
      await call('LoadTrajectory', { cascadeId: req.agentSessionId }).catch(() => {});
      await call('UpdateConversationAnnotations', { cascadeIds: [req.agentSessionId], annotations: { title: req.title }, mergeAnnotations: true });
    });
    return console.log(JSON.stringify({ ok: true }));
  }
  if (req.op === 'delete') {
    if (!validId(req.agentSessionId)) return console.log('{}');
    await withService(baseDir, async (call) => {
      await call('DeleteCascadeTrajectory', { cascadeId: req.agentSessionId }).catch((e) => {
        if (!/not found|no such/i.test(e?.message || '')) throw e;
      });
    });
    return console.log(JSON.stringify({ ok: true }));
  }
  if (req.op === 'title') {
    if (!validId(req.agentSessionId)) return console.log('{}');
    const title = await withService(baseDir, async (call) => {
      const res = await call('GetAllCascadeTrajectories', {});
      const item = res?.trajectorySummaries?.[req.agentSessionId];
      const annot = (item?.annotations?.title || '').trim();
      const raw = annot || (item?.summary || '').trim();
      if (!raw || /^untitled conversation$/i.test(raw)) return '';
      if (!annot) {
        await call('UpdateConversationAnnotations', { cascadeIds: [req.agentSessionId], annotations: { title: raw }, mergeAnnotations: true }).catch(() => {});
      }
      return raw;
    });
    return console.log(JSON.stringify({ title }));
  }

  const cwd = await fs.realpath(req.cwd);
  const name = (req.projectName || 'Zotero-Agent').trim().slice(0, 120) || 'Zotero-Agent';
  const out = await withService(baseDir, async (call) => {
    const projectId = await ensureProject(call, cwd, name);
    let id = req.agentSessionId;
    let freshNativeSession = false;
    if (id && validId(id)) {
      await importLegacy(baseDir, id);
      await call('LoadTrajectory', { cascadeId: id });
      const meta = await call('GetConversationMetadata', { conversationId: id });
      const uris = meta.metadata?.workspaceUris || meta.metadata?.workspaces?.map((w) => w.workspaceFolderAbsoluteUri) || [];
      const sameDir = uris.some((u) => { try { return key(path.resolve(fileURLToPath(u))) === key(cwd); } catch { return false; } });
      if (!sameDir || meta.metadata?.projectId !== projectId) {
        const next = uuid('zotero-agent-fork:' + id + ':' + projectId);
        const existing = await call('GetConversationMetadata', { conversationId: next }).catch(() => null);
        if (!existing) {
          await call('StartCascade', { source: 1, cascadeId: next, baseTrajectoryIdentifier: { cascadeId: id }, projectEnvConfig: { projectId, defaultProjectEnvironment: {} } });
        }
        id = next;
      }
    } else {
      const created = await call('StartCascade', { source: 1, projectEnvConfig: { projectId, defaultProjectEnvironment: {} } });
      id = created.cascadeId;
      freshNativeSession = true;
    }
    if (!validId(id)) throw Error('Antigravity returned no cascadeId');
    if (req.title) {
      await call('UpdateConversationAnnotations', { cascadeIds: [id], annotations: { title: req.title }, mergeAnnotations: true }).catch(() => {});
    }
    return { agentSessionId: id, freshNativeSession };
  });
  console.log(JSON.stringify(out));
})().catch((e) => { console.error(e?.message || String(e)); process.exitCode = 1; });
`;

async function runNode(spawner: Spawner, payload: Record<string, unknown>): Promise<any> {
  const env = cleanEnv(await spawner.baseEnv());
  const node = await findBinary(spawner, env, "node");
  if (!node) throw new Error("Node.js not found");
  const r = await spawner.run(node, ["-e", NODE_SCRIPT], {
    env: { ...env, ZMC_AGY_REQ: JSON.stringify(payload) },
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new Error(r.stderr.trim().slice(-400) || "Antigravity sync failed");
  const last = r.stdout.trim().split(/\r?\n/).pop() || "{}";
  return JSON.parse(last);
}

/**
 * Bind `cwd` to the Antigravity desktop project (default "Zotero-Agent") and return a native `cascadeId`
 * ready for `agy acp --app-data-dir antigravity` to resume/continue.
 */
export async function prepareAntigravitySession(
  spawner: Spawner,
  opts: { cwd: string; agentSessionId?: string; title?: string; projectName?: string },
): Promise<AntigravitySyncResult> {
  const res = await runNode(spawner, {
    op: "prepare",
    cwd: opts.cwd,
    ...(opts.agentSessionId ? { agentSessionId: opts.agentSessionId } : {}),
    ...(opts.title ? { title: opts.title } : {}),
    projectName: opts.projectName ?? "Zotero-Agent",
  });
  if (typeof res?.agentSessionId !== "string" || !res.agentSessionId) {
    throw new Error("Antigravity returned no session id");
  }
  return { agentSessionId: res.agentSessionId, freshNativeSession: !!res.freshNativeSession };
}

/** Mirror a chat rename into Antigravity's desktop conversation annotations. */
export async function renameAntigravitySession(
  spawner: Spawner,
  opts: { agentSessionId: string; title: string },
): Promise<void> {
  if (!opts.agentSessionId || !opts.title) return;
  await runNode(spawner, { op: "rename", agentSessionId: opts.agentSessionId, title: opts.title });
}

/** Delete a synced conversation from Antigravity's desktop history as well. */
export async function deleteAntigravitySession(
  spawner: Spawner,
  opts: { agentSessionId: string },
): Promise<void> {
  if (!opts.agentSessionId) return;
  await runNode(spawner, { op: "delete", agentSessionId: opts.agentSessionId });
}

/** Read Antigravity's auto-generated summary (or annotation) title for a conversation. */
export async function readAntigravityTitle(
  spawner: Spawner,
  opts: { agentSessionId: string },
): Promise<string | null> {
  if (!opts.agentSessionId) return null;
  const res = await runNode(spawner, { op: "title", agentSessionId: opts.agentSessionId });
  return typeof res?.title === "string" && res.title.trim() ? res.title.trim() : null;
}

/** Pull Antigravity's AI-summarised title after a turn and emit `session_title` to the panel. */
export function attachAntigravityTitlePull(spawner: Spawner, win: { setTimeout: typeof setTimeout }, session: AgentSession): void {
  let pulled = false, busy = false, closed = false;
  const listeners = new Set<(ev: ChatEvent) => void>();
  const origOn = session.on.bind(session);
  const origClose = session.close.bind(session);
  const pull = (tries: number) => {
    if (closed || pulled || busy || tries <= 0) return;
    busy = true;
    readAntigravityTitle(spawner, { agentSessionId: session.sessionId }).then((title) => {
      busy = false;
      if (closed || pulled) return;
      if (title) {
        pulled = true;
        for (const fn of [...listeners]) fn({ t: "session_title", title });
      } else if (tries > 1) {
        win.setTimeout(() => pull(tries - 1), 4000);
      }
    }, () => {
      busy = false;
      if (!closed && !pulled && tries > 1) win.setTimeout(() => pull(tries - 1), 4000);
    });
  };
  origOn((ev) => {
    if (ev.t === "turn_end" && !pulled && !busy) win.setTimeout(() => pull(3), 2000);
  });
  session.on = (cb) => {
    listeners.add(cb);
    const off = origOn(cb);
    return () => { listeners.delete(cb); off(); };
  };
  session.close = () => { closed = true; listeners.clear(); return origClose(); };
}
