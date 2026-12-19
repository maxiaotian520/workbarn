import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  KnowledgeProject,
  ProjectMember,
  ProjectMemoryEntry,
  ProjectMemoryView,
  MemoryFact,
  MemoryStatus,
} from '@/common/platformTypes';
import { atomicWrite, canonical, hash, identity, locked, readJson, redact, safePath } from './io';
import { idleQuery, memoryContext, openUiRules, PLATFORM_RULES_FILE, textContent, type ContextEntry } from './context';
import { HybridIndex } from './intelligence/HybridIndex';
import { coexistVerdict, memoryTime } from './intelligence/coexist';
import { strongElsewhere } from './intelligence/retrieval';
import { MAP_FILE, mapModules, mapQuick, mapSection, mapUpsert, type MapUpdate } from './intelligence/moduleMap';

type Registry = { version: 1; projects: KnowledgeProject[] };

/** Shared memory scope for mail (compressed messages, threads, contacts); it is not a project folder. */
export const MAIL_SCOPE = 'mail';
/** A full memory block is sent again every this many messages, so a CLI that compacted its context relearns it. */
const FULL_CONTEXT_EVERY = 15;
/** How many of this scope's best matches a message may carry as text; other scopes are never attached. */
const HOME_ENTRIES = 12;
/** How many strong matches of other scopes a message may point at (title only). */
const ELSEWHERE_HINTS = 3;
/** Other projects named in the map block's live counts. */
const MAP_PROJECTS_SHOWN = 10;
/** Characters shown of each recent observation in a full block. */
const RECENT_SHOWN = 250;
/** A conversation's own messages are not attached to it again while they are this recent. */
const OWN_MESSAGES_MS = 12 * 60 * 60 * 1000;

