// PanelHost: what ui/ gets. This is the only place that knows both the UI's needs and Zotero's APIs.
import type { AgentRuntime, BackendId, Catalog, ContextChip, PanelHost, Spawner } from "../types.ts";
import { BACKENDS, CALLOUT_GUIDE, DRAWING_GUIDE, FORMAT_GUIDE, TOOL_SHEET, buildBrief, catalogOf, createRuntime, dirnameOf, isNative, prepareWorkspace, resumeCommand } from "../agent/index.ts";
import { ContextTracker, stripBidi } from "./context.ts";
import { describeContext } from "./describe.ts";
import { dropChips } from "./drop.ts";
import { createDoctor, findCli } from "./doctor.ts";
import * as keychain from "./keychain.ts";
import { saveNote } from "./note.ts";
import { pageChip, pageHit } from "./page.ts";
import { createPapers } from "./paper.ts";
import { openTarget } from "./open.ts";
import { chipForHit, search } from "./search.ts";
import { createGeckoSpawner } from "./spawn-gecko.ts";
import { createSettingsHost } from "./settings-host.ts";
import { attachAntigravityTitlePull, deleteAntigravitySession, prepareAntigravitySession, renameAntigravitySession } from "./antigravity.ts";
import { t } from "../i18n.ts";

const AGY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function antigravityConversationsDir(): string | null {
  try {
    const forced = Services.env.get("ZOTERO_AGENT_GEMINI_DIR");
    const base = forced || PathUtils.join(Services.dirsvc.get("Home", Ci.nsIFile).path, ".gemini");
    return PathUtils.join(base, "antigravity", "conversations");
  } catch { return null; }
}

export interface HostBundle {
  host: PanelHost;
  spawner: Spawner;
  context: ContextTracker;
  /** chooseImage without the picker: the in-Zotero test imports a file through it. */
  importImage(path: string): Promise<{ name: string; dataUrl: string }>;
  /** The user is about to write (the composer has focus): start preparing the focused PDF's text. */
  prefetchPaper(): void;
  /** A catalog this panel has read, for Zotero's Settings pane, which must not start an agent to show one. */
  knownCatalog(b: BackendId): Catalog | undefined;
  dispose(): void;
}

