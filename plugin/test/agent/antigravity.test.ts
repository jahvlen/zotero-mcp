import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import { BACKENDS, BACKEND_IDS, isNative, resumeCommand } from "../../src/agent/backends.ts";
import { createRuntime } from "../../src/agent/runtime.ts";
import { deleteAntigravitySession, prepareAntigravitySession, readAntigravityTitle, renameAntigravitySession } from "../../src/zotero/antigravity.ts";
import { createNodeSpawner } from "../node-spawner.ts";
import { cleanupTemp, collect, fakeBin, tempDir, textOf } from "./helpers.ts";

after(cleanupTemp);

const MOCK = fileURLToPath(new URL("../mock-agent.mjs", import.meta.url));

function setup(env: Record<string, string> = {}) {
  const dir = tempDir();
  const dump = `${dir}/dump.json`;
  const bin = fakeBin({ agy: `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(MOCK)} "$@"` });
  const spawner = createNodeSpawner({ graceMs: 500, baseEnv: { PATH: `${bin}:/usr/bin:/bin`, HOME: tempDir("zmc-agy-home-"), MOCK_DUMP: dump, ...env } });
  const runtime = createRuntime({ spawner, bridgeDir: `${dir}/never-installed` });
  return { dir, dump, runtime, spawner };
}

