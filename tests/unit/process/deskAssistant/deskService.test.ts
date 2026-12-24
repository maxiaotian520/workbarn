import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeskAssistantState, InboxBackfillState, InboxMessage, InboxReminder } from '@/common/platformTypes';
import type { TaskEntry } from '@process/startup/taskLoop/rules';

const hooks = vi.hoisted(() => ({
  ledger: {} as Record<string, unknown>,
  taskListener: null as null | ((turn?: unknown) => void),
  clickListener: null as null | ((click: { conversation_id?: string }) => void),
  themeListener: null as null | ((theme: unknown) => void),
  config: {} as Record<string, unknown>,
  showNotification: vi.fn(async () => {}),
  deskOpen: false,
  deskSender: { id: 'desk' },
  sendToDeskWindow: vi.fn(),
  collapseDeskWindow: vi.fn(),
  expandDeskWindow: vi.fn(() => ({ horizontal: 'right', vertical: 'bottom' })),
  createDeskWindow: vi.fn(),
  destroyDeskWindow: vi.fn(),
  showDeskWindow: vi.fn(),
  startDeskDrag: vi.fn(),
  endDeskDrag: vi.fn(),
  refitDeskWindow: vi.fn(),
  menuTemplate: [] as Array<{ label?: string; click?: () => void }>,
  menuPopup: vi.fn(),
  /** The open panel, as the desk assistant's window reports it. */
  panel: null as null | { bounds: object; anchor: object },
  panelListener: null as null | ((panel: unknown) => void),
  /** The conversation window: which conversation it shows, and who is told when it is gone. */
  conversationSender: { id: 'conversation' },
  shown: null as null | string,
  shownWith: [] as Array<{ id: string; panel: unknown; entry?: string; project?: string }>,
  shownClosed: null as null | (() => void),
  /** How each conversation ended: closed by the user (the window may be kept ready), or destroyed. */
  ended: [] as string[],
  endConversation: (_how: string): void => {},
  conversationReady: vi.fn(),
  followDeskPanel: vi.fn(),
  prewarm: vi.fn(),
  /** `once` of the desk assistant's window: how the service hears that it was closed. */
  deskOnce: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string; click?: () => void }>) => {
      hooks.menuTemplate = template;
      return { popup: hooks.menuPopup };
    },
  },
}));
vi.mock('@process/bridge/notificationBridge', () => ({
  showNotification: hooks.showNotification,
  onNotificationClick: (listener: (click: { conversation_id?: string }) => void) => {
    hooks.clickListener = listener;
    return () => {};
  },
}));
vi.mock('@process/bridge/themeBridge', () => ({
  onThemeChanged: (listener: (theme: unknown) => void) => {
    hooks.themeListener = listener;
    return () => {};
  },
}));
vi.mock('@process/utils/initStorage', () => ({
  ProcessConfig: {
    get: async (key: string) => hooks.config[key],
    set: async (key: string, value: unknown) => {
      hooks.config[key] = value;
    },
  },
}));
vi.mock('@process/startup/taskLoop', async () => {
  const rules = await vi.importActual<typeof import('@process/startup/taskLoop/rules')>(
    '@process/startup/taskLoop/rules'
  );
  return {
    isFollowed: rules.isFollowed,
    readTurn: rules.readTurn,
    onTaskLoopChange: (listener: (turn?: unknown) => void) => {
      hooks.taskListener = listener;
      return () => {};
    },
    taskLoop: () => ({
      list: () => Object.values(hooks.ledger),
      status: (id: string) => hooks.ledger[id] ?? null,
    }),
  };
});
vi.mock('@process/deskAssistant/deskWindow', () => ({
  DESK_COLLAPSED_EVENT: 'desk-assistant:collapsed',
  deskWindow: () => (hooks.deskOpen ? { once: vi.fn() } : null),
  isDeskWindowSender: (sender: unknown) => sender === hooks.deskSender,
  sendToDeskWindow: hooks.sendToDeskWindow,
  collapseDeskWindow: hooks.collapseDeskWindow,
  expandDeskWindow: hooks.expandDeskWindow,
  createDeskWindow: (...args: unknown[]) => {
    hooks.createDeskWindow(...args);
    hooks.deskOpen = true;
    return { once: hooks.deskOnce };
  },
  destroyDeskWindow: () => {
    hooks.destroyDeskWindow();
    hooks.deskOpen = false;
  },
  showDeskWindow: hooks.showDeskWindow,
  startDeskDrag: hooks.startDeskDrag,
  endDeskDrag: hooks.endDeskDrag,
  refitDeskWindow: hooks.refitDeskWindow,
  deskPanel: () => hooks.panel,
  resizeDeskPanel: vi.fn(),
  setDeskCompanion: vi.fn(),
  deskFocusLeft: vi.fn(),
  onDeskPanelChange: (listener: (panel: unknown) => void) => {
    hooks.panelListener = listener;
    return () => {};
  },
}));
vi.mock('@process/deskAssistant/deskConversationWindow', () => ({
  openConversationId: () => hooks.shown,
  isConversationWindowSender: (sender: unknown) => hooks.shown !== null && sender === hooks.conversationSender,
  showConversation: (
    id: string,
    options: { panel: unknown; entry?: string; project?: string; onClosed: () => void }
  ) => {
    hooks.shownWith.push({ id, panel: options.panel, entry: options.entry, project: options.project });
    // A window that is open already keeps the listener it was opened with.
    if (hooks.shown === null) hooks.shownClosed = options.onClosed;
    hooks.shown = id;
  },
  conversationWindowReady: hooks.conversationReady,
  followDeskPanel: hooks.followDeskPanel,
  prewarmConversationWindow: hooks.prewarm,
  dismissConversation: () => hooks.endConversation('dismissed'),
  closeConversationWindow: () => hooks.endConversation('destroyed'),
  conversationWindow: () => null,
  onConversationBlur: vi.fn(),
}));

