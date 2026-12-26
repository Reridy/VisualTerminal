import { Channel, invoke } from "@tauri-apps/api/core";

export interface Host {
  id: string;
  name: string;
  address: string;
  port: number;
  user: string;
  auth: "password" | "key" | "stored";
  keyPath: string;
  keyId: string;
}

export interface AppError {
  code: string;
  message: string;
  hostKey?: { algorithm: string; fingerprint: string; key: string };
}

export interface KeyInfo {
  id: string;
  name: string;
  algorithm: string;
  fingerprint: string;
  publicKey: string;
}

export interface FileEntry {
  name: string;
  isDir: boolean;
  isLink: boolean;
  size: number;
  modified: number | null;
  usable: boolean;
}

export interface Outcome {
  files: number;
  failed: { name: string; message: string }[];
  cancelled: boolean;
}

export interface Screen {
  id: string;
  name: string;
  state: "attached" | "detached" | "dead";
}

export type Direction = "upload" | "download";
export type Progress = { done: number; total: number; name: string };

export interface UpdateStatus {
  current: string;
  supported: boolean;
  available: { version: string; notes: string } | null;
}

export type Closed = { kind: "exited" | "lost" };

/** Rust 쪽 오류는 AppError로 오지만, 그 밖의 오류(예: 잘못된 호출)도 같은 모양으로 맞춘다. */
export function toAppError(e: unknown): AppError {
  if (typeof e === "object" && e !== null && "code" in e && "message" in e) return e as AppError;
  return { code: "unknown", message: `예상하지 못한 오류입니다. (${String(e)})` };
}

type Connected = { sessionId: string; warning: string | null };
export type TerminalHandlers = { data: (bytes: Uint8Array) => void; closed: (c: Closed) => void };

const channels = (handlers: TerminalHandlers) => ({
  onData: new Channel<ArrayBuffer>((buf) => handlers.data(new Uint8Array(buf))),
  onClosed: new Channel<Closed>(handlers.closed),
});

export const api = {
  listHosts: () => invoke<Host[]>("list_hosts"),
  saveHost: (host: Host) => invoke<Host>("save_host", { host }),
  deleteHost: (id: string) => invoke<void>("delete_host", { id }),
  trustHostKey: (id: string, key: string) => invoke<void>("trust_host_key", { id, key }),
  forgetHostKey: (id: string) => invoke<void>("forget_host_key", { id }),
  hasSavedSecret: (id: string) => invoke<boolean>("has_saved_secret", { id }),
  forgetSecret: (id: string) => invoke<void>("forget_secret", { id }),
  connect: (
    args: { id: string; secret: string | null; remember: boolean; screen: string | null; size: [number, number] },
    handlers: TerminalHandlers,
  ) => invoke<Connected>("connect", { ...args, ...channels(handlers) }),
  /** 이미 접속한 탭의 연결로 screen 세션을 연다. */
  attachScreen: (args: { sessionId: string; screen: string; size: [number, number] }, handlers: TerminalHandlers) =>
    invoke<Connected>("attach_screen", { ...args, ...channels(handlers) }),
  listScreens: (sessionId: string) =>
    invoke<{ installed: boolean; screens: Screen[] }>("list_screens", { sessionId }),
  createScreen: (sessionId: string, name: string) => invoke<Screen>("create_screen", { sessionId, name }),
  quitScreenCommand: (id: string) => invoke<string>("quit_screen_command", { id }),
  quitScreen: (sessionId: string, id: string) => invoke<void>("quit_screen", { sessionId, id }),
  write: (sessionId: string, data: string) => invoke<void>("write", { sessionId, data }),
  resize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("resize", { sessionId, cols, rows }),
  seen: (sessionId: string, bytes: number) => invoke<void>("seen", { sessionId, bytes }),
  disconnect: (sessionId: string) => invoke<void>("disconnect", { sessionId }),

  listKeys: () => invoke<KeyInfo[]>("list_keys"),
  generateKey: (name: string) => invoke<KeyInfo>("generate_key", { name }),
  importKeyFromClipboard: (name: string) => invoke<KeyInfo>("import_key_from_clipboard", { name }),
  deleteKey: (id: string) => invoke<void>("delete_key", { id }),
  installKeyCommand: (id: string) => invoke<string>("install_key_command", { id }),
  installKey: (sessionId: string, id: string) => invoke<void>("install_key", { sessionId, id }),

  listFiles: (sessionId: string, path: string | null) =>
    invoke<{ path: string; entries: FileEntry[] }>("list_files", { sessionId, path }),
  makeDir: (sessionId: string, dir: string, name: string) =>
    invoke<void>("make_dir", { sessionId, dir, name }),
  renameFile: (sessionId: string, dir: string, from: string, to: string) =>
    invoke<void>("rename_file", { sessionId, dir, from, to }),
  deleteFiles: (sessionId: string, dir: string, names: string[]) =>
    invoke<Outcome>("delete_files", { sessionId, dir, names }),
  transferConflicts: (sessionId: string, direction: Direction, dir: string, names: string[]) =>
    invoke<string[]>("transfer_conflicts", { sessionId, direction, dir, names }),
  transfer: (
    args: {
      sessionId: string;
      transferId: string;
      direction: Direction;
      dir: string;
      items: string[];
      overwrite: boolean;
    },
    onProgress: (p: Progress) => void,
  ) => invoke<Outcome>("transfer", { ...args, onProgress: new Channel<Progress>(onProgress) }),
  cancelTransfer: (transferId: string) => invoke<void>("cancel_transfer", { transferId }),

  checkUpdate: () => invoke<UpdateStatus>("check_update"),
  installUpdate: (onProgress: (percent: number) => void) =>
    invoke<void>("install_update", { onProgress: new Channel<number>(onProgress) }),
};
