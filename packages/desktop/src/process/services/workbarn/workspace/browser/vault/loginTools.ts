/**
 * The vault's two agent tools. An agent learns which accounts are saved and can sign in with one; the password
 * goes from the vault to the site (see `signIn.ts`) and is never part of a tool result.
 */

import { say } from '../tools/phrases';
import type { BrowserCoreApi, CdpSend, TabId, TabInfo, ToolContext, ToolDef, ToolResult } from '../types';
import { httpOrigin } from './frames';
import { TWO_STEP_WAIT_MS, type SignInResult } from './signIn';
import type { VaultEntry, VaultEntryInfo, VaultStore } from './VaultStore';

const NO_PASSWORD_NOTE = 'Passwords are stored encrypted by Workbarn and are never returned to you.';
const ASK_USER_HINT =
  'Ask the user to sign in once with browser_ask_user; the sign-in is then saved automatically and browser_login works from then on.';
const UNAVAILABLE =
  'Saved logins are not available on this computer right now (they cannot be decrypted). Use browser_ask_user to let the user sign in.';
const CHECK = 'Look at the page to confirm that the sign-in worked.';

export type LoginToolsOptions = {
  core: BrowserCoreApi;
  store: VaultStore;
  /** Origins of the frames a tab shows right now; best effort, may be empty. */
  frameOrigins(tabId: TabId): Promise<string[]>;
  /** Applied to the activity line: an account name may itself be a secret typed into the wrong field. */
  scrub(text: string): string;
  /** Tells the browser chrome about a sign-in with a saved entry (`vault.signin`, `vault.filled`). */
  notice(tab: TabInfo, code: string, entry: VaultEntryInfo): void;
  signIn(tabId: TabId, send: CdpSend, entry: VaultEntry, submit: boolean): Promise<SignInResult>;
};

const fail = (text: string): ToolResult => ({ text, isError: true });
const label = (username: string): string => (username ? `"${username}"` : '(no username)');

/** One or two sentences on how the password reached the site and what the site said. */
function report(result: SignInResult): string {
  const way =
    result.way === 'stand-in'
      ? 'The page only got a stand-in; the real password was put into the request on its way to the site.'
      : 'This site transforms the password inside the page, so the real password was typed into the form while the tab was locked for you, and taken out again.';
  if (result.status === undefined) return way;
  return result.status < 400
    ? `${way} The site answered HTTP ${result.status}.`
    : `${way} The site answered HTTP ${result.status}: it probably did not accept the sign-in.`;
}

