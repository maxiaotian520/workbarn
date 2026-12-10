import fs from 'node:fs';
import type { BrowserWindow } from 'electron';
import { WebContentsView } from 'electron';
import type { AppsService } from './AppsService';
import { appBounds, appNavigation, localAppUrl } from './policy';
import { safePath } from '../memory/io';
import { APP_SPEECH_SCHEME, appSpeechHandler, type AppSpeechEngine } from '../../speech/appSpeech';

type MountedApp = { view: WebContentsView; id: string; window: BrowserWindow };

/**
 * Native child views respect each app's own CSP, with no Node access or Workbarn IPC/preload. The one exception is
 * voice input: an app allowed to use the microphone can have a recording transcribed (see `speech/appSpeech.ts`).
 */
export class AppViews {
  private active?: MountedApp;
  /** Apps whose tab is in the background: off the window but still running, so their state survives. */
  private readonly parked = new Map<string, MountedApp>();
  constructor(
    readonly apps: AppsService,
    private readonly speech?: AppSpeechEngine
  ) {}
  /**
   * Take the visible app off the window. `keepAlive` parks it for its background tab; otherwise it is
   * closed. With an `id`, only that app is affected (a late hide never removes a newer app).
   */
  hide(id?: string, keepAlive = false): void {
    if (id && !keepAlive) this.closeParked(id);
    const active = this.active;
    if (!active || (id && active.id !== id)) return;
    this.active = undefined;
    if (!active.window.isDestroyed()) active.window.contentView.removeChildView(active.view);
    if (keepAlive && !active.view.webContents.isDestroyed()) this.parked.set(active.id, active);
    else close(active);
  }
  private closeParked(id: string): void {
    const parked = this.parked.get(id);
    if (!parked) return;
    this.parked.delete(id);
    close(parked);
  }
  /** Drop a view wherever it is (on screen or parked), e.g. when the host window goes away. */
  private discard(view: WebContentsView): void {
    if (this.active?.view === view) {
      this.hide();
      return;
    }
    for (const [id, parked] of this.parked)
      if (parked.view === view) {
        this.parked.delete(id);
        close(parked);
      }
  }
  bounds(id: string, input: Record<string, unknown>): void {
    if (!this.active || this.active.id !== id) return;
    const zoom = this.active.window.webContents.getZoomFactor();
    const scaled = Object.fromEntries(
      Object.entries(input).map(([key, value]) =>
        ['x', 'y', 'width', 'height'].includes(key) ? [key, Number(value) * zoom] : [key, value]
      )
    );
    this.active.view.setBounds(appBounds(scaled, this.active.window.getContentSize()));
  }
  async show(window: BrowserWindow, id: string, input: Record<string, unknown>): Promise<void> {
    const entry = this.apps.get(id);
    if (this.active?.id === id) {
      this.bounds(id, input);
      return;
    }
    // Another app still on screen belongs to a tab going to the background; its own unmount closes it.
    if (this.active) this.hide(this.active.id, true);
    const parked = this.parked.get(id);
    if (parked && parked.window === window && !parked.view.webContents.isDestroyed()) {
      this.parked.delete(id);
      this.active = parked;
      window.contentView.addChildView(parked.view);
      this.bounds(id, input);
      return;
    }
    this.closeParked(id);
    const view = new WebContentsView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        partition: 'persist:workbarn-app-' + id,
      },
    });
    const host = window.webContents;
    this.active = { view, id, window };
    const onWindowClosed = (): void => this.discard(view);
    const onNavigation = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean): void => {
      if (mainFrame && !inPlace) onWindowClosed();
    };
    window.once('closed', onWindowClosed);
    host.on('did-start-navigation', onNavigation);
    host.on('render-process-gone', onWindowClosed);
    view.webContents.once('destroyed', () => {
      window.removeListener('closed', onWindowClosed);
      if (!host.isDestroyed()) {
        host.removeListener('did-start-navigation', onNavigation);
        host.removeListener('render-process-gone', onWindowClosed);
      }
    });
    view.webContents.on('will-navigate', (event, url) => {
      if (!appNavigation(entry.url, url)) event.preventDefault();
    });
    view.webContents.on('will-redirect', (event, url) => {
      if (!appNavigation(entry.url, url)) event.preventDefault();
    });
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (appNavigation(entry.url, url))
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: window,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              webSecurity: true,
              partition: 'persist:workbarn-app-' + id,
            },
          },
        };
      return { action: 'deny' };
    });
    const session = view.webContents.session;
    session.setPermissionRequestHandler((contents, permission, callback, details) =>
      callback(
        permission === 'media' &&
          entry.microphone &&
          appNavigation(entry.url, contents.getURL()) &&
          'mediaTypes' in details &&
          details.mediaTypes.every((type) => type === 'audio')
      )
    );
    // Voice input: only for an app the user allowed to use the microphone, checked again on every request.
    if (this.speech && !session.protocol.isProtocolHandled(APP_SPEECH_SCHEME))
      session.protocol.handle(
        APP_SPEECH_SCHEME,
        appSpeechHandler(this.speech, (origin) => {
          try {
            const current = this.apps.get(id);
            return current.microphone === true && appNavigation(current.url, origin);
          } catch {
            return false;
          }
        })
      );
    session.setPermissionCheckHandler(
      (contents, permission, origin, details) =>
        permission === 'media' &&
        entry.microphone &&
        details.mediaType === 'audio' &&
        appNavigation(entry.url, origin) &&
        contents !== null
    );
    const download = (_event: Electron.Event, item: Electron.DownloadItem): void => {
      const directory = safePath(this.apps.directory, 'downloads', id);
      fs.mkdirSync(directory, { recursive: true });
      item.setSavePath(
        safePath(
          directory,
          Date.now() +
            '-' +
            [...item.getFilename()]
              .map((char) => (char.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(char) ? '_' : char))
              .join('')
        )
      );
    };
    session.on('will-download', download);
    view.webContents.once('destroyed', () => session.removeListener('will-download', download));
    window.contentView.addChildView(view);
    this.bounds(id, input);
    try {
      await view.webContents.loadURL(localAppUrl(entry.url));
    } catch (error) {
      this.discard(view);
      throw error;
    }
  }
  reload(id: string): void {
    if (this.active?.id === id) this.active.view.webContents.reload();
  }
}

function close(app: MountedApp): void {
  if (!app.view.webContents.isDestroyed()) app.view.webContents.close();
}