type Service = typeof import('@process/deskAssistant');

const NOW = Date.now();
const entry = (conversationId: string, patch: Partial<TaskEntry> = {}): TaskEntry => ({
  conversationId,
  state: 'waiting_user',
  startedAt: NOW - 600_000,
  updatedAt: NOW - 60_000,
  turnOpen: false,
  autoContinues: 0,
  progress: 0,
  ...patch,
});

const reminder = (patch: Partial<InboxReminder> = {}): InboxReminder => ({
  id: 'r1',
  key: 'gmail-me:1',
  provider: 'gmail',
  accountId: 'gmail-me',
  from: 'Bob <bob@x.com>',
  subject: 'Quote',
  reason: '',
  since: '2026-11-30T08:00:00Z',
  lastRemindedAt: null,
  nextRemindAt: '2026-11-30T12:00:00Z',
  ...patch,
});

/** A fake backend behind `fetch`: conversations by id (absent = 404) and their newest messages. */
let conversations: Record<string, object> = {};
let messages: Record<string, object[]> = {};
let backendUp = true;
const fetchMock = vi.fn(async (input: string) => {
  if (!backendUp) throw new Error('ECONNREFUSED');
  const url = new URL(input);
  const [, id, tail] = url.pathname.match(/^\/api\/conversations\/([^/]+)(\/messages)?$/) ?? [];
  const key = decodeURIComponent(id ?? '');
  if (tail) return { ok: true, status: 200, json: async () => ({ data: { items: messages[key] ?? [] } }) } as Response;
  if (!conversations[key]) return { ok: false, status: 404, json: async () => ({}) } as Response;
  return { ok: true, status: 200, json: async () => ({ data: conversations[key] }) } as Response;
});

const mainWindow = () => {
  const window = {
    minimized: true,
    maximized: false,
    isDestroyed: () => false,
    isMinimized: () => window.minimized,
    isMaximized: () => window.maximized,
    restore: vi.fn(),
    show: vi.fn(),
    maximize: vi.fn(),
    moveTop: vi.fn(),
    focus: vi.fn(),
    once: vi.fn(),
    on: vi.fn(),
    /** Whether the user is in Workbarn (shown and in front). */
    focused: false,
    isVisible: () => true,
    isFocused: () => window.focused,
    webContents: { send: vi.fn(), isDestroyed: () => false, getURL: () => 'file:///app/out/renderer/index.html#/guid' },
  };
  return window;
};

const idleBackfill: InboxBackfillState = { running: false, paused: false, from: null, total: 0, done: 0, error: null };
const mail = (patch: Partial<InboxMessage> = {}): InboxMessage => ({
  key: 'gmail-me:1',
  accountId: 'gmail-me',
  provider: 'gmail',
  from: 'Bob <bob@x.com>',
  subject: 'Quote',
  preview: '',
  receivedAt: '2026-11-30T08:00:00Z',
  unread: true,
  isAd: false,
  link: null,
  ...patch,
});

let directory = '';
let reminders: InboxReminder[] = [];
let inboxMessages: InboxMessage[] = [];
let backfill: InboxBackfillState = idleBackfill;
let service: Service;

async function load(): Promise<Service> {
  vi.resetModules();
  const loaded = await import('@process/deskAssistant');
  loaded.initDeskAssistant({
    stateFile: path.join(directory, 'desk-assistant.json'),
    backendPort: () => 4321,
    inbox: () => ({ messages: inboxMessages, unreadCount: 7 }),
    insights: async () => ({ reminders, backfill }),
    projectName: (workspace) => (workspace === 'D:/shop' ? 'Shop' : ''),
    t: (key, options) => (options ? `${key}:${JSON.stringify(options)}` : key),
  });
  return loaded;
}

const stateOf = async (): Promise<DeskAssistantState> =>
  (await service.handleDeskRequest('deskAssistantState', {}, hooks.deskSender as never)) as DeskAssistantState;
const ids = (state: DeskAssistantState): string[] => state.tasks.map((task) => task.conversationId);