export function createHost(opts: { id: string; version: string; win: any; dataDir: string }): HostBundle {
  const { win, dataDir } = opts;
  const sh = createSettingsHost(opts);
  const { settings, store, images, skills, chatFolder, defaultFolder } = sh;
  const spawner = createGeckoSpawner();
  const context = new ContextTracker(opts.id);
  context.start(win);
  const base = createRuntime({ spawner, bridgeDir: PathUtils.join(dataDir, "bridges"), customAgent: () => settings().customAgent });
  const known = new Map<BackendId, Catalog>();
  // What each backend offers (models, modes, efforts), as its sessions said, kept across runs: the pickers show it when
  // the panel opens without an agent being started to ask. A bridge of another version is asked again (by the first chat).
  const catalogFile = PathUtils.join(dataDir, "catalogs.json");
  const bridgeOf = (b: BackendId): string => (b === "custom" || isNative(BACKENDS[b]) ? "" : BACKENDS[b].version);
  type Kept = Record<string, { bridge: string; catalog: Catalog } | undefined>;
  let kept: Promise<Kept> | null = null;
  const readKept = () => (kept ??= IOUtils.readUTF8(catalogFile).then((text: string) => (JSON.parse(text) ?? {}) as Kept).catch(() => ({} as Kept)));
  async function remember(b: BackendId, catalog: Catalog): Promise<void> {
    known.set(b, catalog);
    if (b === "custom") return; // its command may change with every save: never kept
    const all = await readKept();
    const next = { bridge: bridgeOf(b), catalog };
    if (JSON.stringify(all[b]) === JSON.stringify(next)) return;
    all[b] = next;
    await IOUtils.makeDirectory(dataDir, { createAncestors: true, ignoreExisting: true });
    await IOUtils.writeUTF8(catalogFile, JSON.stringify(all), { tmpPath: `${catalogFile}.tmp` });
  }
  // Wherever zotero-cli is, the agent's shell must find it: its folder goes on the agent's PATH.
  const runtime: AgentRuntime = {
    ...base,
    catalog: (b) => base.catalog(b).then((c) => { void remember(b, c).catch((e) => Zotero.logError(e)); return c; }),
    async cached(b) {
      if (b === "custom") return undefined;
      const hit = known.get(b);
      if (hit) return hit;
      const k = (await readKept())[b];
      if (!k || k.bridge !== bridgeOf(b) || !Array.isArray(k.catalog?.models)) return undefined;
      known.set(b, k.catalog);
      return k.catalog;
    },
    async start(o) {
      const cli = await findCli(spawner, await spawner.baseEnv());
      let start = o;
      if (o.backend === "antigravity" && !o.ephemeral && !o.locked) {
        try {
          const synced = await prepareAntigravitySession(spawner, {
            cwd: o.cwd,
            ...(o.resumeSessionId ? { agentSessionId: o.resumeSessionId } : {}),
            ...(o.sessionTitle ? { title: o.sessionTitle } : {}),
            projectName: "Zotero-Agent",
          });
          start = { ...o, resumeSessionId: synced.agentSessionId, freshNativeSession: synced.freshNativeSession };
        } catch (e) {
          Zotero.logError(e);
        }
      }
      const session = await base.start(cli ? { ...start, path: [dirnameOf(cli), ...(start.path ?? [])] } : start);
      if (o.backend === "antigravity" && !o.ephemeral && !o.locked && !o.sessionTitle) attachAntigravityTitlePull(spawner, win, session);
      // A chat's session has just said what the backend offers.
      if (!o.locked && !o.ephemeral) void remember(o.backend, catalogOf(session, o, known.get(o.backend))).catch((e) => Zotero.logError(e));
      return session;
    },
  };
  const check = createDoctor({ win, spawner, runtime, settings });
  // Agent folders whose zotero-cli skill this run has already brought up to date (`folder`, then where zotero-cli is).
  const prepared = new Set<string>();
  const doctor = () => { prepared.clear(); return check(); };
  const papers = createPapers({ dataDir, defaultFolder, chatFolder });
  // The context settings decide what the tracker hands over, wherever they were changed.
  const offSettings = sh.host.onSettingsChange(() => context.refresh());

  const host: PanelHost = {
    ...sh.host,
    runtime,
    currentContext() {
      const s = settings();
      if (!s.followFocus) return [];
      return context.current(win)
        .filter((c) => s.attachSelection || c.kind !== "selection")
        .map((c) => (c.kind === "area" && !s.attachAreas ? { ...c, image: undefined } : c));
    },
    onContextChange: (cb) => context.on(cb),
    async search(q) {
      const reader = context.activeReader(win);
      const page = reader ? pageHit(reader, q) : null;
      const hits = await search(win, q, reader?._item ?? null);
      return page ? [page, ...hits] : hits;
    },
    async chipFor(hit) {
      if (hit.kind === "page") return pageChip(win, context.activeReader(win), hit);
      let text: string | undefined;
      if (hit.kind === "annotation" && hit.ref.annotationKey) {
        const a = Zotero.Items.getByLibraryAndKey(hit.ref.libraryID, hit.ref.annotationKey);
        text = a?.annotationText || a?.annotationComment || undefined;
      }
      return chipForHit(hit, text);
    },
    open: (target) => openTarget(win, target),
    dropChips: (data) => dropChips(context, data),
    paperContext: (chips, ready) => papers.context(chips, ready),
    describeContext: (chips: ContextChip[]) => describeContext(chips),

    async setSettings(patch) { await sh.host.setSettings(patch); context.refresh(); },
    async resetSettings() { await sh.host.resetSettings(); context.refresh(); },

    async sessions() {
      const list = await store.sessions();
      const convDir = antigravityConversationsDir();
      if (!convDir || !list.some((s) => s.backend === "antigravity" && AGY_UUID.test(s.agentSessionId))) return list;
      try {
        if (!(await IOUtils.exists(convDir))) return list;
        const children: string[] = await IOUtils.getChildren(convDir);
        const dbs = new Set(children.map((p) => PathUtils.filename(p)).filter((n) => n.endsWith(".db")));
        // Never wipe history if the conversations folder is empty (e.g. profile synced to another machine).
        if (!dbs.size) return list;
        const kept = [];
        for (const s of list) {
          if (s.backend === "antigravity" && AGY_UUID.test(s.agentSessionId) && !dbs.has(`${s.agentSessionId}.db`)) {
            await store.deleteSession(s.id).catch(() => {});
            continue;
          }
          kept.push(s);
        }
        return kept;
      } catch {
        return list;
      }
    },
    loadEvents: (id) => store.loadEvents(id),
    appendEvent: (s, ev) => store.appendEvent(s, ev),
    async deleteSession(id) {
      const target = (await store.sessions()).find((s) => s.id === id);
      await store.deleteSession(id);
      if (target?.backend === "antigravity" && AGY_UUID.test(target.agentSessionId)) {
        void deleteAntigravitySession(spawner, { agentSessionId: target.agentSessionId }).catch((e) => Zotero.logError(e));
      }
    },
    async renameSession(id, title) {
      await store.renameSession(id, title);
      const target = (await store.sessions()).find((s) => s.id === id);
      if (target?.backend === "antigravity" && target.agentSessionId) {
        void renameAntigravitySession(spawner, { agentSessionId: target.agentSessionId, title }).catch((e) => Zotero.logError(e));
      }
    },
    paperTitle(chips: ContextChip[]): string | null {
      return host.paperInfo?.(chips)?.title ?? null;
    },
    paperInfo(chips: ContextChip[]): { libraryID: number; itemKey: string; title: string } | null {
      // The same resolution describe.ts gives the <zotero-context> block: the open reader's paper, else the first item chip.
      const ref = chips.find((c) => c.kind === "reader" && c.ref.itemKey)?.ref ?? chips.find((c) => c.kind === "item" && c.ref.itemKey)?.ref;
      if (!ref?.itemKey) return null;
      const item = Zotero.Items.getByLibraryAndKey(ref.libraryID, ref.itemKey);
      const title = item ? stripBidi(String(item.getDisplayTitle() ?? "")) : "";
      return title ? { libraryID: ref.libraryID, itemKey: ref.itemKey, title } : null;
    },
    async saveFile(name, data, mime) {
      const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
      const ext = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase() ?? "";
      fp.init(win.browsingContext, t("common.save"), Ci.nsIFilePicker.modeSave);
      fp.defaultString = name;
      if (ext) { fp.appendFilter(`${ext.toUpperCase()} (${mime})`, `*.${ext}`); fp.defaultExtension = ext; }
      const result: number = await new Promise((r) => fp.open(r));
      if (result !== Ci.nsIFilePicker.returnOK && result !== Ci.nsIFilePicker.returnReplace) return null;
      let path: string = fp.file.path;
      if (ext && !path.toLowerCase().endsWith(`.${ext}`)) path += `.${ext}`;
      if (typeof data === "string") await IOUtils.writeUTF8(path, data);
      else await IOUtils.write(path, data);
      return path;
    },
    saveNote: (note) => saveNote(win, context, note),
    resumeCommand: (s) => resumeCommand(s.backend, s.cwd, s.agentSessionId),

    doctor,
    async prepareSession(resumeIn, backend) {
      const env = await spawner.baseEnv();
      const zoteroCli = await findCli(spawner, env);
      // A chat being resumed runs in the folder it started in; agents look a session up by its folder.
      const dir = resumeIn || chatFolder();
      // The installer is a Python start per call, and every new chat is a session: it runs once per folder and Zotero
      // run (a newer zotero-cli's skill arrives with the next start, or with Recheck), unless the skill is not there.
      const done = `${dir}\n${zoteroCli ?? ""}`;
      let cwd = dir;
      if (!prepared.has(done) || !(await IOUtils.exists(PathUtils.join(dir, ".claude", "skills", "zotero-cli", "SKILL.md")).catch(() => false))) {
        cwd = await prepareWorkspace(spawner, dir, { ...(zoteroCli ? { zoteroCli } : {}), refresh: dir === defaultFolder() });
        prepared.add(done);
      }
      const s = settings();
      const b = backend ?? s.backend;
      // The skills that are on go into the agent's folder (Claude and Codex also find them there by themselves).
      await skills.sync(cwd, (await skills.host.list()).filter((k) => !s.skills?.[k.name]?.off).map((k) => k.name)).catch((e) => Zotero.logError(e));
      const key = s.auth[b] === "api-key" ? await keychain.getApiKey(b) : null;
      const varName = keychain.API_KEY_ENV[b];
      return { cwd, brief: `${buildBrief()}\n\n${TOOL_SHEET}\n\n${DRAWING_GUIDE}\n\n${CALLOUT_GUIDE}\n\n${FORMAT_GUIDE}`, env: key && varName ? { [varName]: key } : {} };
    },
  };
  return { host, spawner, context, prefetchPaper: () => papers.prefetch(host.currentContext()), importImage: images.importImage, knownCatalog: (b) => b === "custom" ? undefined : known.get(b), dispose: () => { offSettings(); sh.dispose(); context.stop(); } };
}