describe("antigravity backend and sync", () => {
  it("is a native ACP backend using `agy acp --app-data-dir antigravity` and session/resume", () => {
    assert.ok(BACKEND_IDS.includes("antigravity"));
    const spec = BACKENDS.antigravity;
    assert.ok(isNative(spec) && !("pkg" in spec));
    assert.deepEqual(spec.acpArgs, ["acp", "--app-data-dir", "antigravity"]);
    assert.equal(spec.resumeVia, "session/resume");
    assert.equal(spec.closeSession, true);
    assert.equal(resumeCommand("antigravity", "/Users/you/Documents/Zotero-Agent", "cid-1"), "cd '/Users/you/Documents/Zotero-Agent' && agy --conversation cid-1");
  });

  it("detects agy on PATH and falls back to antigravity-cli --sandbox when locked", async () => {
    const { dir, dump, runtime } = setup();
    const st = (await runtime.detect()).find((s) => s.id === "antigravity");
    assert.deepEqual(st, { id: "antigravity", label: "Antigravity", available: true });

    const locked = await runtime.start({ backend: "antigravity", cwd: dir, brief: "LOCKED", locked: true });
    await locked.close();
    assert.deepEqual(JSON.parse(readFileSync(dump, "utf8")).argv, ["acp", "--app-data-dir", "antigravity-cli", "--sandbox"]);
  });

  it("freshNativeSession resumes a pre-created id while still sending brief on the first prompt", async () => {
    const { dir, dump, runtime } = setup();
    const s = await runtime.start({
      backend: "antigravity",
      cwd: dir,
      brief: "ZOTERO_BRIEF",
      resumeSessionId: "cascade-fresh-1",
      freshNativeSession: true,
    });
    try {
      assert.deepEqual(JSON.parse(readFileSync(dump, "utf8")).argv, ["acp", "--app-data-dir", "antigravity"]);
      const c = collect(s);
      await s.prompt({ text: "SCENARIO:brief" });
      assert.match(textOf(c.events), /ZOTERO_BRIEF/);
    } finally {
      await s.close();
    }
  });

  it("binds default chat folder into an existing Zotero project, starts a cascade, and mirrors renames", async () => {
    const geminiDir = tempDir("zmc-agy-gemini-");
    const daemonDir = `${geminiDir}/antigravity/daemon`;
    mkdirSync(daemonDir, { recursive: true });
    const cwd = tempDir("zmc-agy-cwd-");
    const calls: { method: string; body: any }[] = [];
    const project = { id: "proj-zotero", name: "Zotero-Agent", projectResources: { resources: [{ folderUri: "file:///old/Zotero" }] } };

    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => { raw += d; });
      req.on("end", () => {
        const method = String(req.url || "").split("/").pop() || "";
        const body = raw ? JSON.parse(raw) : {};
        calls.push({ method, body });
        res.setHeader("content-type", "application/json");
        if (method === "ListProjects") return res.end(JSON.stringify({ projectIds: [project.id] }));
        if (method === "ReadProject") return res.end(JSON.stringify({ project }));
        if (method === "UpdateProject") { Object.assign(project, body.project); return res.end(JSON.stringify({ project })); }
        if (method === "StartCascade") return res.end(JSON.stringify({ cascadeId: "cascade-99" }));
        if (method === "GetAllCascadeTrajectories") return res.end(JSON.stringify({ trajectorySummaries: { "cascade-99": { summary: "AI Summarised Paper Title" } } }));
        if (method === "LoadTrajectory" || method === "UpdateConversationAnnotations" || method === "DeleteCascadeTrajectory") return res.end(JSON.stringify({}));
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "unknown" }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const addr = srv.address();
      assert.ok(addr && typeof addr === "object");
      writeFileSync(`${daemonDir}/hub_${process.pid}.json`, JSON.stringify({ pid: process.pid, httpPort: addr.port, csrfToken: "tok-1" }));
      const spawner = createNodeSpawner({ baseEnv: { PATH: process.env.PATH || "/usr/bin:/bin", ZOTERO_AGENT_GEMINI_DIR: geminiDir } });
      const prep = await prepareAntigravitySession(spawner, { cwd, title: "Attention paper", projectName: "Zotero-Agent" });
      assert.deepEqual(prep, { agentSessionId: "cascade-99", freshNativeSession: true });
      assert.equal(project.projectResources.resources.length, 2);
      assert.ok(calls.some((c) => c.method === "StartCascade" && c.body.projectEnvConfig?.projectId === "proj-zotero"));
      assert.ok(calls.some((c) => c.method === "UpdateConversationAnnotations" && c.body.annotations?.title === "Attention paper"));

      await renameAntigravitySession(spawner, { agentSessionId: "cascade-99", title: "Renamed title" });
      assert.ok(calls.some((c) => c.method === "UpdateConversationAnnotations" && c.body.annotations?.title === "Renamed title"));

      assert.equal(await readAntigravityTitle(spawner, { agentSessionId: "cascade-99" }), "AI Summarised Paper Title");

      await deleteAntigravitySession(spawner, { agentSessionId: "cascade-99" });
      assert.ok(calls.some((c) => c.method === "DeleteCascadeTrajectory" && c.body.cascadeId === "cascade-99"));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("prefers a project already bound to cwd over an alphabetically earlier duplicate or renamed project", async () => {
    const geminiDir = tempDir("zmc-agy-gemini-");
    const daemonDir = `${geminiDir}/antigravity/daemon`;
    mkdirSync(daemonDir, { recursive: true });
    const cwd = realpathSync(tempDir("zmc-agy-cwd-"));
    const cwdUri = pathToFileURL(cwd).href;
    const calls: { method: string; body: any }[] = [];
    const projects = new Map<string, any>([
      ["11111111-1111-4111-8111-111111111111", { id: "11111111-1111-4111-8111-111111111111", name: "Zotero-Agent", projectResources: { resources: [{ folderUri: "file:///other/dir" }] } }],
      ["99999999-9999-4999-8999-999999999999", { id: "99999999-9999-4999-8999-999999999999", name: "Zotero-Agent", projectResources: { resources: [{ folderUri: cwdUri }] } }],
    ]);

    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => { raw += d; });
      req.on("end", () => {
        const method = String(req.url || "").split("/").pop() || "";
        const body = raw ? JSON.parse(raw) : {};
        calls.push({ method, body });
        res.setHeader("content-type", "application/json");
        if (method === "ListProjects") return res.end(JSON.stringify({ projectIds: [...projects.keys()] }));
        if (method === "ReadProject") return res.end(JSON.stringify({ project: projects.get(body.id) }));
        if (method === "StartCascade") return res.end(JSON.stringify({ cascadeId: "cascade-cwd" }));
        if (method === "LoadTrajectory" || method === "UpdateConversationAnnotations") return res.end(JSON.stringify({}));
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "unknown" }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const addr = srv.address();
      assert.ok(addr && typeof addr === "object");
      writeFileSync(`${daemonDir}/hub_${process.pid}.json`, JSON.stringify({ pid: process.pid, httpPort: addr.port, csrfToken: "tok-2" }));
      const spawner = createNodeSpawner({ baseEnv: { PATH: process.env.PATH || "/usr/bin:/bin", ZOTERO_AGENT_GEMINI_DIR: geminiDir } });

      // 1. Matches the later-ID project that already includes cwd instead of the alphabetically earlier duplicate
      await prepareAntigravitySession(spawner, { cwd, projectName: "Zotero-Agent" });
      assert.equal(calls.filter((c) => c.method === "StartCascade").at(-1)?.body.projectEnvConfig?.projectId, "99999999-9999-4999-8999-999999999999");

      // 2. Still matches the cwd-bound project even if the user renamed it in Antigravity App
      projects.delete("11111111-1111-4111-8111-111111111111");
      projects.get("99999999-9999-4999-8999-999999999999").name = "My Research";
      await prepareAntigravitySession(spawner, { cwd, projectName: "Zotero-Agent" });
      assert.equal(calls.filter((c) => c.method === "StartCascade").at(-1)?.body.projectEnvConfig?.projectId, "99999999-9999-4999-8999-999999999999");
      assert.ok(!calls.some((c) => c.method === "CreateProject"));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