/** Portable authoritative memory. Native provider session ids are provenance, never storage keys. */
export class MemoryStore {
  readonly base: string;
  readonly database: DatabaseSync;
  readonly index: HybridIndex;
  constructor(
    readonly platformRoot: string,
    readonly dataRoot = path.join(platformRoot, 'data')
  ) {
    this.base = safePath(dataRoot, 'knowledge');
    fs.mkdirSync(this.base, { recursive: true });
    this.database = new DatabaseSync(safePath(this.base, 'memory.sqlite'));
    this.database.exec(
      'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS entries(scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,title TEXT NOT NULL,text TEXT NOT NULL,revision INTEGER NOT NULL,pinned INTEGER NOT NULL,deleted INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(scope,id)); CREATE INDEX IF NOT EXISTS entries_scope ON entries(scope,deleted,updated_at);'
    );
    this.database.exec(
      'CREATE TABLE IF NOT EXISTS memory_revisions(scope TEXT,id TEXT,revision INTEGER,payload TEXT,at TEXT,PRIMARY KEY(scope,id,revision))'
    );
    // What each conversation has already been given, so later messages only carry what is new.
    this.database.exec(
      'CREATE TABLE IF NOT EXISTS memory_injections(conversation TEXT NOT NULL,scope TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,at TEXT NOT NULL,PRIMARY KEY(conversation,scope,id)); CREATE TABLE IF NOT EXISTS memory_conversations(conversation TEXT PRIMARY KEY,messages INTEGER NOT NULL,at TEXT NOT NULL)'
    );
    // Same-subject lookups (`siblings`) run on the send path; without this they scan every payload of the scope.
    this.database.exec(
      "CREATE INDEX IF NOT EXISTS entries_semantic_key ON entries(scope, json_extract(payload,'$.semanticKey'))"
    );
    this.index = new HybridIndex(this.database);
  }
  private registryFile(): string {
    return safePath(this.base, 'registry.json');
  }
  /** The registry file's text, re-read only when the file changed (it is consulted many times per send). */
  private registryCache?: { stamp: string; text: string };
  projects(): KnowledgeProject[] {
    const file = this.registryFile();
    let stamp: string;
    try {
      const stat = fs.statSync(file);
      stamp = stat.mtimeMs + ':' + stat.size;
    } catch {
      return [];
    }
    if (this.registryCache?.stamp !== stamp) {
      try {
        this.registryCache = { stamp, text: fs.readFileSync(file, 'utf8') };
      } catch {
        return readJson<Registry>(file, { version: 1, projects: [] }).projects;
      }
    }
    try {
      return (JSON.parse(this.registryCache.text) as Registry).projects ?? [];
    } catch {
      this.registryCache = undefined;
      return readJson<Registry>(file, { version: 1, projects: [] }).projects;
    }
  }
  async register(
    workspace: string,
    options?: { sidebar?: boolean; members?: ProjectMember[]; code?: boolean }
  ): Promise<KnowledgeProject> {
    const actual = canonical(workspace);
    return locked(safePath(this.base, 'registry.lock'), () => {
      const registry = readJson<Registry>(this.registryFile(), { version: 1, projects: [] });
      let project = this.match(registry.projects, actual);
      if (!project) {
        const platform = identity(canonical(this.platformRoot)) === identity(actual);
        project = {
          id: platform ? 'platform' : 'project_' + hash(identity(actual)).slice(0, 24),
          name: platform ? 'Workbarn' : path.basename(actual),
          workspace: actual,
          relativeWorkspace: path.relative(this.platformRoot, actual),
          createdAt: new Date().toISOString(),
        };
        registry.projects.push(project);
        atomicWrite(this.registryFile(), registry);
      }
      if (options?.sidebar !== undefined) {
        project.sidebar = options.sidebar;
        atomicWrite(this.registryFile(), registry);
      }
      if (options?.members !== undefined) {
        project.members = options.members;
        atomicWrite(this.registryFile(), registry);
      }
      if (options?.code !== undefined && Boolean(project.code) !== options.code) {
        if (options.code) project.code = true;
        else delete project.code;
        atomicWrite(this.registryFile(), registry);
      }
      const directory = this.directory(project.id);
      fs.mkdirSync(directory, { recursive: true });
      if (options || !fs.existsSync(safePath(directory, 'project.json')))
        atomicWrite(safePath(directory, 'project.json'), project);
      if (!fs.existsSync(safePath(directory, 'notes.md'))) atomicWrite(safePath(directory, 'notes.md'), '');
      return { ...project, workspace: actual };
    });
  }
  /**
   * The project a folder belongs to. The current location wins; after the platform folder was moved or copied, the
   * location recorded at registration still counts, so conversations that keep working there keep their memory.
   */
  private match(projects: KnowledgeProject[], actual: string): KnowledgeProject | undefined {
    const wanted = identity(actual);
    return (
      projects.find((row) => identity(this.resolveWorkspace(row)) === wanted) ??
      projects.find((row) => identity(row.workspace) === wanted)
    );
  }
  /** The registered project for a folder, without registering it. */
  find(workspace: string): KnowledgeProject | undefined {
    if (!fs.existsSync(workspace)) return undefined;
    const project = this.match(this.projects(), canonical(workspace));
    return project ? { ...project, workspace: this.resolveWorkspace(project) } : undefined;
  }
  resolveWorkspace(project: KnowledgeProject): string {
    const relocated = path.resolve(this.platformRoot, project.relativeWorkspace);
    return fs.existsSync(relocated) ? relocated : project.workspace;
  }
  project(id: string): KnowledgeProject {
    if (id === MAIL_SCOPE)
      return {
        id: MAIL_SCOPE,
        name: 'Mail',
        workspace: safePath(this.base, 'projects', MAIL_SCOPE),
        relativeWorkspace: '',
        createdAt: '2026-10-28T00:00:00.000Z',
      };
    const project = this.projects().find((row) => row.id === id);
    if (!project) throw new Error('Unknown project memory scope.');
    return { ...project, workspace: this.resolveWorkspace(project) };
  }
  directory(id: string): string {
    if (!/^(platform|project_[a-f0-9]{24}|mail)$/.test(id)) throw new Error('Invalid memory scope.');
    const directory = safePath(this.base, 'projects', id);
    if (id === MAIL_SCOPE && !fs.existsSync(safePath(directory, 'notes.md'))) {
      fs.mkdirSync(directory, { recursive: true });
      atomicWrite(safePath(directory, 'notes.md'), '');
    }
    return directory;
  }
  entries(id: string, query = '', offset = 0, limit = 100): ProjectMemoryEntry[] {
    this.project(id);
    return this.database
      .prepare(
        "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND (?='' OR instr(lower(title||char(10)||text),lower(?))>0) ORDER BY pinned DESC,updated_at DESC LIMIT ? OFFSET ?"
      )
      .all(id, query, query, Math.min(500, limit), Math.max(0, offset))
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry);
  }
  private entry(id: string, key: string): ProjectMemoryEntry | undefined {
    const row = this.database.prepare('SELECT payload FROM entries WHERE scope=? AND id=?').get(id, key);
    return row ? (JSON.parse(String(row.payload)) as ProjectMemoryEntry) : undefined;
  }
  private writeEntry(id: string, row: ProjectMemoryEntry): void {
    const previous = this.entry(id, row.id);
    if (previous)
      this.database
        .prepare('INSERT OR IGNORE INTO memory_revisions VALUES(?,?,?,?,?)')
        .run(id, previous.id, previous.revision, JSON.stringify(previous), new Date().toISOString());
    this.database
      .prepare(
        'INSERT INTO entries(scope,id,payload,title,text,revision,pinned,deleted,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET payload=excluded.payload,title=excluded.title,text=excluded.text,revision=excluded.revision,pinned=excluded.pinned,deleted=excluded.deleted,updated_at=excluded.updated_at'
      )
      .run(
        id,
        row.id,
        JSON.stringify(row),
        row.title,
        row.text,
        row.revision,
        row.pinned ? 1 : 0,
        row.deleted ? 1 : 0,
        row.updatedAt
      );
    this.index.upsert(id, row);
  }
  view(id: string, query = '', offset = 0, status = 'all'): ProjectMemoryView {
    const notes = fs.readFileSync(safePath(this.directory(id), 'notes.md'), 'utf8');
    const preferencesFile = safePath(this.base, 'preferences.md');
    const preferences = fs.existsSync(preferencesFile) ? fs.readFileSync(preferencesFile, 'utf8') : '';
    this.project(id);
    const allowed = ['all', 'active', 'superseded', 'disputed', 'archived'];
    if (!allowed.includes(status)) throw new Error('Invalid memory status filter.');
    const total = Number(
      this.database
        .prepare(
          "SELECT count(*) AS total FROM entries WHERE scope=? AND deleted=0 AND (?='all' OR coalesce(json_extract(payload,'$.status'),'active')=?)"
        )
        .get(id, status, status)?.total || 0
    );
    const matching = query.trim()
      ? this.index
          .search(id, query, 500, true)
          .filter((entry) => status === 'all' || (entry.status || 'active') === status)
      : undefined;
    const page = matching
      ? matching.slice(offset, offset + 100)
      : this.database
          .prepare(
            "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND (?='all' OR coalesce(json_extract(payload,'$.status'),'active')=?) ORDER BY pinned DESC,updated_at DESC LIMIT 100 OFFSET ?"
          )
          .all(id, status, status, Math.max(0, offset))
          .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry);
    return {
      project: this.project(id),
      directory: this.directory(id),
      revision: 0,
      notes,
      notesHash: hash(notes),
      preferences,
      preferencesHash: hash(preferences),
      entries: page,
      total: matching ? matching.length : total,
      offset,
      recordsDirectory: safePath(this.dataRoot, 'records', id),
      artifactsDirectory: safePath(this.dataRoot, 'artifacts', id),
    };
  }
  async saveNotes(id: string, notes: string, expectedHash: string): Promise<ProjectMemoryView> {
    if (notes.length > 100_000) throw new Error('Project notes exceed the size limit.');
    this.project(id);
    return locked(safePath(this.directory(id), 'memory.lock'), () => {
      const current = this.view(id);
      if (current.notesHash !== expectedHash)
        throw new Error('MEMORY_CONFLICT: Notes changed in another window. Refresh before saving.');
      const history = safePath(this.directory(id), 'revisions', Date.now() + '-' + randomUUID() + '.md');
      atomicWrite(history, current.notes);
      atomicWrite(safePath(this.directory(id), 'notes.md'), String(redact(notes)));
      return this.view(id);
    });
  }
  async savePreferences(text: string, expectedHash: string): Promise<void> {
    if (text.length > 30_000) throw new Error('Preferences exceed the size limit.');
    await locked(safePath(this.base, 'preferences.lock'), () => {
      const file = safePath(this.base, 'preferences.md');
      const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (hash(previous) !== expectedHash) throw new Error('MEMORY_CONFLICT: Preferences changed.');
      atomicWrite(safePath(this.base, 'preference-revisions', Date.now() + '-' + randomUUID() + '.md'), previous);
      atomicWrite(file, String(redact(text)));
    });
  }
  /** The map file: the user's master design of Workbarn (see intelligence/moduleMap.ts). */
  mapFile(): string {
    return safePath(this.base, MAP_FILE);
  }
  /** The whole map, or one module's details section. */
  readMap(module?: string): { file: string; modules: string[]; text: string } {
    const file = this.mapFile();
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    return { file, modules: mapModules(text), text: module ? mapSection(text, module) : text };
  }
  /** Adds, changes or removes one module of the map; the previous file is kept under map-revisions. */
  async updateMap(scope: string, update: MapUpdate): Promise<{ file: string; modules: string[]; quickSize: number }> {
    this.project(scope);
    return locked(safePath(this.base, 'map.lock'), () => {
      const file = this.mapFile();
      const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      // The log is read by the user: the date is the local one, not UTC.
      const now = new Date();
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
        .map((part) => String(part).padStart(2, '0'))
        .join('-');
      const next = String(redact(mapUpsert(previous, update, date)));
      if (previous)
        atomicWrite(safePath(this.base, 'map-revisions', Date.now() + '-' + randomUUID() + '.md'), previous);
      atomicWrite(file, next);
      this.audit({ action: 'map-update', scope, module: update.module, remove: update.remove === true });
      return { file, modules: mapModules(next), quickSize: mapQuick(next).length };
    });
  }
  /**
   * The map as attached to a conversation's full memory block: the two standing rules (look things up before
   * answering; keep the map current), the map's quick section, and live counts of what the shared memory holds.
   */
  mapBlock(home: string): string {
    const { file, text } = this.readMap();
    const quick = mapQuick(text);
    const rows = this.browse(home) as { scope: string; label: string; entries: number }[];
    const mail = rows.find((row) => row.scope === MAIL_SCOPE);
    const others = rows.filter((row) => row.scope !== home && row.scope !== MAIL_SCOPE);
    const live = [
      mail && home !== MAIL_SCOPE ? `mail: ${mail.entries} memories (scope "mail")` : '',
      others.length
        ? `${others.length} other projects with shared memory, most recent: ` +
          others
            // Folders of one-off chats ("codex-temp-1a2b3c4d") are counted but not worth naming.
            .filter((row) => !/^[a-z]+-temp-[0-9a-f]{6,}$/i.test(row.label))
            .slice(0, MAP_PROJECTS_SHOWN)
            .map((row) => `${row.label.slice(0, 30)} (${row.entries})`)
            .join(', ')
        : '',
    ].filter(Boolean);
    return [
      'Workbarn map (地图), the master design of Workbarn: which modules exist, what each holds and how to look inside (no contents). Standing user rules:',
      '1. Look before you answer: when the request touches mail or messages, another project, an earlier conversation or any module below, look it up first (memory tools, the module\u2019s own tools, or a sub-agent). Never say you do not know, and never guess, before searching.',
      '2. Keep the map current: whenever a module or function is added, changed or removed, in any conversation, call map_update before closing the task. A change without its map update is not finished.',
      quick
        ? `Modules (full map with each module’s design: map_read, or ${file}):\n${quick}`
        : `The map is still empty (${file}); add modules with map_update.`,
      live.length ? 'Live counts: ' + live.join('; ') + '. memory_browse lists every category.' : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  async remember(
    id: string,
    input: {
      title: string;
      text: string;
      kind?: ProjectMemoryEntry['kind'];
      conversationId?: string;
      messageId?: string;
      provider?: string;
      key?: string;
      semanticKey?: string;
    }
  ): Promise<ProjectMemoryEntry> {
    this.project(id);
    return locked(safePath(this.directory(id), 'memory.lock'), () => {
      const key = input.key || 'fact_' + randomUUID();
      const previous = this.entry(id, key);
      if (previous?.deleted || previous?.edited) return previous;
      const text = String(redact(input.text)).slice(0, 12000);
      if (!text.trim()) throw new Error('Memory text is empty.');
      if (previous?.text === text) return previous;
      const row: ProjectMemoryEntry = {
        id: key,
        title: input.title.slice(0, 160),
        text,
        kind: input.kind || 'fact',
        conversationId: input.conversationId,
        messageId: input.messageId,
        provider: input.provider,
        ...(input.semanticKey ? { semanticKey: input.semanticKey } : {}),
        createdAt: previous?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        revision: (previous?.revision || 0) + 1,
        pinned: previous?.pinned || false,
      };
      this.writeEntry(id, row);
      fs.appendFileSync(
        safePath(this.directory(id), 'events.jsonl'),
        JSON.stringify({ action: 'remember', entry: row }) + '\n'
      );
      return row;
    });
  }
  /**
   * A fact an agent asks to keep (memory_remember). Saving the same text again returns the memory that already
   * holds it; with a subject `key`, saving again updates that subject's memory (its earlier text stays in the
   * revisions) instead of adding another one.
   */
  async rememberFact(id: string, input: { title: string; text: string; key?: string }): Promise<ProjectMemoryEntry> {
    this.project(id);
    const subject = (input.key || '').trim().slice(0, 180);
    if (!subject) {
      const text = String(redact(input.text)).slice(0, 12000);
      const same = this.database
        .prepare(
          "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND text=? AND json_extract(payload,'$.kind')='fact' AND coalesce(json_extract(payload,'$.status'),'active')='active' LIMIT 1"
        )
        .get(id, text);
      if (same) return JSON.parse(String(same.payload)) as ProjectMemoryEntry;
    }
    return this.remember(id, {
      title: input.title,
      text: input.text,
      kind: 'fact',
      ...(subject ? { key: 'fact_' + hash('subject\n' + subject).slice(0, 32), semanticKey: subject } : {}),
    });
  }
  async edit(
    id: string,
    entryId: string,
    revision: number,
    patch: { text?: string; title?: string; pinned?: boolean; deleted?: boolean; status?: MemoryStatus },
    human: boolean
  ): Promise<ProjectMemoryEntry> {
    this.project(id);
    return locked(safePath(this.directory(id), 'memory.lock'), () => {
      this.database.exec('BEGIN IMMEDIATE');
      try {
        const row = this.entry(id, entryId);
        if (!row || row.deleted) throw new Error('Memory entry not found.');
        if (row.revision !== revision) throw new Error('MEMORY_CONFLICT: Memory changed. Refresh before saving.');
        if (!human && (row.edited || row.pinned))
          throw new Error('User-maintained memories can only be changed in the app.');
        if (patch.status !== undefined) {
          if (!['active', 'superseded', 'disputed', 'archived'].includes(patch.status))
            throw new Error('Invalid memory status.');
          if (!human) throw new Error('Only the user can resolve memory status.');
          row.status = patch.status;
        }
        if (patch.text !== undefined && !patch.text.trim()) throw new Error('Memory text is empty.');
        if (patch.text !== undefined) row.text = String(redact(patch.text)).slice(0, 12000);
        if (patch.title !== undefined) row.title = patch.title.slice(0, 160);
        if (patch.pinned !== undefined) row.pinned = patch.pinned;
        if (patch.deleted !== undefined) row.deleted = patch.deleted;
        if (human && patch.status === 'active' && row.semanticKey) {
          const others = this.database
            .prepare('SELECT payload FROM entries WHERE scope=? AND deleted=0')
            .all(id)
            .map((item) => JSON.parse(String(item.payload)) as ProjectMemoryEntry)
            .filter(
              (item) =>
                item.id !== row.id &&
                item.semanticKey === row.semanticKey &&
                (!item.status || item.status === 'active' || item.status === 'disputed')
            );
          for (const previous of others)
            this.writeEntry(id, {
              ...previous,
              status: 'superseded',
              supersededBy: row.id,
              revision: previous.revision + 1,
              updatedAt: new Date().toISOString(),
            });
          row.supersedes = [...new Set([...(row.supersedes || []), ...others.map((item) => item.id)])];
        }
        row.edited = human;
        row.revision++;
        row.updatedAt = new Date().toISOString();
        this.writeEntry(id, row);
        fs.appendFileSync(
          safePath(this.directory(id), 'events.jsonl'),
          JSON.stringify({ action: 'edit', human, entry: row }) + '\n'
        );
        this.database.exec('COMMIT');
        return row;
      } catch (error) {
        this.database.exec('ROLLBACK');
        throw error;
      }
    });
  }
  /** Marks a project private (its memory stays inside it) or shared (default). */
  async setPrivate(id: string, value: boolean): Promise<KnowledgeProject> {
    this.project(id);
    if (id === MAIL_SCOPE) throw new Error('Mail memory is always shared.');
    return locked(safePath(this.base, 'registry.lock'), () => {
      const registry = readJson<Registry>(this.registryFile(), { version: 1, projects: [] });
      const project = registry.projects.find((row) => row.id === id);
      if (!project) throw new Error('Unknown project memory scope.');
      project.private = value;
      atomicWrite(this.registryFile(), registry);
      atomicWrite(safePath(this.directory(id), 'project.json'), project);
      return { ...project, workspace: this.resolveWorkspace(project) };
    });
  }
  /** Scopes a conversation in `home` may read: every shared project, mail, and `home` itself even when private. */
  visibleScopes(home: string): string[] {
    const shared = this.projects()
      .filter((row) => row.id === home || !row.private)
      .map((row) => row.id);
    return [...new Set([home, ...shared, MAIL_SCOPE])];
  }
  /** Human label of a scope for memory listings ("Workbarn", a project name, "Mail"). */
  scopeLabel(id: string): string {
    if (id === MAIL_SCOPE) return 'Mail';
    return this.projects().find((row) => row.id === id)?.name || id;
  }
  /** Shared search: all visible scopes, the home scope first. */
  searchShared(home: string, query: string, limit = 30, includeHistorical = false): ProjectMemoryEntry[] {
    this.project(home);
    return this.index.searchMany(home, this.visibleScopes(home), query, limit, {}, includeHistorical);
  }
  /** Active memories of a subject (same scope, same semantic key) other than `entry`, newest first. */
  siblings(scope: string, entry: ProjectMemoryEntry, limit = 6): ProjectMemoryEntry[] {
    if (!entry.semanticKey) return [];
    return this.database
      .prepare("SELECT payload FROM entries WHERE scope=? AND json_extract(payload,'$.semanticKey')=? AND deleted=0")
      .all(scope, entry.semanticKey)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry)
      .filter((row) => row.id !== entry.id && (!row.status || row.status === 'active'))
      .toSorted((a, b) => memoryTime(b).localeCompare(memoryTime(a)))
      .slice(0, limit);
  }
  /** Decisions and preferences the user stated in this project, newest first: the standing rules of the project. */
  core(scope: string, limit = 12): ProjectMemoryEntry[] {
    return this.database
      .prepare(
        "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND json_extract(payload,'$.category') IN ('decision','preference') AND json_extract(payload,'$.verification')='user' AND coalesce(json_extract(payload,'$.status'),'active')='active' ORDER BY pinned DESC,coalesce(json_extract(payload,'$.validFrom'),updated_at) DESC LIMIT ?"
      )
      .all(scope, limit)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry);
  }
  /**
   * A window of an archived conversation around one message, for an agent that found the message in a search and
   * needs what was said before and after it. Only conversations of scopes `home` may read.
   */
  conversationWindow(
    home: string,
    conversation: string,
    options: { scope?: string; messageId?: string; before?: number; after?: number } = {}
  ): unknown {
    const visible = this.visibleScopes(home);
    if (options.scope && !visible.includes(options.scope)) throw new Error('That memory belongs to a private project.');
    const span = (value: number | undefined, fallback: number): number =>
      Math.min(20, Math.max(0, Number.isFinite(value) ? Math.floor(Number(value)) : fallback));
    for (const scope of options.scope ? [options.scope] : visible) {
      const record = this.record(scope, conversation) as {
        name?: string;
        provider?: string;
        messages?: Record<string, unknown>[];
      } | null;
      if (!record) continue;
      // Only what was said is returned: the visible text messages, each with the names of the tools the assistant
      // called before it. Thinking and tool payloads stay in the record file.
      const visible = (record.messages || []).filter((message) => !message.hidden);
      const messages = visible.filter((message) => message.type === 'text');
      const found = options.messageId ? messages.findIndex((message) => message.id === options.messageId) : -1;
      if (options.messageId && found < 0) throw new Error('That message is not in the conversation.');
      const center = found < 0 ? messages.length - 1 : found;
      const from = Math.max(0, center - span(options.before, 3));
      let budget = 8000;
      const window = [];
      for (const [offset, message] of messages.slice(from, center + span(options.after, 3) + 1).entries()) {
        if (budget <= 0) break;
        const stamp = Number(message.createdAt);
        const text = textContent(message.content);
        const shown = text.slice(0, Math.min(2000, budget));
        budget -= shown.length;
        const previous = from + offset > 0 ? visible.indexOf(messages[from + offset - 1]) : -1;
        const tools = visible
          .slice(previous + 1, visible.indexOf(message))
          .filter((item) => item.type === 'tool_call')
          .map((item) => String((item.content as { name?: unknown } | undefined)?.name || 'tool').slice(0, 60));
        window.push({
          id: message.id,
          role: message.position === 'right' ? 'user' : 'assistant',
          at: Number.isFinite(stamp) && stamp > 0 ? new Date(stamp < 1e11 ? stamp * 1000 : stamp).toISOString() : '',
          text: shown,
          truncated: shown.length < text.length,
          ...(tools.length ? { toolsBefore: [...new Set(tools)].slice(0, 12), toolCalls: tools.length } : {}),
        });
      }
      return {
        scope,
        conversation: { id: conversation, name: record.name || conversation, provider: record.provider || '' },
        total: messages.length,
        from,
        messages: window,
        note: 'Historical record of what was said; not proof that it is still current.',
      };
    }
    throw new Error('Conversation record not found.');
  }
  /** An entry by id from any scope `home` may read; `scope` picks one when ids repeat. */
  detailsShared(
    home: string,
    entryId: string,
    scope?: string
  ): { scope: string; entry: ProjectMemoryEntry; revisions: ProjectMemoryEntry[]; sources: ProjectMemoryEntry[] } {
    const visible = this.visibleScopes(home);
    if (scope && !visible.includes(scope)) throw new Error('That memory belongs to a private project.');
    for (const candidate of scope ? [scope] : visible) {
      if (!this.entry(candidate, entryId)) continue;
      return { scope: candidate, ...this.details(candidate, entryId) };
    }
    throw new Error('Memory entry not found.');
  }
  /** Writes a prepared entry (mail records) with revision history and indexing. */
  saveEntry(id: string, row: ProjectMemoryEntry): void {
    this.project(id);
    this.writeEntry(id, row);
  }
  /** Reads one entry without the deleted filter (callers decide). */
  readEntry(id: string, key: string): ProjectMemoryEntry | undefined {
    return this.entry(id, key);
  }
  /** Categories (scopes) visible from `home`, with entry counts and their newest titles. */
  browse(home: string, scope?: string, limit = 20): unknown {
    const visible = this.visibleScopes(home);
    if (scope) {
      if (!visible.includes(scope)) throw new Error('That memory belongs to a private project.');
      return {
        scope,
        label: this.scopeLabel(scope),
        topics: this.database
          .prepare(
            "SELECT id,title,json_extract(payload,'$.kind') AS kind,updated_at FROM entries WHERE scope=? AND deleted=0 AND coalesce(json_extract(payload,'$.status'),'active')='active' ORDER BY CASE json_extract(payload,'$.kind') WHEN 'mail-thread' THEN 0 WHEN 'contact' THEN 1 WHEN 'fact' THEN 2 ELSE 3 END, updated_at DESC LIMIT ?"
          )
          .all(scope, Math.min(100, limit))
          .map((row) => ({ id: row.id, title: row.title, kind: row.kind, at: row.updated_at })),
      };
    }
    const counts = this.database
      .prepare(
        `SELECT scope,count(*) AS total,max(updated_at) AS at FROM entries WHERE deleted=0 AND scope IN (${visible
          .map(() => '?')
          .join(',')}) GROUP BY scope`
      )
      .all(...visible);
    return counts
      .map((row) => ({ scope: row.scope, label: this.scopeLabel(String(row.scope)), entries: row.total, at: row.at }))
      .toSorted((a, b) => String(b.at).localeCompare(String(a.at)));
  }
  search(id: string, query: string): ProjectMemoryEntry[] {
    this.project(id);
    return this.index.search(id, query);
  }
  details(
    id: string,
    entryId: string
  ): { entry: ProjectMemoryEntry; revisions: ProjectMemoryEntry[]; sources: ProjectMemoryEntry[] } {
    this.project(id);
    const entry = this.entry(id, entryId);
    if (!entry || entry.deleted) throw new Error('Memory entry not found.');
    return {
      entry,
      revisions: this.database
        .prepare('SELECT payload FROM memory_revisions WHERE scope=? AND id=? ORDER BY revision DESC LIMIT 30')
        .all(id, entryId)
        .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry),
      sources: (entry.sourceIds || [])
        .map((key) => this.entry(id, key))
        .filter((row): row is ProjectMemoryEntry => !!row && !row.deleted),
    };
  }
  timeline(id: string, entryId: string): ProjectMemoryEntry[] {
    const detail = this.details(id, entryId),
      conversation = detail.entry.conversationId || detail.sources[0]?.conversationId;
    return this.database
      .prepare('SELECT payload FROM entries WHERE scope=? AND deleted=0 ORDER BY updated_at DESC LIMIT 500')
      .all(id)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry)
      .filter((row) => row.id === entryId || (conversation && row.conversationId === conversation))
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-30);
  }
  async consolidate(id: string, facts: MemoryFact[], sources: ProjectMemoryEntry[]): Promise<void> {
    this.project(id);
    await locked(safePath(this.directory(id), 'memory.lock'), () => {
      this.database.exec('BEGIN IMMEDIATE');
      try {
        for (const source of sources) {
          const latest = this.entry(id, source.id);
          if (!latest || latest.deleted || latest.edited || latest.revision !== source.revision)
            throw new Error('Memory source changed during extraction; retry required.');
        }
        for (const fact of facts) {
          const key = 'extracted_' + hash(fact.key + '\n' + fact.text).slice(0, 32);
          if (this.entry(id, key)) continue;
          const evidence = sources.filter((source) => fact.sourceIds.includes(source.id));
          if (!evidence.length) throw new Error('Memory source is missing.');
          const existing = this.database
            .prepare(
              "SELECT payload FROM entries WHERE scope=? AND json_extract(payload,'$.semanticKey')=? AND deleted=0"
            )
            .all(id, fact.key)
            .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry)
            .filter((row) => !row.status || row.status === 'active');
          const replacements = existing.filter((row) => fact.supersedes.includes(row.id) && !row.edited && !row.pinned);
          const explicitCorrection = evidence.some(
            (source) =>
              source.kind === 'request' &&
              /改为|改成|不再|更正|纠正|现在用|替换|instead|replace|change|correction|no longer|now use/i.test(
                source.text
              )
          );
          const newestEvidence = Math.max(
            ...evidence.map((source) => Date.parse(source.sourceAt || source.createdAt) || 0)
          );
          // Only an explicit correction by the user replaces memories, and only the ones it names. Any other claim
          // about a subject that already has memories is kept next to them (see coexistVerdict).
          const replaced = explicitCorrection
            ? replacements.filter(
                (row) =>
                  newestEvidence >= (Date.parse(memoryTime(row)) || 0) &&
                  (!row.category || row.category === fact.category)
              )
            : [];
          const mayReplace = replaced.length > 0;
          const verification = evidence.some((e) => e.kind === 'request') ? 'user' : 'reported';
          const validFrom = evidence
            .map((e) => e.sourceAt || e.createdAt)
            .toSorted()
            .at(-1);
          const verdict = mayReplace
            ? 'active'
            : coexistVerdict(
                { text: fact.text, category: fact.category, verification, at: validFrom || new Date().toISOString() },
                existing
              );
          if (verdict === 'duplicate') continue;
          const now = new Date().toISOString();
          const entry: ProjectMemoryEntry = {
            id: key,
            title: String(redact(fact.title)).slice(0, 160),
            text: String(redact(fact.text)),
            kind: fact.category === 'task' ? 'task' : 'fact',
            category: fact.category,
            semanticKey: fact.key,
            extracted: true,
            sourceIds: evidence.map((e) => e.id),
            supersedes: replaced.map((e) => e.id),
            verification,
            status: verdict,
            validFrom,
            conversationId: evidence[0].conversationId,
            provider: 'Workbarn',
            createdAt: now,
            updatedAt: now,
            revision: 1,
            pinned: false,
          };
          this.writeEntry(id, entry);
          if (mayReplace)
            for (const previous of replaced)
              this.writeEntry(id, {
                ...previous,
                status: 'superseded',
                supersededBy: key,
                revision: previous.revision + 1,
                updatedAt: now,
              });
        }
        for (const source of sources)
          if (!source.pinned && !source.edited)
            this.writeEntry(id, {
              ...source,
              status: 'archived',
              revision: source.revision + 1,
              updatedAt: new Date().toISOString(),
            });
        this.database.exec('COMMIT');
      } catch (error) {
        this.database.exec('ROLLBACK');
        throw error;
      }
    });
  }
  /**
   * The scope's latest two messages worth showing for continuity. With `conversation`, that conversation's own
   * messages are left out (its agent already has them), as are follow-up prompts and one-word replies.
   */
  recent(id: string, conversation?: string): ProjectMemoryEntry[] {
    this.project(id);
    return this.database
      .prepare(
        "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND json_extract(payload,'$.kind') IN ('request','result') AND coalesce(json_extract(payload,'$.status'),'active')='active' ORDER BY updated_at DESC LIMIT ?"
      )
      .all(id, conversation ? 40 : 2)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry)
      .filter((entry) => !conversation || (entry.conversationId !== conversation && !idleQuery(entry.text)))
      .slice(0, 2);
  }
  /**
   * Memory sent with a message. The first message of a conversation (and every few after) gets the full block: core
   * card, project notes, instructions and the memories most relevant to the message from every shared category.
   * Messages in between only carry memories the conversation has not been given yet.
   */
  context(id: string, query: string, conversation?: string, extra = ''): string {
    const composed = this.composeContext(id, query, conversation, extra);
    if (conversation) this.recordInjection(conversation, composed.used);
    return composed.text;
  }
  /**
   * Builds the memory block exactly as `context` does, without recording it. Use `recordInjection` once the block
   * is really sent, so a block that is never sent does not advance the conversation's full/incremental counter.
   * `results` is the unfiltered shared search the block was built from.
   */
  composeContext(
    id: string,
    query: string,
    conversation?: string,
    extra = '',
    options: { generalRules?: boolean } = {}
  ): { text: string; used: ContextEntry[]; full: boolean; results: ProjectMemoryEntry[] } {
    // Only the notes, preferences and artifacts folder are needed here; `view` would also page through entries.
    this.project(id);
    const notes = fs.readFileSync(safePath(this.directory(id), 'notes.md'), 'utf8');
    const preferencesFile = safePath(this.base, 'preferences.md');
    const preferences = fs.existsSync(preferencesFile) ? fs.readFileSync(preferencesFile, 'utf8') : '';
    // Rules that only make sense inside Workbarn (they are kept out of the CLIs' own rule files).
    const platformRulesFile = safePath(this.base, PLATFORM_RULES_FILE);
    const platformRules = fs.existsSync(platformRulesFile) ? fs.readFileSync(platformRulesFile, 'utf8') : '';
    const artifactsDirectory = safePath(this.dataRoot, 'artifacts', id);
    fs.mkdirSync(artifactsDirectory, { recursive: true });
    const seen = new Map<string, number>();
    let messages = 0;
    if (conversation) {
      messages = Number(
        this.database.prepare('SELECT messages FROM memory_conversations WHERE conversation=?').get(conversation)
          ?.messages || 0
      );
      for (const row of this.database
        .prepare('SELECT scope,id,revision FROM memory_injections WHERE conversation=?')
        .all(conversation))
        seen.set(String(row.scope) + '\u0000' + String(row.id), Number(row.revision));
    }
    const full = !conversation || messages % FULL_CONTEXT_EVERY === 0;
    // A follow-up prompt or a one-word reply has nothing to search for: no block between full ones, no search.
    const idle = idleQuery(query);
    if (idle && !full) return { text: '', used: [], full, results: [] };
    // One shared search: this scope's best matches are attached as text, strong matches elsewhere as pointers.
    const results = idle ? [] : this.searchShared(id, query, 60);
    const spoken = (entry: ProjectMemoryEntry): boolean => entry.kind === 'request' || entry.kind === 'result';
    const now = Date.now();
    // Not worth attaching: follow-up prompts and one-word replies kept as messages, and what was said in this very
    // conversation a short while ago (its agent still has it; older messages may have been compacted away).
    const noise = (entry: ProjectMemoryEntry): boolean =>
      spoken(entry) &&
      (idleQuery(entry.text) ||
        (Boolean(conversation) &&
          entry.conversationId === conversation &&
          now - Date.parse(entry.createdAt) < OWN_MESSAGES_MS));
    const active = results.filter((entry) => (!entry.status || entry.status === 'active') && !noise(entry));
    const fresh = (entry: ProjectMemoryEntry): boolean =>
      full || seen.get((entry.scope || id) + '\u0000' + entry.id) !== entry.revision;
    const labelled = (entry: ProjectMemoryEntry): ContextEntry => ({
      ...entry,
      scope: entry.scope || id,
      label: this.scopeLabel(entry.scope || id),
    });
    // The best few are picked first and only then reduced to what is new, so a conversation that stays on one
    // subject is not topped up with ever weaker matches on every message.
    const found = active
      .filter((entry) => (entry.scope || id) === id)
      .slice(0, HOME_ENTRIES)
      .filter(fresh)
      .map(labelled);
    const hints = strongElsewhere(active, id).slice(0, ELSEWHERE_HINTS).filter(fresh).map(labelled);
    const { text, used } = memoryContext({
      scope: id,
      full,
      notes,
      notesFile: safePath(this.directory(id), 'notes.md'),
      preferences,
      platformRules,
      generalRules: full && options.generalRules ? this.generalRules() : '',
      openUi: full ? openUiRules(this.dataRoot) : '',
      entries: found,
      hints,
      map: full ? this.mapBlock(id) : '',
      core: full ? this.core(id) : [],
      related: (entry) => this.siblings(entry.scope, entry),
      artifacts: artifactsDirectory,
      recent: full
        ? this.recent(id, conversation)
            .map((entry) => entry.id + ': ' + entry.text.slice(0, RECENT_SHOWN))
            .join('\n')
        : '',
      extra: full ? extra : '',
    });
    return { text, used, full, results };
  }
  /**
   * The general rules and skills catalog for an agent that reads no rule file of its own (anything but Claude Code
   * and Codex, whose CLI homes carry CLAUDE.md / AGENTS.md and the skills). The source is the Codex home's copy: the
   * compact version of the same rules, synced from ~/.codex at every start.
   */
  generalRules(): string {
    const home = safePath(this.dataRoot, 'cli-home', 'codex');
    const rulesFile = path.join(home, 'AGENTS.md');
    const rules = fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, 'utf8').trim() : '';
    const skillsDirectory = path.join(home, 'skills');
    const skills = fs.existsSync(skillsDirectory)
      ? fs
          .readdirSync(skillsDirectory, { withFileTypes: true })
          .filter((item) => item.isDirectory())
          .flatMap((item) => {
            const file = path.join(skillsDirectory, item.name, 'SKILL.md');
            if (!fs.existsSync(file)) return [];
            const found = /^description:[ \t]*(.+)$/m.exec(fs.readFileSync(file, 'utf8'));
            const description = (found?.[1] || '').trim().replace(/^["']|["']$/g, '');
            return [`- ${item.name}：${description.slice(0, 240)}（${file}）`];
          })
      : [];
    return [rules, skills.length ? '技能目录（用到时先读对应的 SKILL.md 全文再做）：\n' + skills.join('\n') : '']
      .filter(Boolean)
      .join('\n\n');
  }
  /** Marks a sent block's memories as given to the conversation and counts the message (see `context`). */
  recordInjection(conversation: string, used: ContextEntry[]): void {
    const now = new Date().toISOString();
    const mark = this.database.prepare('INSERT OR REPLACE INTO memory_injections VALUES(?,?,?,?,?)');
    for (const entry of used) mark.run(conversation, entry.scope, entry.id, entry.revision, now);
    this.database
      .prepare(
        'INSERT INTO memory_conversations VALUES(?,1,?) ON CONFLICT(conversation) DO UPDATE SET messages=messages+1,at=excluded.at'
      )
      .run(conversation, now);
  }
  async operation(id: string, command: string, output: string, failed = false): Promise<string> {
    this.project(id);
    const key = randomUUID();
    const file = safePath(this.dataRoot, 'records', id, 'operations', key + '.json');
    atomicWrite(
      file,
      redact({ id: key, kind: 'workspace-command', command, output, failed, at: new Date().toISOString() })
    );
    await this.remember(id, {
      key: 'command_' + key,
      kind: 'task',
      provider: 'Workbarn',
      title: command.slice(0, 100),
      text: command + '\nFull record: ' + file + (failed ? '\nError:\n' : '\nResult:\n') + output,
    });
    return file;
  }
  audit(event: Record<string, unknown>): void {
    const directory = safePath(this.dataRoot, 'audit');
    fs.mkdirSync(directory, { recursive: true });
    fs.appendFileSync(
      safePath(directory, new Date().toISOString().slice(0, 10) + '.jsonl'),
      JSON.stringify(redact({ at: new Date().toISOString(), ...event })) + '\n'
    );
  }
  close(): void {
    this.database.close();
  }
  records(id: string): { id: string; name: string; updatedAt: string; provider: string }[] {
    this.project(id);
    const directory = safePath(this.dataRoot, 'records', id);
    if (!fs.existsSync(directory)) return [];
    return fs
      .readdirSync(directory)
      .filter((file) => file.endsWith('.json'))
      .map((file) => {
        const row = readJson<Record<string, unknown>>(safePath(directory, file), {});
        return {
          id: String(row.id),
          name: String(row.name || row.id),
          updatedAt: String(row.updatedAt || ''),
          provider: String(row.provider || ''),
        };
      })
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  record(id: string, conversation: string): unknown {
    this.project(id);
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(conversation)) throw new Error('Invalid conversation id.');
    return readJson(safePath(this.dataRoot, 'records', id, conversation + '.json'), null);
  }
}