beforeEach(async () => {
  const base = path.join(process.cwd(), 'node_modules', '.cache');
  fs.mkdirSync(base, { recursive: true });
  directory = fs.mkdtempSync(path.join(base, 'desk-service-'));
  hooks.ledger = {};
  hooks.config = {};
  hooks.deskOpen = false;
  hooks.taskListener = null;
  hooks.clickListener = null;
  hooks.panel = null;
  hooks.panelListener = null;
  hooks.shown = null;
  hooks.shownWith = [];
  hooks.shownClosed = null;
  hooks.ended = [];
  hooks.endConversation = (how) => {
    if (hooks.shown === null) return;
    hooks.ended.push(how);
    hooks.shown = null;
    const notify = hooks.shownClosed;
    hooks.shownClosed = null;
    notify?.();
  };
  delete process.env.WORKBARN_E2E_TEST;
  for (const mock of [
    hooks.conversationReady,
    hooks.followDeskPanel,
    hooks.prewarm,
    hooks.deskOnce,
    hooks.showNotification,
    hooks.sendToDeskWindow,
    hooks.collapseDeskWindow,
    hooks.expandDeskWindow,
    hooks.createDeskWindow,
    hooks.destroyDeskWindow,
    hooks.showDeskWindow,
    hooks.startDeskDrag,
    hooks.endDeskDrag,
    hooks.menuPopup,
  ])
    mock.mockClear();
  conversations = {};
  messages = {};
  backendUp = true;
  reminders = [];
  inboxMessages = [];
  backfill = idleBackfill;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  service = await load();
});

