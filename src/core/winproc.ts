/**
 * Windows process table read straight from the OS through a C-ABI foreign function interface (koffi), instead of
 * starting PowerShell and querying WMI.
 *
 * Measured on a 700-process machine: PowerShell + `Get-CimInstance Win32_Process` takes 2.2-2.4 s (0.9 s to start
 * PowerShell, 0.8 s of WMI, the rest JSON); this takes 30-60 ms and returns the same parents, names, start times and
 * command lines.
 *
 * Entry point: {@link listWindowsNative}. It returns null when the native path is unavailable (not Windows, 32-bit,
 * koffi not installed); callers then use the PowerShell scan.
 *
 * Calls: one `NtQuerySystemInformation(SystemProcessInformation)` for every process's pid, parent pid, image name
 * and creation time (no process handle needed, so protected processes are included), then for processes of interest
 * only `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)`, `QueryFullProcessImageNameW` and
 * `NtQueryInformationProcess(ProcessCommandLineInformation)` (Windows 8.1+). Struct offsets are those of 64-bit
 * Windows; every read goes through a bounds-checked Buffer, so a bad offset throws instead of reading stray memory.
 *
 * Privacy: as with the PowerShell scan, command lines are read only for the names the caller asks for.
 */
import type { Proc } from "./processes.js";

/** The parts of koffi used here (declared locally so the build does not need the optional package). */
interface Koffi {
  load(path: string): { func(convention: string, name: string, result: string, args: string[]): (...args: unknown[]) => unknown };
  address(value: unknown): bigint | number;
}

interface Api {
  koffi: Koffi;
  ntQuerySystemInformation: (cls: number, buf: Buffer, len: number, ret: Buffer) => number;
  ntQueryInformationProcess: (h: bigint | number, cls: number, buf: Buffer, len: number, ret: Buffer) => number;
  openProcess: (access: number, inherit: number, pid: number) => bigint | number;
  closeHandle: (h: bigint | number) => number;
  queryFullProcessImageName: (h: bigint | number, flags: number, buf: Buffer, size: Buffer) => number;
}

const STATUS_INFO_LENGTH_MISMATCH = -1073741820; // 0xC0000004 as a signed NTSTATUS
const SYSTEM_PROCESS_INFORMATION = 5;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** FILETIME (100 ns ticks since 1601) to Unix epoch milliseconds. */
const EPOCH_DIFF_MS = 11_644_473_600_000;
const MAX_TABLE = 64 * 1024 * 1024;
const MAX_COMMAND = 64 * 1024;

// SYSTEM_PROCESS_INFORMATION, 64-bit layout (winternl.h / phnt).
const OFF_NEXT = 0;
const OFF_CREATE_TIME = 32;
const OFF_NAME_LENGTH = 56;
const OFF_NAME_BUFFER = 64;
const OFF_PID = 80;
const OFF_PARENT_PID = 88;
const ENTRY_MIN = 96;

let api: Api | null | undefined;
/** Reused between scans; grows when the process table does. */
let table = Buffer.alloc(1024 * 1024);

