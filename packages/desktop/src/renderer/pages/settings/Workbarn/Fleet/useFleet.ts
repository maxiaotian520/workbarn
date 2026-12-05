import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentUpdateInfo,
  FleetSettings,
  FleetSettingsView,
  FleetSnapshot,
  GenerateInstallerArgs,
  RequestOpArgs,
  RequestOpResult,
} from '@/common/fleet/ipcTypes';
import type { PendingOp } from '@/common/fleet/types';

/** Channel names handled by the main-process fleet IPC (registered separately). */
const CH = {
  snapshot: 'fleetSnapshot',
  approve: 'fleetApprove',
  reject: 'fleetReject',
  requestOp: 'fleetRequestOp',
  disconnectAll: 'fleetDisconnectAll',
  generateInstaller: 'fleetGenerateInstaller',
  openInstaller: 'fleetOpenInstaller',
  renameDevice: 'fleetRenameDevice',
  setDeviceEmail: 'fleetSetDeviceEmail',
  removeDevice: 'fleetRemoveDevice',
  setPaused: 'fleetSetPaused',
  deviceOps: 'fleetDeviceOps',
  getSettings: 'fleetGetSettings',
  setSettings: 'fleetSetSettings',
  resetSettings: 'fleetResetSettings',
  agentUpdateInfo: 'fleetAgentUpdateInfo',
  updateAgent: 'fleetUpdateAgent',
  resumeAutoUpdate: 'fleetResumeAutoUpdate',
  endMaintWindow: 'fleetEndMaintWindow',
  opImage: 'fleetOpImage',
} as const;

const EMPTY: FleetSnapshot = { devices: [], pending: [], onlineCount: 0, totalCount: 0 };

type WorkbarnApi = { request: (channel: string, args?: unknown) => Promise<unknown> } | undefined;

function api(): WorkbarnApi {
  return (window as unknown as { workbarnAPI?: WorkbarnApi }).workbarnAPI;
}

/** One device's ops (newest first, with results), polled while `deviceId` is set. */
export function useDeviceOps(deviceId: string | null | undefined, pollMs = 3000) {
  const [ops, setOps] = useState<PendingOp[]>([]);
  const [loaded, setLoaded] = useState(false);
  const refresh = useCallback(async () => {
    if (!deviceId) return;
    try {
      const list = (await api()?.request(CH.deviceOps, { deviceId })) as PendingOp[] | undefined;
      setOps(Array.isArray(list) ? list : []);
    } catch {
      // keep the last list; the page shows the main error banner
    } finally {
      setLoaded(true);
    }
  }, [deviceId]);
  useEffect(() => {
    setOps([]);
    setLoaded(false);
    if (!deviceId) return;
    void refresh();
    const timer = setInterval(() => void refresh(), pollMs);
    return () => clearInterval(timer);
  }, [deviceId, pollMs, refresh]);
  return { ops, loaded, refresh };
}

/** The saved screenshot of one op as a data URL (null when none / swept). */
export async function fetchOpImage(opId: string): Promise<string | null> {
  try {
    const res = (await api()?.request(CH.opImage, { opId })) as { dataUrl?: string | null } | undefined;
    return typeof res?.dataUrl === 'string' ? res.dataUrl : null;
  } catch {
    return null;
  }
}