afterEach(() => {
  delete process.env.WORKBARN_E2E_TEST;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('what the desk assistant lists', () => {
  it('shows each listed conversation with its title, project and the end of its last answer', async () => {
    hooks.ledger = { ask: entry('ask'), run: entry('run', { state: 'running' }) };
    conversations = {
      ask: { name: 'Shop redesign', source: 'workbarn', extra: { workspace: 'D:/shop' } },
      run: { name: 'Nightly import', source: 'workbarn', extra: {} },
    };
    messages = {
      ask: [
        { type: 'text', position: 'right', content: { content: 'redo the shop' } },
        { type: 'text', position: 'left', content: { content: 'Half done.\nWhich colour?\n<!--task:waiting_user-->' } },
      ],
    };
    const state = await stateOf();
    expect(state.tasks).toEqual([
      expect.objectContaining({
        conversationId: 'ask',
        title: 'Shop redesign',
        project: 'Shop',
        state: 'waiting_user',
        snippet: 'Which colour?',
      }),
      expect.objectContaining({ conversationId: 'run', title: 'Nightly import', state: 'running', snippet: '' }),
    ]);
  });

  it('adds the open reply reminders and the unread count of the Messages module', async () => {
    reminders = [reminder()];
    const state = await stateOf();
    expect([state.reminders, state.unreadCount]).toEqual([[reminder()], 7]);
  });

  it('leaves out deleted conversations, team members and the chat about one message', async () => {
    hooks.ledger = {
      gone: entry('gone'),
      member: entry('member'),
      mail: entry('mail'),
      assistant: entry('assistant'),
    };
    conversations = {
      member: { name: 'Member', source: 'workbarn', extra: { team_id: 't1' } },
      mail: { name: 'Mail: Quote', source: 'workbarn', extra: { workbarn_inbox: 'gmail-me:1' } },
      assistant: { name: 'All mail', source: 'workbarn', extra: { workbarn_inbox: 'all' } },
    };
    const state = await stateOf();
    expect(ids(state)).toEqual(['assistant']);
    expect(state.tasks[0].project).toBe('desk.source.inbox');
  });

  it('shows nothing half-known while the backend cannot be reached, and catches up afterwards', async () => {
    hooks.ledger = { ask: entry('ask') };
    conversations = { ask: { name: 'Shop redesign', source: 'workbarn', extra: {} } };
    backendUp = false;
    expect(ids(await stateOf())).toEqual([]);
    backendUp = true;
    expect(ids(await stateOf())).toEqual(['ask']);
  });

  it('keeps working when the reminders cannot be read', async () => {
    service.initDeskAssistant({
      stateFile: path.join(directory, 'desk-assistant.json'),
      backendPort: () => 4321,
      inbox: () => ({ messages: [], unreadCount: 3 }),
      insights: async () => {
        throw new Error('not ready');
      },
      projectName: () => '',
      t: (key) => key,
    });
    const state = await stateOf();
    expect([state.reminders, state.unreadCount]).toEqual([[], 3]);
  });

  it('keeps the reminders when the Messages list cannot be read', async () => {
    reminders = [reminder()];
    service.initDeskAssistant({
      stateFile: path.join(directory, 'desk-assistant.json'),
      backendPort: () => 4321,
      inbox: () => {
        throw new Error('inbox file locked');
      },
      insights: async () => ({ reminders, backfill: idleBackfill }),
      projectName: () => '',
      t: (key) => key,
    });
    const state = await stateOf();
    expect([state.reminders.length, state.unread]).toEqual([1, []]);
  });

  it('lists the newest unread messages that matter, without the ones that already have a reminder', async () => {
    reminders = [reminder({ key: 'gmail-me:1' })];
    inboxMessages = [
      mail({ key: 'gmail-me:1', subject: 'Quote' }),
      mail({ key: 'gmail-me:2', subject: 'Contract', receivedAt: '2026-11-30T09:00:00Z' }),
      mail({ key: 'gmail-me:3', subject: 'Sale!', isAd: true }),
      mail({ key: 'gmail-me:4', subject: 'Your invoice', category: 'routine' }),
      mail({ key: 'gmail-me:5', subject: 'Already read', unread: false }),
      mail({ key: 'gmail-me:6', subject: 'Meeting', receivedAt: '2026-11-30T10:00:00Z' }),
    ];
    const state = await stateOf();
    expect(state.unread?.map((message) => message.subject)).toEqual(['Meeting', 'Contract']);
  });

  it('passes on the progress of the first mailbox scan', async () => {
    backfill = { ...idleBackfill, running: true, total: 400, done: 120 };
    expect((await stateOf()).backfill).toEqual({ ...idleBackfill, running: true, total: 400, done: 120 });
  });
});

describe('opening an item in the main window', () => {
  it('restores, maximizes and focuses the main window and sends it to the conversation', async () => {
    const main = mainWindow();
    service.setDeskAssistantMainWindow(main as never);
    await service.handleDeskRequest(
      'deskAssistantOpen',
      { target: { kind: 'conversation', conversationId: 'c1' } },
      hooks.deskSender as never
    );
    expect([main.restore, main.show, main.maximize, main.focus].map((call) => call.mock.calls.length)).toEqual([
      1, 1, 1, 1,
    ]);
    const [, sent] = main.webContents.send.mock.calls[0] as [string, string];
    expect(JSON.parse(sent)).toEqual({
      name: 'desk-assistant:navigate',
      data: { kind: 'conversation', conversationId: 'c1' },
    });
  });

  it('only brings the window up for "home", without sending it anywhere', async () => {
    const main = mainWindow();
    main.maximized = true;
    service.setDeskAssistantMainWindow(main as never);
    await service.handleDeskRequest('deskAssistantOpen', { target: { kind: 'home' } }, hooks.deskSender as never);
    expect([main.show.mock.calls.length, main.maximize.mock.calls.length, main.webContents.send.mock.calls.length])
      // Already maximized: not maximized again.
      .toEqual([1, 0, 0]);
  });

  it('takes a conversation off the list once it is opened, finished or waiting, until it asks again', async () => {
    hooks.ledger = { done: entry('done', { state: 'done' }), ask: entry('ask') };
    conversations = {
      done: { name: 'Done', source: 'workbarn', extra: {} },
      ask: { name: 'Ask', source: 'workbarn', extra: {} },
    };
    service.setDeskAssistantMainWindow(mainWindow() as never);
    for (const conversationId of ['done', 'ask'])
      await service.handleDeskRequest(
        'deskAssistantOpen',
        { target: { kind: 'conversation', conversationId } },
        hooks.deskSender as never
      );
    expect(ids(await stateOf())).toEqual([]);
    hooks.ledger = { ask: entry('ask', { updatedAt: Date.now() + 1000 }) };
    expect(ids(await stateOf())).toEqual(['ask']);
  });

  it.each([
    [{ kind: 'cron', jobId: 'cron_1' }],
    [{ kind: 'app', appId: 'app-shop' }],
    [{ kind: 'message', key: 'gmail-me:42' }],
    [{ kind: 'newConversation' }],
  ])('sends the main window to %o', async (target) => {
    const main = mainWindow();
    service.setDeskAssistantMainWindow(main as never);
    await service.handleDeskRequest('deskAssistantOpen', { target }, hooks.deskSender as never);
    const [, sent] = main.webContents.send.mock.calls[0] as [string, string];
    expect(JSON.parse(sent)).toEqual({ name: 'desk-assistant:navigate', data: target });
  });

  it.each([[{ kind: 'cron' }], [{ kind: 'app', appId: '' }], [{ kind: 'cron', jobId: 7 }]])(
    'refuses the incomplete target %o',
    async (target) => {
      service.setDeskAssistantMainWindow(mainWindow() as never);
      await expect(
        service.handleDeskRequest('deskAssistantOpen', { target }, hooks.deskSender as never)
      ).rejects.toThrow('Invalid desk assistant target.');
    }
  );

  it('refuses a target it does not know', async () => {
    service.setDeskAssistantMainWindow(mainWindow() as never);
    await expect(
      service.handleDeskRequest(
        'deskAssistantOpen',
        { target: { kind: 'file', path: 'C:/x' } },
        hooks.deskSender as never
      )
    ).rejects.toThrow('Invalid desk assistant target.');
  });

  it('fails clearly when there is no main window to open', async () => {
    await expect(
      service.handleDeskRequest('deskAssistantOpen', { target: { kind: 'home' } }, hooks.deskSender as never)
    ).rejects.toThrow('The main window is not available.');
  });
});

describe('requests about the desk assistant window', () => {
  it('are refused from any other window', async () => {
    await expect(
      service.handleDeskRequest('deskAssistantWindow', { op: 'hide' }, { id: 'main' } as never)
    ).rejects.toThrow('Not the desk assistant window.');
    expect(hooks.destroyDeskWindow).not.toHaveBeenCalled();
  });

  it('open the panel and tell the page which corner the ball keeps', async () => {
    const result = await service.handleDeskRequest('deskAssistantWindow', { op: 'expand' }, hooks.deskSender as never);
    expect(result).toEqual({ anchor: { horizontal: 'right', vertical: 'bottom' } });
  });

  it('refuse an operation that does not exist', async () => {
    await expect(
      service.handleDeskRequest('deskAssistantWindow', { op: 'format-disk' }, hooks.deskSender as never)
    ).rejects.toThrow('Unknown desk assistant window request.');
  });

  it('take a dismissed conversation off the list and remember that across a restart', async () => {
    hooks.ledger = { ask: entry('ask'), other: entry('other') };
    conversations = {
      ask: { name: 'Ask', source: 'workbarn', extra: {} },
      other: { name: 'Other', source: 'workbarn', extra: {} },
    };
    await service.handleDeskRequest(
      'deskAssistantWindow',
      { op: 'dismiss', conversationId: 'ask' },
      hooks.deskSender as never
    );
    expect(ids(await stateOf())).toEqual(['other']);
    service = await load();
    expect(ids(await stateOf())).toEqual(['other']);
  });

  it('show a dismissed conversation again once its task changes', async () => {
    hooks.ledger = { ask: entry('ask') };
    conversations = { ask: { name: 'Ask', source: 'workbarn', extra: {} } };
    await service.handleDeskRequest(
      'deskAssistantWindow',
      { op: 'dismiss', conversationId: 'ask' },
      hooks.deskSender as never
    );
    hooks.ledger = { ask: entry('ask', { updatedAt: Date.now() + 5000 }) };
    expect(ids(await stateOf())).toEqual(['ask']);
  });

  it('hide the desk assistant from its menu: the window is closed and the setting is off', async () => {
    hooks.deskOpen = true;
    await service.handleDeskRequest('deskAssistantWindow', { op: 'menu' }, hooks.deskSender as never);
    hooks.menuTemplate.find((item) => item.label === 'desk.menu.hide')?.click?.();
    await vi.waitFor(() => expect(hooks.destroyDeskWindow).toHaveBeenCalledTimes(1));
    expect(hooks.config['deskAssistant.enabled']).toBe(false);
  });

  it('do not send messages: that is done by the page through the chat’s own path', async () => {
    await expect(
      service.handleDeskRequest('deskAssistantSend', { conversationId: 'c1', text: 'hi' }, hooks.deskSender as never)
    ).rejects.toThrow('sends messages from its own window');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the conversation window beside the panel', () => {
  const PANEL = {
    bounds: { x: 1484, y: 444, width: 432, height: 576 },
    anchor: { horizontal: 'right', vertical: 'bottom' },
  };
  const windowRequest = (payload: Record<string, unknown>, sender: object = hooks.deskSender): Promise<unknown> =>
    service.handleDeskRequest('deskAssistantWindow', payload, sender as never);
  const openIn = (conversationId: string, sender?: object): Promise<unknown> =>
    windowRequest({ op: 'openConversation', conversationId }, sender);
  /** The state the panel was told last. */
  const pushed = (): DeskAssistantState | undefined =>
    hooks.sendToDeskWindow.mock.calls.filter(([name]) => name === 'desk-assistant:state').at(-1)?.[1] as
      | DeskAssistantState
      | undefined;

  beforeEach(() => {
    hooks.ledger = { ask: entry('ask'), other: entry('other'), done: entry('done', { state: 'done' }) };
    conversations = {
      ask: { name: 'Shop redesign', source: 'workbarn', extra: { workspace: 'D:/shop' } },
      other: { name: 'Other', source: 'workbarn', extra: {} },
      done: { name: 'Done', source: 'workbarn', extra: {} },
    };
  });

  it('opens for a click on a row: beside the open panel, on the main window’s interface, with the project', async () => {
    service.setDeskAssistantMainWindow(mainWindow() as never);
    hooks.panel = PANEL;
    await stateOf();
    await openIn('ask');
    expect(hooks.shownWith).toEqual([
      { id: 'ask', panel: PANEL, entry: 'file:///app/out/renderer/index.html', project: 'Shop' },
    ]);
  });

  it('tells the panel at once which conversation is open, so its row is marked and the panel stays open', async () => {
    hooks.deskOpen = true;
    await openIn('ask');
    await vi.waitFor(() => expect(pushed()?.openConversationId).toBe('ask'));
    expect((await stateOf()).openConversationId).toBe('ask');
  });

  it('switches the same window when another row is clicked', async () => {
    hooks.deskOpen = true;
    await openIn('ask');
    await openIn('other');
    expect(hooks.shownWith.map((shown) => shown.id)).toEqual(['ask', 'other']);
    await vi.waitFor(() => expect(pushed()?.openConversationId).toBe('other'));
  });

  it('is not opened or closed by any other window', async () => {
    await expect(openIn('ask', { id: 'main' })).rejects.toThrow('Not a desk assistant window.');
    expect(hooks.shownWith).toEqual([]);
    await openIn('ask');
    await expect(windowRequest({ op: 'closeConversation' }, { id: 'main' })).rejects.toThrow(
      'Not a desk assistant window.'
    );
    expect(hooks.shown).toBe('ask');
  });

  it('may switch itself to another conversation (a re-run continues in a new one)', async () => {
    await openIn('ask');
    await openIn('other', hooks.conversationSender);
    expect(hooks.shown).toBe('other');
  });

  it('can be opened from the main window in a validation run, where the ball is not shown', async () => {
    process.env.WORKBARN_E2E_TEST = '1';
    await openIn('ask', { id: 'main' });
    expect(hooks.shownWith).toEqual([expect.objectContaining({ id: 'ask', panel: null })]);
    await windowRequest({ op: 'closeConversation' }, { id: 'main' });
    expect(hooks.shown).toBeNull();
  });

  it('refuses to open without a conversation', async () => {
    await expect(windowRequest({ op: 'openConversation' })).rejects.toThrow('No conversation to open.');
    expect(hooks.shownWith).toEqual([]);
  });

  it('is shown only when its own page says which conversation it has drawn', async () => {
    await openIn('ask');
    await windowRequest({ op: 'conversationReady', conversationId: 'ask' });
    expect(hooks.conversationReady).not.toHaveBeenCalled();
    await windowRequest({ op: 'conversationReady', conversationId: 'ask' }, hooks.conversationSender);
    expect(hooks.conversationReady.mock.calls).toEqual([['ask']]);
    // A page that shows no conversation says so with an empty id.
    await windowRequest({ op: 'conversationReady' }, hooks.conversationSender);
    expect(hooks.conversationReady.mock.calls.at(-1)).toEqual(['']);
  });

  it('is only emptied, not destroyed, by its close button and by the main window taking the conversation', async () => {
    service.setDeskAssistantMainWindow(mainWindow() as never);
    await openIn('ask');
    await windowRequest({ op: 'closeConversation' }, hooks.conversationSender);
    await openIn('ask');
    await service.handleDeskRequest(
      'deskAssistantOpen',
      { target: { kind: 'conversation', conversationId: 'ask' } },
      hooks.deskSender as never
    );
    expect(hooks.ended).toEqual(['dismissed', 'dismissed']);
  });

  it('closes for its own close button, and the panel is told at once that nothing is open any more', async () => {
    hooks.deskOpen = true;
    await openIn('ask');
    await vi.waitFor(() => expect(pushed()?.openConversationId).toBe('ask'));
    await windowRequest({ op: 'closeConversation' }, hooks.conversationSender);
    expect(hooks.shown).toBeNull();
    await vi.waitFor(() => expect(pushed()?.openConversationId).toBeUndefined());
    expect(ids(pushed()!)).not.toContain('ask');
  });

  it('tells the panel too when the window went away by itself', async () => {
    hooks.deskOpen = true;
    await openIn('ask');
    await vi.waitFor(() => expect(pushed()?.openConversationId).toBe('ask'));
    // The window was closed from outside (Alt+F4): it reports that it is gone.
    hooks.shown = null;
    hooks.shownClosed?.();
    await vi.waitFor(() => expect(pushed()?.openConversationId).toBeUndefined());
  });

  it('counts a just finished conversation as seen, but keeps it listed while it is open there', async () => {
    await openIn('done');
    expect(ids(await stateOf())).toEqual(['ask', 'other', 'done']);
    await windowRequest({ op: 'closeConversation' });
    expect(ids(await stateOf())).toEqual(['ask', 'other']);
  });

  it('takes a waiting conversation off the list once its window is closed, also when it asked again meanwhile', async () => {
    await openIn('ask');
    hooks.ledger = { ...hooks.ledger, ask: entry('ask', { updatedAt: Date.now() }) };
    expect(ids(await stateOf())).toContain('ask');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5);
    await windowRequest({ op: 'closeConversation' });
    vi.mocked(Date.now).mockRestore();
    expect(ids(await stateOf())).not.toContain('ask');
  });

  it('closes when its conversation is opened in the main window, and stays for another conversation', async () => {
    service.setDeskAssistantMainWindow(mainWindow() as never);
    await openIn('ask');
    await service.handleDeskRequest(
      'deskAssistantOpen',
      { target: { kind: 'conversation', conversationId: 'other' } },
      hooks.conversationSender as never
    );
    expect(hooks.shown).toBe('ask');
    await service.handleDeskRequest(
      'deskAssistantOpen',
      { target: { kind: 'conversation', conversationId: 'ask' } },
      hooks.conversationSender as never
    );
    expect(hooks.shown).toBeNull();
  });

  it('moves, hides and comes back with the panel', () => {
    hooks.panelListener?.(PANEL);
    hooks.panelListener?.(null);
    expect(hooks.followDeskPanel.mock.calls).toEqual([[PANEL], [null]]);
  });

  it('is made ready when the panel opens, on the main window’s interface, so a click shows it at once', () => {
    service.setDeskAssistantMainWindow(mainWindow() as never);
    hooks.panelListener?.(null);
    expect(hooks.prewarm).not.toHaveBeenCalled();
    hooks.panelListener?.(PANEL);
    expect(hooks.prewarm.mock.calls).toEqual([[PANEL, 'file:///app/out/renderer/index.html']]);
  });

  it('goes away when the desk assistant is switched off', async () => {
    await openIn('ask');
    await service.setDeskAssistantEnabled(false);
    expect(hooks.shown).toBeNull();
  });

  it('goes away when Workbarn quits', async () => {
    await openIn('ask');
    service.destroyDeskAssistant();
    expect(hooks.shown).toBeNull();
  });

  it('goes away with the main window', async () => {
    const main = mainWindow();
    service.setDeskAssistantMainWindow(main as never);
    await openIn('ask');
    const closed = main.once.mock.calls.find(([name]) => name === 'closed')?.[1] as () => void;
    closed();
    expect(hooks.shown).toBeNull();
  });

  it('goes away with the desk assistant’s own window', async () => {
    service.setDeskAssistantMainWindow(mainWindow() as never);
    await service.startDeskAssistant();
    await openIn('ask');
    const closed = hooks.deskOnce.mock.calls.find(([name]) => name === 'closed')?.[1] as () => void;
    closed();
    expect(hooks.shown).toBeNull();
  });
});

describe('the setting that shows the desk assistant', () => {
  it('is on until the user switches it off', async () => {
    expect(await service.getDeskAssistantEnabled()).toBe(true);
    hooks.config['deskAssistant.enabled'] = false;
    expect(await service.getDeskAssistantEnabled()).toBe(false);
  });

  it('shows the window at startup at the remembered place', async () => {
    hooks.config['deskAssistant.position'] = { x: 40, y: 50 };
    service.setDeskAssistantMainWindow(mainWindow() as never);
    await service.startDeskAssistant();
    expect(hooks.createDeskWindow).toHaveBeenCalledWith(
      expect.objectContaining({ position: { x: 40, y: 50 }, entry: 'file:///app/out/renderer/index.html' })
    );
  });

  it('creates no window at startup when it is switched off', async () => {
    hooks.config['deskAssistant.enabled'] = false;
    service.setDeskAssistantMainWindow(mainWindow() as never);
    await service.startDeskAssistant();
    expect(hooks.createDeskWindow).not.toHaveBeenCalled();
  });

  it('closes the window when switched off and opens it when switched on again', async () => {
    service.setDeskAssistantMainWindow(mainWindow() as never);
    await service.startDeskAssistant();
    await service.setDeskAssistantEnabled(false);
    expect([hooks.destroyDeskWindow.mock.calls.length, hooks.deskOpen]).toEqual([1, false]);
    await service.setDeskAssistantEnabled(true);
    expect([hooks.createDeskWindow.mock.calls.length, hooks.deskOpen]).toEqual([2, true]);
  });

  it('goes away with the main window, so it never keeps Workbarn running on its own', async () => {
    const main = mainWindow();
    service.setDeskAssistantMainWindow(main as never);
    await service.startDeskAssistant();
    const closed = main.once.mock.calls.find(([name]) => name === 'closed')?.[1] as () => void;
    closed();
    expect(hooks.deskOpen).toBe(false);
  });
});

describe('telling the user', () => {
  it('shows one notification for all due reminders, opening the Messages page, and makes the ball ask for attention', () => {
    service.notifyRemindersDue([reminder(), reminder({ id: 'r2', from: 'Carol', subject: 'Invoice' })]);
    expect(hooks.showNotification).toHaveBeenCalledTimes(1);
    expect(hooks.showNotification).toHaveBeenCalledWith({
      title: 'desk.notify.remindersTitle:{"count":2}',
      body: 'Bob · Quote\nCarol · Invoice',
      route: '/inbox',
    });
    expect(hooks.sendToDeskWindow).toHaveBeenCalledWith('desk-assistant:attention', { reason: 'reminder', count: 2 });
  });

  it('does nothing when no reminder is due', () => {
    service.notifyRemindersDue([]);
    expect(hooks.showNotification).not.toHaveBeenCalled();
    expect(hooks.sendToDeskWindow).not.toHaveBeenCalled();
  });

  it('pushes the new state to the window when a task changes, using the reply that just ended', async () => {
    vi.useFakeTimers();
    hooks.deskOpen = true;
    hooks.ledger = { ask: entry('ask', { updatedAt: NOW }) };
    conversations = { ask: { name: 'Shop redesign', source: 'workbarn', extra: {} } };
    hooks.taskListener?.({ conversationId: 'ask', name: 'Shop redesign', reply: 'Done so far.\nWhich colour?' });
    await vi.advanceTimersByTimeAsync(500);
    const [name, state] = hooks.sendToDeskWindow.mock.calls.at(-1) as [string, DeskAssistantState];
    expect([name, state.tasks[0].snippet]).toEqual(['desk-assistant:state', 'Which colour?']);
    // The reply came with the change: the conversation's messages are not read again.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/messages'))).toBe(false);
  });

  it('does not push again when nothing changed', async () => {
    vi.useFakeTimers();
    hooks.deskOpen = true;
    hooks.taskListener?.();
    await vi.advanceTimersByTimeAsync(500);
    hooks.taskListener?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(hooks.sendToDeskWindow.mock.calls.filter(([name]) => name === 'desk-assistant:state')).toHaveLength(1);
  });

  it('gathers nothing while the desk assistant is switched off', async () => {
    vi.useFakeTimers();
    hooks.ledger = { ask: entry('ask') };
    hooks.taskListener?.();
    await vi.advanceTimersByTimeAsync(500);
    expect([fetchMock.mock.calls.length, hooks.sendToDeskWindow.mock.calls.length]).toEqual([0, 0]);
  });

  it('counts a finished conversation opened from its Windows notification as seen', async () => {
    hooks.ledger = { done: entry('done', { state: 'done' }) };
    conversations = { done: { name: 'Done', source: 'workbarn', extra: {} } };
    hooks.clickListener?.({ conversation_id: 'done' });
    expect(ids(await stateOf())).toEqual([]);
  });

  it('counts a conversation on screen in Workbarn as handled, finished or waiting for an answer', async () => {
    hooks.ledger = {
      done: entry('done', { state: 'done' }),
      ask: entry('ask'),
      other: entry('other', { state: 'done' }),
    };
    conversations = {
      done: { name: 'Done', source: 'workbarn', extra: {} },
      ask: { name: 'Ask', source: 'workbarn', extra: {} },
      other: { name: 'Other', source: 'workbarn', extra: {} },
    };
    const main = mainWindow();
    main.minimized = false;
    main.focused = true;
    service.setDeskAssistantMainWindow(main as never);
    await service.handleDeskRequest(
      'deskAssistantWindow',
      { op: 'onScreen', conversationIds: ['done', 'ask'] },
      main.webContents as never
    );
    expect(ids(await stateOf())).toEqual(['other']);
  });

  it('does not count what is on screen while Workbarn is in the background, until the user comes back', async () => {
    hooks.ledger = { done: entry('done', { state: 'done' }) };
    conversations = { done: { name: 'Done', source: 'workbarn', extra: {} } };
    const main = mainWindow();
    main.minimized = false;
    service.setDeskAssistantMainWindow(main as never);
    await service.handleDeskRequest(
      'deskAssistantWindow',
      { op: 'onScreen', conversationIds: ['done'] },
      main.webContents as never
    );
    expect(ids(await stateOf())).toEqual(['done']);
    main.minimized = true;
    main.focused = true;
    const focus = main.on.mock.calls.find(([name]) => name === 'focus')?.[1] as () => void;
    focus();
    expect(ids(await stateOf())).toEqual(['done']);
    main.minimized = false;
    focus();
    expect(ids(await stateOf())).toEqual([]);
  });

  it('counts a conversation that finishes while the user watches it in Workbarn as seen', async () => {
    hooks.ledger = { run: entry('run', { state: 'running' }) };
    conversations = { run: { name: 'Run', source: 'workbarn', extra: {} } };
    const main = mainWindow();
    main.minimized = false;
    main.focused = true;
    service.setDeskAssistantMainWindow(main as never);
    await service.handleDeskRequest(
      'deskAssistantWindow',
      { op: 'onScreen', conversationIds: ['run'] },
      main.webContents as never
    );
    expect(ids(await stateOf())).toEqual(['run']);
    hooks.ledger = { run: entry('run', { state: 'done', updatedAt: Date.now() }) };
    hooks.taskListener?.();
    expect(ids(await stateOf())).toEqual([]);
    // Once it is not on screen any more, its next answer is listed again.
    await service.handleDeskRequest(
      'deskAssistantWindow',
      { op: 'onScreen', conversationIds: [] },
      main.webContents as never
    );
    hooks.ledger = { run: entry('run', { state: 'done', updatedAt: Date.now() + 1000 }) };
    hooks.taskListener?.();
    expect(ids(await stateOf())).toEqual(['run']);
  });

  it('takes the on-screen report only from the main window', async () => {
    const main = mainWindow();
    service.setDeskAssistantMainWindow(main as never);
    for (const sender of [hooks.deskSender, { id: 'other' }])
      await expect(
        service.handleDeskRequest('deskAssistantWindow', { op: 'onScreen', conversationIds: ['x'] }, sender as never)
      ).rejects.toThrow('Not the main window.');
  });

  it('passes a theme change on to the window, which is not one of the bridge’s windows', () => {
    hooks.themeListener?.({ id: 'dark' });
    expect(hooks.sendToDeskWindow).toHaveBeenCalledWith('theme:changed', { id: 'dark' });
  });
});