export function loginTools(options: LoginToolsOptions): ToolDef[] {
  const { core, store } = options;

  /** The tab an agent may work on: one of its own group, the group's current tab by default. */
  const resolveTab = (args: Record<string, unknown>, context: ToolContext): TabInfo | undefined => {
    const wanted = typeof args.tab === 'string' ? args.tab.trim() : '';
    const tab = wanted ? core.tab(wanted) : core.currentTab(context.groupId, context.worker);
    return tab && tab.groupId === context.groupId ? tab : undefined;
  };

  const originsOf = async (tab: TabInfo): Promise<string[]> => {
    const own = httpOrigin(tab.url);
    return [...new Set([...(own ? [own] : []), ...(await options.frameOrigins(tab.id))])];
  };

  const savedLogins: ToolDef = {
    name: 'browser_saved_logins',
    description:
      'Lists the sign-ins the user saved in Workbarn for the website of the current tab (or of `url`): id, ' +
      'site, username and when it was last used. ' +
      NO_PASSWORD_NOTE +
      ' When a page needs a sign-in, call this (or browser_login directly) first; only when nothing is saved, hand ' +
      'the page to the user with browser_ask_user.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'string', description: 'Tab id. Default: the current tab.' },
        url: { type: 'string', description: 'Look up this website instead of the tab’s.' },
      },
      additionalProperties: false,
    },
    handler: async (args, context) => {
      let origins: string[];
      const url = typeof args.url === 'string' ? args.url.trim() : '';
      if (url) {
        const origin = httpOrigin(url) ?? httpOrigin(`https://${url}`);
        if (!origin) return fail(`Not a web address: ${url}`);
        origins = [origin];
      } else {
        const tab = resolveTab(args, context);
        if (!tab) return fail('Tab not found. Omit `tab` to use the current tab.');
        origins = await originsOf(tab);
        if (!origins.length) return { text: 'This tab does not show a web page, so no saved login applies.' };
      }
      if (!store.status().available) return { text: UNAVAILABLE };
      const lines = origins.flatMap((origin) =>
        store
          .list(origin)
          .map(
            (entry) =>
              `- id ${entry.id} · site ${entry.origin} · username ${label(entry.username)} · last used ${new Date(entry.usedAt).toISOString()}`
          )
      );
      if (!lines.length) return { text: `No saved login for ${origins[0]}. ${ASK_USER_HINT}` };
      return {
        text: [
          `Saved logins for ${origins[0]}:`,
          ...lines,
          `Sign in with browser_login (account = an id or username above). ${NO_PASSWORD_NOTE}`,
        ].join('\n'),
      };
    },
  };

  const login: ToolDef = {
    name: 'browser_login',
    description:
      'Signs in on the current page with a sign-in the user saved in Workbarn: fills the account and the ' +
      'password into the page’s sign-in form and submits it (two-step forms too). ' +
      NO_PASSWORD_NOTE +
      ' The page itself normally only gets a stand-in for the password. Use this whenever a page asks for a ' +
      'sign-in; if nothing is saved for the site, use browser_ask_user so the user signs in once (that sign-in is ' +
      'saved automatically). Do not run browser_eval on the page before signing in (the page is reloaded if you ' +
      'did). Afterwards look at the page to confirm that the sign-in worked.',
    inputSchema: {
      type: 'object',
      properties: {
        account: {
          type: 'string',
          description:
            'Id or username from browser_saved_logins. Default: the only (or most recently used) account saved for this site.',
        },
        tab: { type: 'string', description: 'Tab id. Default: the current tab.' },
        submit: { type: 'boolean', description: 'Submit the form after filling. Default: true.' },
      },
      additionalProperties: false,
    },
    handler: async (args, context) => {
      const tab = resolveTab(args, context);
      if (!tab) return fail('Tab not found. Omit `tab` to use the current tab.');
      const submit = args.submit !== false;
      const wanted = typeof args.account === 'string' ? args.account.trim() : '';
      const origins = await originsOf(tab);
      if (!origins.length) return { text: 'No sign-in form: this tab does not show a web page.' };
      if (!store.status().available) return { text: UNAVAILABLE };

      let chosen: VaultEntryInfo | undefined;
      let others: VaultEntryInfo[] = [];
      const known: VaultEntryInfo[] = [];
      for (const origin of origins) {
        const saved = store.list(origin);
        known.push(...saved);
        if (!saved.length || chosen) continue;
        if (!wanted) {
          [chosen, ...others] = saved;
          continue;
        }
        chosen =
          saved.find((entry) => entry.id === wanted) ??
          saved.find((entry) => entry.username === wanted) ??
          saved.find((entry) => entry.username.toLowerCase() === wanted.toLowerCase());
      }
      if (!chosen) {
        if (!known.length) return { text: `No saved login for ${origins[0]}. ${ASK_USER_HINT}` };
        const names = known.map((entry) => label(entry.username)).join(', ');
        return { text: `No saved login ${label(wanted)} for ${origins[0]}. Saved accounts: ${names}.` };
      }
      const entry = store.get(chosen.id);
      if (!entry) return { text: `No saved login for ${origins[0]}. ${ASK_USER_HINT}` };
      if (!submit && entry.recipe?.mode === 'page') {
        return {
          text:
            `${entry.origin} transforms the password inside the page, so the real password has to be typed into its ` +
            'form — and browser_login only does that when it also submits the form, so that nothing else can run ' +
            'in the page meanwhile. Call browser_login without submit=false.',
        };
      }

      const who = label(entry.username);
      options.notice(tab, 'vault.signin', chosen);
      const result = await core.run(
        tab.id,
        {
          actor: 'agent',
          tool: 'browser_login',
          summary: options.scrub(say('signIn', { account: entry.username || '?' })),
        },
        (page) => options.signIn(tab.id, page.send, entry, submit)
      );
      if (result.outcome === 'filled' || result.outcome === 'two-step') {
        store.touch(entry.id);
        options.notice(tab, 'vault.filled', chosen);
      }
      const reloaded = result.reloaded
        ? 'The page was reloaded first, because a script had been run in it (browser_eval). '
        : '';
      const more = others.length
        ? ` Other saved accounts for this site: ${others.map((other) => label(other.username)).join(', ')}.`
        : '';
      switch (result.outcome) {
        case 'filled':
          return {
            text: submit
              ? `${reloaded}Filled the saved login of ${who} on ${entry.origin} and submitted the form. ${report(result)} ${CHECK}${more}`
              : `${reloaded}Filled the saved login of ${who} on ${entry.origin}; the form was not submitted (submit=false). The password field holds a stand-in, which is replaced with the real password when the form is sent to this site within 90 seconds — submit the form now.${more}`,
          };
        case 'two-step':
          return {
            text: `${reloaded}Signed in with the saved login of ${who} on ${entry.origin} in two steps (account, then password) and submitted. ${report(result)} ${CHECK}${more}`,
          };
        case 'username':
          return {
            text: `${reloaded}Filled the account name ${who}; this is a two-step sign-in and the password field is not shown yet. Submit this step, then call browser_login again to fill the password.`,
          };
        case 'username-timeout':
          return {
            text: `${reloaded}Filled and submitted the account name ${who}, but no password field appeared within ${TWO_STEP_WAIT_MS / 1000} s. Look at the page (it may ask for something else), then call browser_login again.`,
          };
        case 'unsafe':
          return {
            text: `${reloaded}Not filled: the sign-in form on this page would send the password to a different site.`,
          };
        default: {
          if (result.detour) {
            return {
              text: `${reloaded}${entry.origin} did not take the stand-in for the password (it transforms the password inside the page), and its sign-in form is not on the page any more. Open the sign-in page again and call browser_login again; the real password is then typed into the form while the tab is locked.`,
            };
          }
          const remembered = entry.recipe?.first?.page ?? entry.recipe?.page;
          const where =
            remembered && !tab.url.startsWith(remembered)
              ? `The saved sign-in was made at ${remembered}; open that page`
              : `Open the sign-in page of ${entry.origin}`;
          const hint = result.reloaded ? ' (without browser_eval)' : '';
          return {
            text: `${reloaded}No sign-in form found on this page. ${where}${hint}, then call browser_login again.`,
          };
        }
      }
    },
  };

  return [savedLogins, login];
}
