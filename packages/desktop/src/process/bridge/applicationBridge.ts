/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BrowserWindow } from 'electron';
import { app, session, ipcMain, dialog, BrowserWindow as NativeWindow, shell } from 'electron';
import fs from 'node:fs';
import { AppViews } from '@process/services/workbarn/workspace/AppViews';
import { browserDiscoveryFile, browserEngineMode, browserService } from '@process/services/workbarn/workspace/browser';
import { browserSessionServer } from '@process/services/workbarn/workspace/browser/sessionServer';
import { setMemberBrowser, setMemberServer } from '@process/services/workbarn/workspace/mcpHub';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WorkbarnService } from '@process/services/workbarn';
import { closeMcpPool } from '@process/services/workbarn/updates/MailInboxService';
import type { PlatformAction } from '@/common/platformTypes';
import { ipcBridge } from '@/common';
import { BROWSER_SESSION_PARTITION } from '@/common/config/constants';
import { getBuiltinMcpScriptPath, ProcessConfig } from '@process/utils/initStorage';
import { getZoomFactor, setZoomFactor } from '@process/utils/zoom';
import { getCdpStatus, updateCdpConfig } from '@process/utils/configureChromium';
import { getCdpBridgeHandle } from '@process/utils/cdpBridgeRegistry';
import { getGpuStatus, setGpuUserOverride } from '@process/utils/gpu/gpuRecovery';
import { initApplicationBridgeCore } from './applicationBridgeCore';
import type { IStartOnBootStatus } from '@/common/adapter/ipcBridge';
import { restartApplication } from './restartApplication';
import { showNotification } from './notificationBridge';
import { MAX_AUTO_CONTINUES, taskLoop } from '@process/startup/taskLoop';
import {
  autoTasksView,
  busySend,
  decideAutoTask,
  startAutoWorkers,
  countLiveTasks,
  stopConversationAgents,
} from '@process/services/workbarn/auto';
import { backgroundSurvivors, stopBackgroundSurvivors } from '@process/services/workbarn/processTools';
import i18n from '@process/services/i18n';
import {
  DESK_ACTIONS,
  handleDeskRequest,
  initDeskAssistant,
  notifyDeskInboxChanged,
  notifyRemindersDue,
} from '@process/deskAssistant';
import { PhoneRemoteService } from '@process/services/workbarn/phone';
import { handleScreenAskRequest, initScreenAsk, SCREEN_ASK_ACTIONS } from '@process/screenAsk';

let mainWindowRef: BrowserWindow | null = null;

const START_ON_BOOT_UNSUPPORTED_MESSAGE = 'Start on boot is only available in packaged macOS and Windows apps.';
export const START_ON_BOOT_WINDOWS_ARG = '--start-on-boot';

const isStartOnBootSupported = (): boolean => {
  return app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32');
};

const getStartOnBootWindowsArgs = (): string[] => [START_ON_BOOT_WINDOWS_ARG];

const getLoginItemSettings = () => {
  return process.platform === 'win32'
    ? app.getLoginItemSettings({ args: getStartOnBootWindowsArgs() })
    : app.getLoginItemSettings();
};

export function wasLaunchedAtLogin(): boolean {
  if (!app.isPackaged) {
    return false;
  }

  if (process.platform === 'darwin') {
    return Boolean(getLoginItemSettings().wasOpenedAtLogin);
  }

  if (process.platform === 'win32') {
    return process.argv.includes(START_ON_BOOT_WINDOWS_ARG);
  }

  return false;
}

export function getStartOnBootStatus(): IStartOnBootStatus {
  if (!isStartOnBootSupported()) {
    return {
      supported: false,
      enabled: false,
      isPackaged: app.isPackaged,
      platform: process.platform,
    };
  }

  const settings = getLoginItemSettings();
  const enabled =
    process.platform === 'win32'
      ? Boolean(settings.openAtLogin || settings.executableWillLaunchAtLogin)
      : Boolean(settings.openAtLogin);

  return {
    supported: true,
    enabled,
    isPackaged: app.isPackaged,
    platform: process.platform,
  };
}

