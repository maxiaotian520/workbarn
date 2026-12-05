import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Windows mutes a microphone for every program at once (one switch per device). Workbarn's dictation must work even
 * when the user keeps the microphone muted for everything else, so while Workbarn records, the guard lifts the mute
 * of the default microphone and puts it back the moment recording ends. Outside a recording the user's setting stays.
 *
 * A recording holds the microphone with a lease the window renews every few seconds. A lease that stops being renewed
 * (window crashed or reloaded) expires and the mute comes back. If Workbarn itself dies while the mute is lifted, a
 * marker file records it and the next start restores it.
 */

/** A lease not renewed for this long is treated as a recording that ended without saying so. */
export const MIC_LEASE_MS = 60_000;
const SWEEP_MS = 10_000;
const HELPER_TIMEOUT_MS = 8_000;

/** Reads and sets the mute of a capture device through the Windows Core Audio API. */
export const MIC_HELPER_SOURCE = String.raw`using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr n); int UnregisterControlChangeNotify(IntPtr n); int GetChannelCount(out uint c);
  int SetMasterVolumeLevel(float l, ref Guid g); int SetMasterVolumeLevelScalar(float l, ref Guid g);
  int GetMasterVolumeLevel(out float l); int GetMasterVolumeLevelScalar(out float l);
  int SetChannelVolumeLevel(uint c, float l, ref Guid g); int SetChannelVolumeLevelScalar(uint c, float l, ref Guid g);
  int GetChannelVolumeLevel(uint c, out float l); int GetChannelVolumeLevelScalar(uint c, out float l);
  [PreserveSig] int SetMute(int mute, ref Guid g); [PreserveSig] int GetMute(out int mute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {
  [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  int OpenPropertyStore(int access, out IntPtr store); [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int flow, int mask, out IntPtr devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
  [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}

static class Program {
  static IAudioEndpointVolume Volume(IMMDevice device) {
    Guid iid = typeof(IAudioEndpointVolume).GUID; object o;
    Marshal.ThrowExceptionForHR(device.Activate(ref iid, 23, IntPtr.Zero, out o));
    return (IAudioEndpointVolume)o;
  }
  static int Main(string[] args) {
    try {
      var devices = (IMMDeviceEnumerator)new MMDeviceEnumerator();
      IMMDevice device;
      if (args.Length == 1 && args[0] == "get") {
        // eCapture, eConsole: the microphone Chromium records from by default.
        if (devices.GetDefaultAudioEndpoint(1, 0, out device) != 0 || device == null) { Console.Out.Write("none"); return 0; }
        string id; Marshal.ThrowExceptionForHR(device.GetId(out id)); int mute;
        Marshal.ThrowExceptionForHR(Volume(device).GetMute(out mute));
        Console.Out.Write(id + "\t" + (mute != 0 ? "1" : "0"));
        return 0;
      }
      if (args.Length == 3 && args[0] == "set") {
        Marshal.ThrowExceptionForHR(devices.GetDevice(args[1], out device));
        Guid context = Guid.Empty;
        Marshal.ThrowExceptionForHR(Volume(device).SetMute(args[2] == "1" ? 1 : 0, ref context));
        Console.Out.Write("ok");
        return 0;
      }
      Console.Error.Write("usage: get | set <device-id> <0|1>");
      return 2;
    } catch (Exception error) {
      Console.Error.Write(error.Message);
      return 1;
    }
  }
}
`;

export type MicMuteState = { id: string; muted: boolean } | null;

/** How the guard reaches the helper; replaced in tests. */
export type MicHelper = {
  get: () => Promise<MicMuteState>;
  set: (id: string, muted: boolean) => Promise<void>;
  /** For shutdown, when there is no time for anything asynchronous. */
  setNow: (id: string, muted: boolean) => void;
};

type Marker = { id: string; at: string; pid: number };

export type MicHoldResult = { lease: string; unmuted: boolean };

const parseState = (output: string): MicMuteState => {
  const [id, flag] = output.trim().split('\t');
  return id && id !== 'none' && (flag === '0' || flag === '1') ? { id, muted: flag === '1' } : null;
};

/** The helper program, compiled once with the C# compiler that ships with Windows (.NET Framework 4). */
export function windowsMicHelper(home: string): MicHelper {
  const digest = createHash('sha256').update(MIC_HELPER_SOURCE).digest('hex').slice(0, 12);
  const exe = path.join(home, `mic-mute-${digest}.exe`);
  let building: Promise<string> | null = null;
  const compiler = (): string =>
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const build = (): Promise<string> => {
    if (fs.existsSync(exe)) return Promise.resolve(exe);
    building ||= new Promise<string>((resolve, reject) => {
      fs.mkdirSync(home, { recursive: true });
      const source = path.join(home, `mic-mute-${digest}.cs`);
      fs.writeFileSync(source, MIC_HELPER_SOURCE);
      execFile(
        compiler(),
        ['/nologo', '/target:exe', '/optimize+', `/out:${exe}`, source],
        { windowsHide: true, timeout: 60_000 },
        (error, stdout) => {
          fs.rmSync(source, { force: true });
          if (error || !fs.existsSync(exe)) reject(new Error(`mic helper build failed: ${String(stdout || error)}`));
          else resolve(exe);
        }
      );
    }).finally(() => {
      building = null;
    });
    return building;
  };
  const run = async (args: string[]): Promise<string> => {
    const program = await build();
    return new Promise((resolve, reject) => {
      execFile(program, args, { windowsHide: true, timeout: HELPER_TIMEOUT_MS }, (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || error.message).slice(0, 300)));
        else resolve(String(stdout));
      });
    });
  };
  return {
    get: async () => parseState(await run(['get'])),
    set: async (id, muted) => {
      await run(['set', id, muted ? '1' : '0']);
    },
    setNow: (id, muted) => {
      if (!fs.existsSync(exe)) return;
      execFileSync(exe, ['set', id, muted ? '1' : '0'], { windowsHide: true, timeout: HELPER_TIMEOUT_MS });
    },
  };
}