async function loadApi(): Promise<Api | null> {
  if (api !== undefined) return api;
  api = null;
  if (process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64")) return api;
  try {
    // A variable specifier keeps TypeScript from requiring the optional package at build time.
    const specifier = "koffi";
    const mod = (await import(specifier)) as { default?: Koffi } & Koffi;
    const koffi = mod.default ?? mod;
    const k32 = koffi.load("kernel32.dll");
    const nt = koffi.load("ntdll.dll");
    const W = "__stdcall";
    api = {
      koffi,
      ntQuerySystemInformation: nt.func(W, "NtQuerySystemInformation", "int32", ["int32", "void *", "uint32", "void *"]) as Api["ntQuerySystemInformation"],
      ntQueryInformationProcess: nt.func(W, "NtQueryInformationProcess", "int32", ["intptr", "int32", "void *", "uint32", "void *"]) as Api["ntQueryInformationProcess"],
      openProcess: k32.func(W, "OpenProcess", "intptr", ["uint32", "int", "uint32"]) as Api["openProcess"],
      closeHandle: k32.func(W, "CloseHandle", "int", ["intptr"]) as Api["closeHandle"],
      queryFullProcessImageName: k32.func(W, "QueryFullProcessImageNameW", "int", ["intptr", "uint32", "void *", "void *"]) as Api["queryFullProcessImageName"],
    };
  } catch {
    // Not installed (optional dependency) or no prebuilt binary for this machine: the PowerShell scan takes over.
    api = null;
  }
  return api;
}

/** Address of a Buffer's memory, for turning pointers the kernel wrote into it back into offsets. */
function addressOf(a: Api, buf: Buffer): bigint {
  return BigInt(a.koffi.address(buf));
}

function readTable(a: Api): Buffer {
  const ret = Buffer.alloc(4);
  for (let attempt = 0; attempt < 6; attempt++) {
    const status = a.ntQuerySystemInformation(SYSTEM_PROCESS_INFORMATION, table, table.length, ret);
    if (status === 0) return table;
    if (status !== STATUS_INFO_LENGTH_MISMATCH) throw new Error(`NtQuerySystemInformation failed (0x${(status >>> 0).toString(16)})`);
    // Processes start between the two calls, so ask for headroom.
    const need = Math.max(ret.readUInt32LE(0), table.length) * 2;
    if (need > MAX_TABLE) break;
    table = Buffer.alloc(need);
  }
  throw new Error("process table too large");
}

/** Walks SYSTEM_PROCESS_INFORMATION entries into rows without path or command line. */
function parseTable(a: Api, buf: Buffer): Proc[] {
  const base = addressOf(a, buf);
  const rows: Proc[] = [];
  for (let off = 0; ; ) {
    if (off + ENTRY_MIN > buf.length) throw new Error("process table entry out of bounds");
    const pid = Number(buf.readBigUInt64LE(off + OFF_PID));
    const nameBytes = buf.readUInt16LE(off + OFF_NAME_LENGTH);
    const namePtr = buf.readBigUInt64LE(off + OFF_NAME_BUFFER);
    const nameOff = namePtr === 0n ? -1 : Number(namePtr - base);
    const created = buf.readBigInt64LE(off + OFF_CREATE_TIME);
    // pid 0 is the idle pseudo-process: no image, never anyone's agent or host.
    if (pid !== 0 && nameOff >= 0 && nameOff + nameBytes <= buf.length) {
      rows.push({
        pid,
        ppid: Number(buf.readBigUInt64LE(off + OFF_PARENT_PID)),
        name: buf.toString("utf16le", nameOff, nameOff + nameBytes).toLowerCase().replace(/\.exe$/, ""),
        path: "",
        command: "",
        startedAt: created > 0n ? Math.round(Number(created) / 10_000 - EPOCH_DIFF_MS) : 0,
      });
    }
    const next = buf.readUInt32LE(off + OFF_NEXT);
    if (next === 0) return rows;
    off += next;
  }
}

/** Fills `path` and `command` of one process; leaves them empty when the process cannot be opened. */
function readDetails(a: Api, row: Proc, scratch: { image: Buffer; size: Buffer; ret: Buffer; cmd: Buffer }): void {
  const h = a.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, row.pid);
  if (!h) return;
  try {
    scratch.size.writeUInt32LE(scratch.image.length / 2, 0);
    if (a.queryFullProcessImageName(h, 0, scratch.image, scratch.size)) row.path = scratch.image.toString("utf16le", 0, scratch.size.readUInt32LE(0) * 2);
    let status = a.ntQueryInformationProcess(h, PROCESS_COMMAND_LINE_INFORMATION, scratch.cmd, scratch.cmd.length, scratch.ret);
    if (status === STATUS_INFO_LENGTH_MISMATCH) {
      const need = scratch.ret.readUInt32LE(0);
      if (need > MAX_COMMAND * 2 + 16) return;
      scratch.cmd = Buffer.alloc(need);
      status = a.ntQueryInformationProcess(h, PROCESS_COMMAND_LINE_INFORMATION, scratch.cmd, scratch.cmd.length, scratch.ret);
    }
    if (status !== 0) return;
    // The result is a UNICODE_STRING whose Buffer pointer points just after it, inside our buffer.
    const bytes = scratch.cmd.readUInt16LE(0);
    const start = Number(scratch.cmd.readBigUInt64LE(8) - addressOf(a, scratch.cmd));
    if (start >= 16 && start + bytes <= scratch.cmd.length) row.command = scratch.cmd.toString("utf16le", start, start + bytes);
  } finally {
    a.closeHandle(h);
  }
}

/**
 * Reads the process table through the Win32 API.
 * @param wantDetails Image names (lowercase, without `.exe`) whose path and command line are needed.
 * @returns The rows, or null when the native path is not available here (the caller falls back to PowerShell).
 * @throws Error when the API is loaded but a call fails (the caller falls back as well).
 */
export async function listWindowsNative(wantDetails: ReadonlySet<string>): Promise<Proc[] | null> {
  const a = await loadApi();
  if (!a) return null;
  const rows = parseTable(a, readTable(a));
  const scratch = { image: Buffer.alloc(2 * 2048), size: Buffer.alloc(4), ret: Buffer.alloc(4), cmd: Buffer.alloc(8192) };
  for (const row of rows) if (wantDetails.has(row.name)) readDetails(a, row, scratch);
  return rows;
}