export function setStartOnBootEnabled(enabled: boolean): IStartOnBootStatus {
  const currentStatus = getStartOnBootStatus();
  if (!currentStatus.supported) {
    return currentStatus;
  }

  app.setLoginItemSettings({
    openAtLogin: enabled,
    ...(process.platform === 'win32'
      ? {
          args: getStartOnBootWindowsArgs(),
          enabled: true,
        }
      : {}),
  });

  return getStartOnBootStatus();
}

export function setApplicationMainWindow(win: BrowserWindow): void {
  mainWindowRef = win;
}

export function initApplicationBridge(): void {
  // Platform-agnostic handlers: systemInfo, updateSystemInfo, getPath
  initApplicationBridgeCore();
  const root =
    process.env.WORKBARN_PROJECT_ROOT ||
    (app.isPackaged ? path.resolve(process.resourcesPath, '../../..') : app.getAppPath());
  const service = new WorkbarnService(root);
  // The in-app browser's tools for conversations: this release's launcher, attached to every Claude Code / Codex
  // conversation while Workbarn's own browser is the engine and agents may control it. With the legacy engine
  // conversations that already have the tools only get the launcher's current path.
  service.knowledge.browserAttachment = () => {
    const native = browserEngineMode(root) === 'native';
    return {
      server: (caller) =>
        browserSessionServer({
          script: getBuiltinMcpScriptPath('builtin-mcp-browser'),
          platformRoot: root,
          discovery: native ? browserDiscoveryFile(root) : undefined,
          // The legacy launcher is one shared copy (the hub); entries that differ per conversation would split it.
          caller: native ? caller : undefined,
        }),
      attach: native && getCdpStatus().startupEnabled,
    };
  };
  setMemberServer((extra, engine) => service.knowledge.memberMemoryServer(extra, engine));
  // Team members (and Leaders) get the browser when their session starts: their stored connections are rebuilt
  // from their assistant on every start, so the two places above do not reach them.
  setMemberBrowser((conversation) => {
    const attachment = service.knowledge.browserAttachment?.();
    if (!attachment?.attach) return undefined;
    const { name, transport } = attachment.server({ group: conversation });
    return {
      name,
      command: String(transport.command),
      args: (transport.args as unknown[]).map(String),
      env: (transport.env ?? {}) as Record<string, string>,
    };
  });
  service.knowledge.browserCallerLinked = (key, conversationId) => browserService()?.linkCaller(key, conversationId);
  const appViews = new AppViews(service.apps, {
    transcribe: (payload) => service.speech.transcribe(payload),
    hold: () => service.speech.mic.hold(),
    keep: (lease) => service.speech.mic.keep(lease),
    release: (lease) => service.speech.mic.release(lease),
  });
  // 桌面小助手 (desk assistant): what it lists comes from the task follow-up and the Messages module.
  const projectNames = new Map<string, string>();
  initDeskAssistant({
    stateFile: path.join(root, 'data', 'platform', 'desk-assistant.json'),
    backendPort: () => (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort ?? 0,
    inbox: () => service.inbox.read(),
    insights: () => service.inboxInsights(),
    projectName: (workspace) => {
      if (!projectNames.has(workspace))
        projectNames.set(workspace, service.knowledge.store.find(workspace)?.name ?? '');
      return projectNames.get(workspace) ?? '';
    },
    t: (key, options) => String(i18n.t(key, options)),
  });
  // 手机遥控 (phone remote): a page for paired phones; off until the user switches it on in Settings.
  const phoneRemote = new PhoneRemoteService({
    devicesFile: path.join(
      process.env.WORKBARN_TEST_STATE_ROOT || path.join(root, 'data', 'platform'),
      'phone-devices.json'
    ),
    staticDir: path.join(app.getAppPath(), 'out', 'renderer'),
    ...(process.env.WORKBARN_TEST_STATE_ROOT
      ? {}
      : {
          bridge: {
            switchFile: path.join(root, 'data', 'platform', 'paseo-bridge.json'),
            sessionFile: path.join(root, 'data', 'platform', 'paseo-bridge-session.json'),
          },
        }),
    inbox: service.inbox,
    apps: service.apps,
    onCreated: (body, response) => service.knowledge.linkBrowserCaller(body, response),
    backendPort: () => (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort ?? 0,
    database: service.knowledge.database,
    projectName: (workspace) => service.knowledge.store.find(workspace)?.name ?? '',
    prepare: (endpoint, body) => service.knowledge.prepare('POST', endpoint, body),
    auto: {
      route: (request) => service.autoRoute(request),
      adopt: (from, to) => void service.router.autoAdopt(from, to),
    },
    task: (conversationId) => taskLoop()?.status(conversationId) ?? null,
    stopFollowing: (conversationId) => void taskLoop()?.stopFollowing(conversationId),
    stopOthers: (rootId, currentId) => stopConversationAgents(rootId, true, currentId),
    parallel: countLiveTasks,
    t: (key, options) => String(i18n.t(key, options)),
    transcribe: async (audio, mimeType) =>
      (await service.speech.transcribe({ audio: audio.toString('base64'), mimeType })).text,
    language: () => i18n.language || 'zh-CN',
    enabled: {
      get: async () => (await ProcessConfig.get('phoneRemote.enabled')) === true,
      set: async (value) => void (await ProcessConfig.set('phoneRemote.enabled', value)),
    },
    // Whoever holds a paired phone can direct the agents, so a new one is always announced on the computer.
    onPaired: (device) =>
      void showNotification({
        title: i18n.t('phone.settings.pairedTitle'),
        body: i18n.t('phone.settings.pairedBody', { name: device.name }),
        route: '/settings/webui',
        whileFocused: true,
      }),
  });
  app.once('will-quit', () => void phoneRemote.shutdown());
  // 截图问 AI (screen ask): the marked images are kept beside the desk assistant's state.
  initScreenAsk({
    imageFolder: path.join(process.env.WORKBARN_TEST_STATE_ROOT || path.join(root, 'data', 'platform'), 'screen-ask'),
  });
  service.onInboxInsights(() => notifyDeskInboxChanged());
  // A message read, moved or answered in Workbarn leaves the desk assistant's lists at once.
  service.inbox.onSaved = () => notifyDeskInboxChanged();
  // A reminder reached its next reminder time (every 4 hours): one system notification, and the ball asks for
  // attention.
  service.onInboxReminderDue((due) => notifyRemindersDue(due));
  service.startCatchUp();
  // Memory lookup is on every send: get its model and caches ready in the background.
  service.knowledge.warmSendPath();
  if (process.env.WORKBARN_E2E_TEST !== '1') {
    // Before WorkbarnCore starts (bridges load with the main process): old conversations get today's setup.
    try {
      const report = service.upgradeConversations();
      if (report.upgraded) console.log('[Workbarn] Upgraded old conversations:', JSON.stringify(report));
    } catch (error) {
      console.warn('[Workbarn] Conversation upgrade skipped:', error);
    }
    service.knowledge.startArchiveWorker();
    void phoneRemote.start().catch((error: unknown) => console.warn('[PhoneRemote] Failed to start:', error));
    // Microphone: a mute an earlier run lifted for a recording and could not put back is restored now, and nothing
    // stays unmuted after Workbarn quits.
    void service.speech.mic.restoreLeftover();
    app.once('will-quit', () => service.speech.mic.restoreNow());
    // Voice input: load the speech model in the background, so the first recording after a restart is fast.
    service.speech.preloadSoon();
    // A one-time move of Codex projects, when a migration plan is waiting.
    service.knowledge.startPendingImports();
    // Claude Code / Codex offer new models (after an update, or an alias such as `opus` moving on): tell the user.
    service.cli.onNewModels = (engine, models) => {
      void showNotification({
        title: i18n.t('update.workbarn.cli.newModelsNotify', {
          cli: engine === 'claude' ? 'Claude Code' : 'Codex',
        }),
        body: models.map((model) => model.label).join(', '),
        route: '/updates',
      });
    };
    service.cli.start();
    // Reading usage takes seconds (no tokens): done in the background every few minutes.
    service.startUsage();
    // New mail in Workbarn's Gmail / Outlook connections: notify, and open the Messages page on click.
    service.onNewMail = (count, first) => {
      void showNotification({
        title: i18n.t('update.inbox.notifyTitle', { count }),
        body: [first.from, first.subject].filter(Boolean).join(' · '),
        route: '/inbox',
      });
      // The desk assistant's unread count follows.
      notifyDeskInboxChanged();
    };
    service.inbox.start();
    // The Messages page keeps its mail connectors running between reads; they end with Workbarn.
    app.once('will-quit', () => void closeMcpPool());
    service.startMailMemory();
    // The Intelligence collector is a program of its own; this only makes sure Windows keeps it running.
    void service.intelligence
      .start()
      .catch((error: unknown) => console.error('[Intelligence] the collector task could not be set up:', error));
    // Apps marked 「随 Workbarn 启动」: their services start in the background, so opening them connects at once.
    service.apps.startMarked();
    // Changes to Workbarn asked for in other modules start as conversations in 「改进 Workbarn」.
    service.startImprovementHandoffs(
      i18n.language || 'zh-CN',
      (conversationId, title) =>
        void showNotification({
          title: i18n.t('update.workbench.handoffNotify', { title }),
          body: title,
          conversation_id: conversationId,
        })
    );
    // Auto agent phase 2: the dispatcher tools' worker queue; the progress card follows its changes.
    startAutoWorkers({
      stateDir: process.env.WORKBARN_TEST_STATE_ROOT || path.join(root, 'data', 'platform'),
      knowledge: service.knowledge,
      logins: service.logins,
      cursorLauncher: () => service.usage.cursorLauncher(),
      locale: () => i18n.language || 'zh-CN',
      emit: (view) => ipcBridge.autoTasks.changed.emit(view),
    });
  }
  ipcMain.handle('workbarn:request', async (event, action: PlatformAction, payload: Record<string, unknown>) => {
    const expected = pathToFileURL(path.join(app.getAppPath(), 'out/renderer/index.html')).href;
    const actual = event.senderFrame?.url ?? '';
    if (event.senderFrame !== event.sender.mainFrame || (app.isPackaged && !actual.startsWith(expected)))
      throw new Error('Untrusted module request.');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid module request.');
    // 桌面小助手: its state, its window, and opening the main window on one of its items.
    if (DESK_ACTIONS.has(action)) return handleDeskRequest(action, payload, event.sender);
    // 手机遥控: its switch, the pairing code and the list of paired phones.
    if (action === 'phoneRemote') {
      switch (payload.op) {
        case 'status':
          return phoneRemote.status();
        case 'enable':
          return phoneRemote.setEnabled(payload.enabled === true);
        case 'pair':
          return phoneRemote.pairing();
        case 'revoke':
          return phoneRemote.revoke(String(payload.id ?? ''));
        default:
          throw new Error('Unknown phone remote request.');
      }
    }
    // 截图问 AI: the selection overlays, the answer bubbles and the settings.
    if (SCREEN_ASK_ACTIONS.has(action)) return handleScreenAskRequest(action, payload, event.sender);
    // 任务管家: the task state beside a send box, and "the user pressed stop" (no automatic follow-up then).
    // Auto agent phase 2: the worker tasks of one conversation (progress card).
    if (action === 'autoTasks') return autoTasksView(String(payload.rootId ?? ''));
    if (action === 'autoStopAll')
      return stopConversationAgents(
        String(payload.rootId ?? ''),
        payload.parts === true,
        typeof payload.currentId === 'string' ? payload.currentId : undefined
      );
    // A message sent while the agent is busy: run it in parallel now, or tell the renderer to queue it / hand it over.
    if (action === 'busySend') {
      const text = (key: string): string => (typeof payload[key] === 'string' ? (payload[key] as string) : '');
      const conversationId = text('conversationId');
      if (!conversationId || !text('text').trim()) throw new Error('Invalid busy send.');
      return busySend(
        {
          conversationId,
          rootId: text('rootId') || conversationId,
          text: text('text'),
          running: text('running'),
          backend: text('backend') || 'claude',
          model: text('model') || undefined,
          effort: text('effort') || undefined,
          midTurn: payload.midTurn === true,
          workspace: text('workspace') || undefined,
        },
        {
          judge: (input) => service.router.judgeParallel(input, () => service.usage.read()),
          scopeOf: (extra) => service.knowledge.conversationScope(extra),
        }
      );
    }
    // Background commands that outlived their agent (e.g. across an app restart): which still run, and stopping them.
    if (action === 'backgroundSurvivors' || action === 'backgroundStopSurvivors') {
      const paths = Array.isArray(payload.paths) ? payload.paths.slice(0, 200) : [];
      if (action === 'backgroundStopSurvivors') return stopBackgroundSurvivors(paths);
      return Object.fromEntries(await backgroundSurvivors(paths));
    }
    // The user's "Allow merge" / "Don't merge" on the progress card (never the dispatcher's word).
    if (action === 'autoTaskDecision') {
      const decision = payload.decision;
      if (decision !== 'allow' && decision !== 'decline') throw new Error('Invalid decision.');
      return decideAutoTask(String(payload.id ?? ''), decision);
    }
    if (action === 'taskStatus' || action === 'taskStop') {
      const loop = taskLoop();
      const id = String(payload.conversationId ?? '');
      const entry = loop ? (action === 'taskStop' ? loop.stopFollowing(id) : loop.status(id)) : null;
      return entry
        ? {
            state: entry.state,
            autoContinues: entry.autoContinues,
            maxAutoContinues: MAX_AUTO_CONTINUES,
            resumeAt: entry.resumeAt,
            closing: entry.closing,
          }
        : null;
    }
    if (action === 'browser') {
      // The in-app browser's chrome (panel and standalone windows). No service ⇒ the legacy webview path is in use.
      const browser = browserService();
      const op = String(payload.op ?? '');
      if (!browser) {
        if (op === 'config') return { engine: 'legacy' };
        throw new Error('The in-app browser is not running.');
      }
      return browser.ipc(op, payload, event.sender);
    }
    if (action === 'appShow') {
      const win = NativeWindow.fromWebContents(event.sender);
      if (!win) throw new Error('Desktop window unavailable.');
      await appViews.show(win, String(payload.id), payload);
      return null;
    }
    if (action === 'appBounds') {
      appViews.bounds(String(payload.id), payload);
      return null;
    }
    if (action === 'appHide') {
      // keepAlive: the app's tab went to the background; without it the app is closed.
      appViews.hide(typeof payload.id === 'string' ? payload.id : undefined, payload.keepAlive === true);
      return null;
    }
    if (action === 'appReload') {
      appViews.reload(String(payload.id));
      return null;
    }
    if (action === 'appRemove' || action === 'appInstall')
      appViews.hide(action === 'appRemove' && typeof payload.id === 'string' ? payload.id : undefined);
    if (action === 'appExternal') {
      await shell.openExternal(service.apps.get(String(payload.id)).url);
      return null;
    }
    if (action === 'chooseWorkspace') {
      const chosen = await dialog.showOpenDialog({
        defaultPath: path.dirname(root),
        properties: ['openDirectory', 'createDirectory'],
      });
      return chosen.canceled || !chosen.filePaths[0] ? null : service.allowWorkspace(chosen.filePaths[0]);
    }
    if (action === 'saveFileAs') {
      // Saves a local file the agent produced (e.g. under data/artifacts) to a place the user picks.
      // Runs here because the backend's file API only serves paths inside the conversation sandbox.
      const source = typeof payload.path === 'string' ? path.resolve(payload.path) : '';
      if (
        !source ||
        !path.isAbsolute(String(payload.path)) ||
        !fs.statSync(source, { throwIfNoEntry: false })?.isFile()
      )
        throw new Error('File not found.');
      const win = NativeWindow.fromWebContents(event.sender);
      const options = { defaultPath: path.join(app.getPath('downloads'), path.basename(source)) };
      const chosen = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (chosen.canceled || !chosen.filePath) return null;
      await fs.promises.copyFile(source, chosen.filePath);
      return chosen.filePath;
    }
    if (action === 'restart') {
      if (process.env.WORKBARN_E2E_TEST === '1') throw new Error('Restart is disabled in validation mode.');
      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-WindowStyle',
          'Hidden',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          path.join(root, 'scripts/workbarn/Start-Platform.ps1'),
          '-WaitForProcess',
          String(process.pid),
        ],
        { cwd: root, windowsHide: true, detached: true, stdio: 'ignore' }
      );
      child.on('error', (error) => console.error('Platform restart failed:', error.message));
      child.unref();
      setTimeout(() => app.quit(), 300);
      return service.store.read();
    }
    const result = await service.request(action, payload);
    if (
      ![
        'appsList',
        'appHealth',
        'knowledgePrepare',
        'knowledgeObserve',
        'routePrepare',
        'routeTeamEvent',
        'routingStatus',
        'autoRoute',
        'autoSignal',
        'autoAdopt',
        'turnSettings',
        'turnSettingsNote',
        'knowledgeStatus',
        'status',
        'pendingUpdate',
        'memoryView',
        'memoryRecords',
        'memoryRecord',
        'improvementList',
        'improvementInfo',
        'improvementCategories',
        'improvementRevertPreview',
        'maintenanceStatus',
        'libraryScan',
        'libraryRead',
        'libraryReveal',
        'workspace',
        'nativeSetup',
      ].includes(action)
    )
      service.knowledge.store.audit({ action, payload });
    return result;
  });
  if (
    process.env.WORKBARN_SKIP_SCHEDULE !== '1' &&
    fs.existsSync(path.join(root, 'runtime/update-worker.cjs')) &&
    !service.store.read().scheduler.installed
  ) {
    const settings = service.store.read().settings;
    void service.request('settings', settings).catch((error: Error) =>
      service.store.mutate((state) => {
        state.scheduler.error = error.message;
      })
    );
  }

  ipcBridge.application.restart.provider(async () => {
    // Backend subprocess shutdown is handled by backendManager.stop() in the
    // main window's before-quit hook; agent children are killed transitively
    // when backend exits.
    return restartApplication(app);
  });

  ipcBridge.application.isDevToolsOpened.provider(() => {
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
      return Promise.resolve(mainWindowRef.webContents.isDevToolsOpened());
    }
    return Promise.resolve(false);
  });

  ipcBridge.application.openDevTools.provider(() => {
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
      const win = mainWindowRef;
      const wasOpen = win.webContents.isDevToolsOpened();

      if (wasOpen) {
        win.webContents.closeDevTools();
        return Promise.resolve(false);
      } else {
        return new Promise((resolve) => {
          const onOpened = () => {
            win.webContents.off('devtools-opened', onOpened);
            resolve(true);
          };

          win.webContents.once('devtools-opened', onOpened);
          win.webContents.openDevTools();

          setTimeout(() => {
            win.webContents.off('devtools-opened', onOpened);
            if (win.isDestroyed()) {
              resolve(false);
              return;
            }
            resolve(win.webContents.isDevToolsOpened());
          }, 500);
        });
      }
    }
    return Promise.resolve(false);
  });

  ipcBridge.application.getZoomFactor.provider(() => Promise.resolve(getZoomFactor()));

  ipcBridge.application.setZoomFactor.provider(async ({ factor }) => {
    const updatedFactor = setZoomFactor(factor);
    try {
      await ProcessConfig.set('ui.zoomFactor', updatedFactor);
    } catch (error) {
      console.error('[ApplicationBridge] Failed to persist zoom factor:', error);
    }
    return updatedFactor;
  });

  ipcBridge.application.writeRendererLog.provider(async ({ level, tag, message, data }) => {
    const prefix = `[Renderer:${tag}] ${message}`;
    const args = data === undefined ? [prefix] : [prefix, data];
    if (level === 'error') {
      console.error(...args);
    } else if (level === 'warn') {
      console.warn(...args);
    } else if (level === 'debug') {
      console.debug(...args);
    } else {
      console.info(...args);
    }
  });

  // CDP status and configuration
  ipcBridge.application.getCdpStatus.provider(async () => {
    try {
      const status = getCdpStatus();
      // If port is set, CDP is considered enabled (verification is optional)
      return { success: true, data: status };
    } catch (e) {
      return { success: false, msg: e.message || e.toString() };
    }
  });

  ipcBridge.application.updateCdpConfig.provider(async (config) => {
    try {
      const updatedConfig = updateCdpConfig(config);
      return { success: true, data: updatedConfig };
    } catch (e) {
      return { success: false, msg: e.message || e.toString() };
    }
  });

  /**
   * 清空应用内浏览器的登录态与缓存。
   *
   * 登录态是全局共享的（所有 tab、所有项目共用一个 partition），所以这里是唯一
   * 的"退出全部网站"入口。已打开的浏览器 tab 需要刷新后才会体现，这在设置项的
   * 说明文案里告诉用户。
   *
   * Clear the in-app browser's sign-in state and cache. Sign-in state is globally
   * shared (one partition across all tabs and projects), so this is the only way
   * to sign out everywhere. Already-open browser tabs reflect it after a reload,
   * which the settings copy tells the user.
   */
  ipcBridge.application.clearBrowserData.provider(async () => {
    try {
      const browserSession = session.fromPartition(BROWSER_SESSION_PARTITION);
      // clearStorageData 只清 cookie 和各类 storage，不含 HTTP 缓存和认证缓存 ——
      // 而设置里的文案承诺了「清理缓存」，所以三个都要清。
      //
      // clearStorageData covers cookies and storages but neither the HTTP cache nor
      // the HTTP auth cache, and the settings copy promises the cache is cleared.
      await browserSession.clearStorageData();
      await browserSession.clearCache();
      await browserSession.clearAuthCache();
      return { success: true };
    } catch (e) {
      return { success: false, msg: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcBridge.application.reportBrowserWebContentsId.provider(async ({ webContentsId }) => {
    /**
     * 把单目标 CDP 通道附加到侧边浏览器。
     *
     * 每次浏览器 tab 切换都会重报一次：通道同时只服务一个目标，切换即改附加对象，
     * 这样 Agent 操作的始终是用户当前看到的那个页面。多 tab 情况下这是刻意的取舍 ——
     * 与其同时暴露 10 个 webContents，不如只暴露活跃的那一个。
     *
     * Attaches the single-target CDP bridge to the in-app browser. Re-reported on every
     * browser tab switch: the bridge serves one target at a time, so switching re-points
     * it and the agent always drives the page the user is actually looking at. With
     * multiple tabs this is a deliberate trade-off — exposing only the active webContents
     * rather than all ten at once.
     */
    try {
      const handle = getCdpBridgeHandle();
      if (!handle) return { success: false, msg: 'Agent browser control is not enabled.' };
      const result = handle.attach(webContentsId);
      if (result.ok === false) return { success: false, msg: result.reason };
      return { success: true };
    } catch (e) {
      return { success: false, msg: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcBridge.application.getStartOnBootStatus.provider(async () => {
    try {
      return { success: true, data: getStartOnBootStatus() };
    } catch (e) {
      return { success: false, msg: e.message || e.toString() };
    }
  });

  ipcBridge.application.setStartOnBoot.provider(async ({ enabled }) => {
    try {
      const status = setStartOnBootEnabled(enabled);
      if (!status.supported) {
        return { success: false, msg: START_ON_BOOT_UNSUPPORTED_MESSAGE, data: status };
      }
      return { success: true, data: status };
    } catch (e) {
      return { success: false, msg: e.message || e.toString() };
    }
  });

  ipcBridge.application.getGpuStatus.provider(async () => {
    try {
      return { success: true, data: getGpuStatus() };
    } catch (e) {
      return { success: false, msg: e.message || e.toString() };
    }
  });

  ipcBridge.application.setGpuOverride.provider(async ({ override }) => {
    try {
      return { success: true, data: setGpuUserOverride(override) };
    } catch (e) {
      return { success: false, msg: e.message || e.toString() };
    }
  });
}