/** Version of the stock agent the host could push (null when unknown). */
export function useAgentUpdateInfo(enabled: boolean) {
  const [info, setInfo] = useState<AgentUpdateInfo | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void (async () => {
      try {
        const res = (await api()?.request(CH.agentUpdateInfo)) as AgentUpdateInfo | undefined;
        if (alive) setInfo(res ?? null);
      } catch {
        if (alive) setInfo(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [enabled]);
  return info;
}

/**
 * Fleet page state. Polls a snapshot on an interval (push events are wired
 * later); exposes the operator actions the UI needs. The hook never decides
 * anything security-relevant — the main process mints approvals only on an
 * explicit approve() call that corresponds to an operator click.
 */
export function useFleet(pollMs = 3000) {
  const [snapshot, setSnapshot] = useState<FleetSnapshot>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const snap = (await api()?.request(CH.snapshot)) as FleetSnapshot | undefined;
      setSnapshot(snap ?? EMPTY);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    timer.current = setInterval(() => void refresh(), pollMs);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [refresh, pollMs]);

  /** `confirmDeviceName` is the name typed in the tier-2 second step. */
  const approve = useCallback(
    async (opId: string, confirmDeviceName?: string) => {
      await api()?.request(CH.approve, { opId, ...(confirmDeviceName ? { confirmDeviceName } : {}) });
      await refresh();
    },
    [refresh]
  );

  const setPaused = useCallback(
    async (id: string, paused: boolean) => {
      await api()?.request(CH.setPaused, { id, paused });
      await refresh();
    },
    [refresh]
  );

  const reject = useCallback(
    async (opId: string) => {
      await api()?.request(CH.reject, { opId });
      await refresh();
    },
    [refresh]
  );

  const requestOp = useCallback(
    async (args: RequestOpArgs) => {
      const res = (await api()?.request(CH.requestOp, args)) as RequestOpResult | undefined;
      await refresh();
      return res;
    },
    [refresh]
  );

  const disconnectAll = useCallback(async () => {
    await api()?.request(CH.disconnectAll);
    await refresh();
  }, [refresh]);

  const generateInstaller = useCallback(
    async (args?: GenerateInstallerArgs) => {
      const res = await api()?.request(CH.generateInstaller, args);
      await refresh();
      return res;
    },
    [refresh]
  );

  const openInstaller = useCallback(async () => {
    await api()?.request(CH.openInstaller);
  }, []);

  const renameDevice = useCallback(
    async (id: string, name: string) => {
      await api()?.request(CH.renameDevice, { id, name });
      await refresh();
    },
    [refresh]
  );

  const setDeviceEmail = useCallback(
    async (id: string, email: string) => {
      await api()?.request(CH.setDeviceEmail, { id, email });
      await refresh();
    },
    [refresh]
  );

  const removeDevice = useCallback(
    async (id: string) => {
      await api()?.request(CH.removeDevice, { id });
      await refresh();
    },
    [refresh]
  );

  const getSettings = useCallback(
    async () => (await api()?.request(CH.getSettings)) as FleetSettingsView | undefined,
    []
  );

  const setSettings = useCallback(
    async (patch: Partial<FleetSettings>) => {
      const res = (await api()?.request(CH.setSettings, patch)) as FleetSettingsView | undefined;
      await refresh();
      return res;
    },
    [refresh]
  );

  const resetSettings = useCallback(async () => {
    const res = (await api()?.request(CH.resetSettings)) as FleetSettingsView | undefined;
    await refresh();
    return res;
  }, [refresh]);

  /** Operator-only agent self-update (tier-2 style two-step confirmed in the UI;
   *  the main process re-checks the typed device name). */
  const updateAgent = useCallback(
    async (deviceId: string, confirmDeviceName: string) => {
      const res = (await api()?.request(CH.updateAgent, { deviceId, confirmDeviceName })) as
        | { ok: boolean; version: string }
        | undefined;
      await refresh();
      return res;
    },
    [refresh]
  );

  /** Operator-only: clear a halted automatic agent rollout. */
  const resumeAutoUpdate = useCallback(async () => {
    await api()?.request(CH.resumeAutoUpdate);
    await refresh();
  }, [refresh]);

  /** Operator ends a device's maintenance window (messages.md §9.6). */
  const endMaintWindow = useCallback(
    async (deviceId: string) => {
      await api()?.request(CH.endMaintWindow, { deviceId });
      await refresh();
    },
    [refresh]
  );

  return {
    endMaintWindow,
    resumeAutoUpdate,
    getSettings,
    setSettings,
    resetSettings,
    updateAgent,
    snapshot,
    loading,
    error,
    refresh,
    approve,
    reject,
    requestOp,
    disconnectAll,
    generateInstaller,
    openInstaller,
    renameDevice,
    setDeviceEmail,
    removeDevice,
    setPaused,
  };
}
