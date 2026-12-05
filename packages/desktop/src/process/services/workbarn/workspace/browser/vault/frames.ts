/** Protocol helpers of the vault: the frames of a page, its isolated world in each, and the calls into it. */

import type { CdpSend } from '../types';
import {
  VAULT_ADOPT_FUNCTION,
  VAULT_FILL_FUNCTION,
  VAULT_UNFILL_FUNCTION,
  VAULT_WIPE_FUNCTION,
  VAULT_WORLD,
  type FillStatus,
} from './pageScript';
import type { LoginRecipe } from './VaultStore';

type FrameNode = { frame: { id: string; url: string }; childFrames?: FrameNode[] };
export type PageFrame = { id: string; origin: string; main: boolean };
/** A node as `DOM.describeNode` returns it (the parts used here). */
type DomNode = {
  nodeName?: string;
  backendNodeId?: number;
  shadowRootType?: string;
  children?: DomNode[];
  shadowRoots?: DomNode[];
};

const OBJECT_GROUP = 'workbarn-vault';
/** No page needs more fields than this handed over; a bound keeps a hostile page from stalling the vault. */
const MAX_ADOPTED = 20;

/** The origin of an http(s) address; anything else (about:, file:, chrome:, …) has none for the vault. */
export function httpOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The registrable part of a host name, roughly (`login.example.com` → `example.com`, `a.example.co.uk` →
 * `example.co.uk`). A heuristic, not the public-suffix list; the page script uses the same rule.
 */
export function siteOf(host: string): string {
  if (/^[0-9.]+$/.test(host) || host.includes(':') || !host.includes('.')) return host;
  const parts = host.split('.');
  const twoLevel = parts.at(-1)!.length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(parts.at(-2)!);
  return parts.slice(twoLevel ? -3 : -2).join('.');
}

/** The web frames of the page this session reaches, main frame first. */
export async function pageFrames(send: CdpSend): Promise<PageFrame[]> {
  const { frameTree } = await send<{ frameTree: FrameNode }>('Page.getFrameTree');
  const frames: PageFrame[] = [];
  const walk = (node: FrameNode, main: boolean): void => {
    const origin = httpOrigin(node.frame.url);
    if (origin) frames.push({ id: node.frame.id, origin, main });
    for (const child of node.childFrames ?? []) walk(child, false);
  };
  walk(frameTree, true);
  return frames;
}

/** Makes sure the vault's script runs in the frame's isolated world; returns that world's context id. */
export async function installInFrame(send: CdpSend, frameId: string, script: string): Promise<number> {
  const { executionContextId } = await send<{ executionContextId: number }>('Page.createIsolatedWorld', {
    frameId,
    worldName: VAULT_WORLD,
  });
  await send('Runtime.evaluate', { contextId: executionContextId, expression: script, returnByValue: true });
  return executionContextId;
}

/** Installs the script in every frame that is loaded already (new documents get it from the engine). */
export async function installInFrames(send: CdpSend, script: string): Promise<void> {
  const { frameTree } = await send<{ frameTree: FrameNode }>('Page.getFrameTree');
  const ids: string[] = [];
  const walk = (node: FrameNode): void => {
    ids.push(node.frame.id);
    for (const child of node.childFrames ?? []) walk(child);
  };
  walk(frameTree);
  await Promise.all(ids.map((id) => installInFrame(send, id, script).catch((): undefined => undefined)));
}

/** Asks the page script to fill a sign-in. The password is a call argument: it is never part of any source text. */
export async function fillFrame(
  send: CdpSend,
  contextId: number,
  credentials: { username: string; password: string },
  options: { submit: boolean; stage: 1 | 2; recipe?: LoginRecipe }
): Promise<FillStatus> {
  const response = await send<{ result?: { value?: { status?: unknown } } }>('Runtime.callFunctionOn', {
    executionContextId: contextId,
    functionDeclaration: VAULT_FILL_FUNCTION,
    arguments: [
      { value: credentials.username },
      { value: credentials.password },
      { value: options.submit },
      { value: options.stage },
      { value: options.recipe ?? {} },
    ],
    returnByValue: true,
    awaitPromise: true,
  });
  const status = response.result?.value?.status;
  return status === 'filled' || status === 'username' || status === 'unsafe' ? status : 'none';
}

/** Calls a function of the page script in every web frame; returns the sum of what the frames answered. */
async function inEveryFrame(
  send: CdpSend,
  script: string,
  functionDeclaration: string,
  args: unknown[]
): Promise<number> {
  const frames = await pageFrames(send).catch((): PageFrame[] => []);
  const counts = await Promise.all(
    frames.map(async (frame) => {
      try {
        const contextId = await installInFrame(send, frame.id, script);
        const response = await send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', {
          executionContextId: contextId,
          functionDeclaration,
          arguments: args.map((value) => ({ value })),
          returnByValue: true,
        });
        return Number(response.result?.value) || 0;
      } catch {
        return 0;
      }
    })
  );
  return counts.reduce((sum, count) => sum + count, 0);
}

/** Takes `value` out of every field of the page (a password the site sent back); returns how many fields. */
export const wipeFrames = (send: CdpSend, script: string, value: string): Promise<number> =>
  inEveryFrame(send, script, VAULT_WIPE_FUNCTION, [value]);

/** Empties the password fields the vault filled, without sending their value again; returns how many fields. */
export const unfillFrames = (send: CdpSend, script: string): Promise<number> =>
  inEveryFrame(send, script, VAULT_UNFILL_FUNCTION, []);

/** The input fields that sit inside closed shadow roots below `node`. */
function closedInputs(node: DomNode, inside = false, found: number[] = []): number[] {
  if (inside && node.nodeName === 'INPUT' && node.backendNodeId !== undefined) found.push(node.backendNodeId);
  for (const root of node.shadowRoots ?? []) closedInputs(root, inside || root.shadowRootType === 'closed', found);
  for (const child of node.children ?? []) closedInputs(child, inside, found);
  return found;
}

/**
 * Hands the page script the input fields it cannot reach by itself: those inside closed shadow roots below the
 * element `expression` evaluates to (in the vault's world `contextId`). The protocol sees through closed roots;
 * `DOM.describeNode` reads the tree without switching the DOM domain on, so nothing of the engine is disturbed.
 * Returns how many fields were handed over.
 */
export async function adoptClosedFields(send: CdpSend, contextId: number, expression: string): Promise<number> {
  try {
    const { result } = await send<{ result?: { objectId?: string } }>('Runtime.evaluate', {
      contextId,
      expression,
      objectGroup: OBJECT_GROUP,
    });
    if (!result?.objectId) return 0;
    const { node } = await send<{ node: DomNode }>('DOM.describeNode', {
      objectId: result.objectId,
      depth: -1,
      pierce: true,
    });
    const ids = closedInputs(node).slice(0, MAX_ADOPTED);
    const adopted = await Promise.all(
      ids.map(async (backendNodeId) => {
        const { object } = await send<{ object?: { objectId?: string } }>('DOM.resolveNode', {
          backendNodeId,
          executionContextId: contextId,
          objectGroup: OBJECT_GROUP,
        });
        if (!object?.objectId) return false;
        const answer = await send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', {
          objectId: object.objectId,
          functionDeclaration: VAULT_ADOPT_FUNCTION,
          returnByValue: true,
        });
        return answer.result?.value === true;
      })
    );
    return adopted.filter(Boolean).length;
  } catch {
    return 0;
  } finally {
    await send('Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }).catch((): undefined => undefined);
  }
}