export class MicMuteGuard {
  private readonly leases = new Map<string, number>();
  /** The device whose mute this guard lifted; null when the guard changed nothing. */
  private lifted: string | null = null;
  private sweeper: NodeJS.Timeout | null = null;
  /** Holds and releases run one after another, so a quick stop-start cannot interleave helper calls. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly markerFile: string,
    private readonly helper: MicHelper | null,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = (message) => console.warn(message)
  ) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch((): undefined => undefined);
    return next;
  }

  private writeMarker(id: string): void {
    fs.mkdirSync(path.dirname(this.markerFile), { recursive: true });
    const marker: Marker = { id, at: new Date(this.now()).toISOString(), pid: process.pid };
    fs.writeFileSync(this.markerFile, JSON.stringify(marker));
  }

  private readMarker(): Marker | null {
    try {
      const value = JSON.parse(fs.readFileSync(this.markerFile, 'utf8')) as Partial<Marker>;
      return typeof value.id === 'string' && value.id ? (value as Marker) : null;
    } catch {
      return null;
    }
  }

  /**
   * A recording starts: lift the microphone's mute if it is on. Never throws: a failure only means the microphone
   * stays as the user set it, and the recording goes ahead.
   */
  hold(): Promise<MicHoldResult> {
    const lease = randomUUID();
    return this.serial(async () => {
      this.leases.set(lease, this.now());
      this.startSweeper();
      if (this.lifted || !this.helper) return { lease, unmuted: Boolean(this.lifted) };
      try {
        const state = await this.helper.get();
        if (state?.muted) {
          // The marker goes first: if Workbarn dies right after the mute is lifted, the next start still restores it.
          this.writeMarker(state.id);
          await this.helper.set(state.id, false);
          this.lifted = state.id;
        }
      } catch (error) {
        fs.rmSync(this.markerFile, { force: true });
        this.log(`[Speech] microphone mute left as it is: ${(error as Error).message}`);
      }
      return { lease, unmuted: Boolean(this.lifted) };
    });
  }

  /** The recording is still going. */
  keep(lease: string): { ok: boolean } {
    if (!this.leases.has(lease)) return { ok: false };
    this.leases.set(lease, this.now());
    return { ok: true };
  }

  /** The recording ended: once no recording is left, the mute goes back on. */
  release(lease: string): Promise<{ restored: boolean }> {
    return this.serial(async () => {
      this.leases.delete(lease);
      return { restored: this.leases.size === 0 ? await this.restore() : false };
    });
  }

  private async restore(): Promise<boolean> {
    this.stopSweeper();
    const id = this.lifted;
    if (!id || !this.helper) return false;
    this.lifted = null;
    try {
      await this.helper.set(id, true);
      fs.rmSync(this.markerFile, { force: true });
      return true;
    } catch (error) {
      // The marker stays, so the next start tries again.
      this.log(`[Speech] could not mute the microphone again: ${(error as Error).message}`);
      return false;
    }
  }

  /** Leases the window stopped renewing (crash, reload) count as ended recordings. */
  sweep(): Promise<void> {
    return this.serial(async () => {
      const limit = this.now() - MIC_LEASE_MS;
      for (const [lease, seen] of this.leases) if (seen < limit) this.leases.delete(lease);
      if (this.leases.size === 0) await this.restore();
    });
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep(), SWEEP_MS);
    this.sweeper.unref?.();
  }

  private stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /** At start-up: a mute lifted by a run of Workbarn that did not end normally is put back. */
  async restoreLeftover(): Promise<boolean> {
    const marker = this.readMarker();
    if (!marker || !this.helper) return false;
    return this.serial(async () => {
      try {
        await this.helper!.set(marker.id, true);
        fs.rmSync(this.markerFile, { force: true });
        this.log('[Speech] put back the microphone mute left lifted by an earlier run');
        return true;
      } catch (error) {
        this.log(`[Speech] could not restore the earlier microphone mute: ${(error as Error).message}`);
        return false;
      }
    });
  }

  /** At shutdown, synchronously: nothing may stay unmuted after Workbarn quits. */
  restoreNow(): void {
    this.stopSweeper();
    this.leases.clear();
    const id = this.lifted;
    if (!id || !this.helper) return;
    this.lifted = null;
    try {
      this.helper.setNow(id, true);
      fs.rmSync(this.markerFile, { force: true });
    } catch {
      /* The marker stays; the next start restores the mute. */
    }
  }
}
