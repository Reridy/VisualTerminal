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
  hostKey?: { algorithm: string; fingerprint: string; key: string; previous: string | null; peer: boolean | null };
}

export interface KeyInfo {
  id: string;
  name: string;
  algorithm: string;
  fingerprint: string;
  publicKey: string;
}

/** 다른 PC와 주고받는 서버 정보 */
export interface SharedHost {
  name: string;
  address: string;
  port: number;
  user: string;
  key: boolean;
}

export interface SyncStatus {
  supported: boolean;
  loggedIn: boolean;
  ready: boolean;
  login: string;
  repo: string;
  syncedAt: number;
}

export interface SyncReport {
  /** null은 그쪽에서 지웠다는 뜻이다. */
  conflicts: { id: string; mine: SharedHost | null; theirs: SharedHost | null }[];
  revision: number;
  removed: string[];
  forgotten: string[];
  /** 이 PC에는 반영했지만 GitHub에 올리지 못한 이유 */
  problem: AppError | null;
}

/** AI가 낸 명령을 받지 않음 / 앱에서 매번 확인 / AI 앱의 확인에 맡김 */
export type AiCommands = "off" | "ask" | "trust";

export type AiFiles = "listed" | "ask" | "all";
export type AiAnswer = "no" | "yes" | "always";

export interface AiHost {
  id: string;
  name: string;
  login: string;
  root: boolean;
  connected: boolean;
  grant: { commands: AiCommands; files: AiFiles; folders: string[] } | null;
}

export interface AiRequest {
  id: number;
  client: string;
  /** command와 file이 모두 null이면 연결을 허용할지 묻는 것이다. */
  command: { server: string; user: string; command: string; reason: string; warnings: string[] } | null;
  /** path는 실제 위치다. asked는 AI가 요청한 경로가 그와 다를 때만 있다. folder는 계속 허용할 때 추가할 폴더다. */
  file: { server: string; user: string; path: string; asked: string | null; list: boolean; folder: string | null } | null;
}

export interface AiState {
  enabled: boolean;
  problem: string | null;
  hosts: AiHost[];
  connections: { id: number; client: string; access: "new" | "allowed" | "denied" }[];
  requests: AiRequest[];
  running: { id: number; server: string; command: string }[];
}

export interface AiEntry {
  id: string;
  at: number;
  client: string;
  server: string;
  action: string;
  detail: string;
  result: string;
}

export interface SyncChoices {
  revision: number;
  hosts: Record<string, "mine" | "theirs">;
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
  failed: { name: string; code: string; message: string }[];
  cancelled: boolean;
}

export interface Screen {
  id: string;
  name: string;
  state: "attached" | "detached" | "dead";
}

export interface Process {
  pid: number;
  start: number;
  name: string;
  user: string;
  mine: boolean;
  ticks: number;
  memory: number;
}

/** 서버가 켜진 뒤의 누적값. 읽지 못한 값은 null이다. */
export interface ServerStatus {
  root: boolean;
  uptime: number | null;
  cpu: { busy: number; total: number; cores: number | null } | null;
  memory: { total: number; available: number; swapTotal: number; swapFree: number } | null;
  /** 장치별로 [받은 양, 보낸 양] */
  network: Record<string, [number, number]> | null;
  disks: { path: string; size: number; used: number; available: number }[] | null;
  processes: Process[] | null;
}

export interface Package {
  name: string;
  version: string;
  size: number;
  summary: string;
  /** 직접 설치한 것. 부품이나 처음부터 들어 있던 것이 아니다. */
  chosen: boolean;
}

export interface Packages {
  root: boolean;
  installed: Package[];
  /** 패키지 사이의 관계가 깨져 있으면 null */
  updates: { name: string; old: string; new: string; security: boolean; blocked: boolean }[] | null;
  checked: number | null;
  listed: boolean;
  reboot: boolean;
  broken: string[];
}

export type PackageAction = "refresh" | "install" | "remove" | "upgrade";

export interface PackagePlan {
  command: string;
  hash: string;
  changes: { name: string; old: string | null; new: string }[];
  removes: string[];
  download: string | null;
  space: string | null;
  /** 지우면 안 되는 것과 그 이유 */
  guarded: [string, string][];
}

export interface PackageJob {
  id: string;
  action: PackageAction;
  started: number;
  names: string[];
  running: boolean;
  problem: string | null;
  phase: "prepare" | "download" | "apply";
  percent: number | null;
  log: string;
}

export interface RemoteDocument {
  path: string;
  text: string;
  encoding: "UTF-8" | "UTF-8 BOM" | "EUC-KR";
  lineEnd: "LF" | "CRLF" | "mixed";
  version: string;
}

export type Policy = "overwrite" | "keepBoth" | "skip";

export interface Properties {
  mode: number;
  owner: string;
  group: string;
  size: number;
  modified: number;
  kind: string;
  /** 접속한 사용자가 권한을 바꿀 수 있다. */
  mine: boolean;
  target: string | null;
}

export type Preview =
  | { kind: "text"; text: string; partial: boolean }
  | { kind: "image"; url: string }
  | { kind: "big" }
  | { kind: "none" };

export interface Trashed {
  id: string;
  path: string;
  deleted: string;
  isDir: boolean;
  size: number;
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

/** 서버 목록을 고쳤음을 알려, 다른 PC와 맞추게 한다(sync.ts). */
function changed<T>(saved: Promise<T>) {
  return saved.then((value) => {
    window.dispatchEvent(new Event("list-changed"));
    return value;
  });
}

export const api = {
  listHosts: () => invoke<Host[]>("list_hosts"),
  saveHost: (host: Host) => changed(invoke<Host>("save_host", { host })),
  deleteHost: (id: string) => changed(invoke<void>("delete_host", { id })),
  trustHostKey: (id: string, key: string) => changed(invoke<void>("trust_host_key", { id, key })),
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
  readStatus: (sessionId: string) => invoke<ServerStatus>("read_status", { sessionId }),
  /** 끝났으면 true, 아직 실행 중이면 false */
  killProcess: (sessionId: string, { pid, start }: Process, signal: "TERM" | "KILL") =>
    invoke<boolean>("kill_process", { sessionId, pid, start, signal }),
  listPackages: (sessionId: string) => invoke<Packages>("list_packages", { sessionId }),
  searchPackages: (sessionId: string, query: string) =>
    invoke<[{ name: string; summary: string }[], boolean]>("search_packages", { sessionId, query }),
  /** 실제로 바꾸지 않고 무엇이 바뀌는지만 구한다. */
  planPackages: (sessionId: string, action: PackageAction, names: string[]) =>
    invoke<PackagePlan>("plan_packages", { sessionId, action, names }),
  /** 서버에 맡기고 바로 돌아온다. 진행 상황은 packageJob으로 읽는다. */
  startPackages: (sessionId: string, action: PackageAction, names: string[], hash: string) =>
    invoke<void>("start_packages", { sessionId, action, names, hash }),
  packageJob: (sessionId: string) => invoke<PackageJob | null>("package_job", { sessionId }),
  write: (sessionId: string, data: string) => invoke<void>("write", { sessionId, data }),
  resize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("resize", { sessionId, cols, rows }),
  seen: (sessionId: string, bytes: number) => invoke<void>("seen", { sessionId, bytes }),
  disconnect: (sessionId: string) => invoke<void>("disconnect", { sessionId }),

  listKeys: () => invoke<KeyInfo[]>("list_keys"),
  generateKey: (name: string) => invoke<KeyInfo>("generate_key", { name }),
  readClipboardText: () => invoke<string>("read_clipboard_text"),
  importKeyFromClipboard: (name: string) => invoke<KeyInfo>("import_key_from_clipboard", { name }),
  deleteKey: (id: string) => invoke<void>("delete_key", { id }),
  installKeyCommand: (id: string) => invoke<string>("install_key_command", { id }),
  installKey: (sessionId: string, id: string) => invoke<void>("install_key", { sessionId, id }),

  listFiles: (sessionId: string, path: string | null) =>
    invoke<{ path: string; entries: FileEntry[] }>("list_files", { sessionId, path }),
  makeDir: (sessionId: string, dir: string, name: string, admin: boolean) =>
    invoke<void>("make_dir", { sessionId, dir, name, admin }),
  createFile: (sessionId: string, dir: string, name: string, admin: boolean) =>
    invoke<void>("create_file", { sessionId, dir, name, admin }),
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
      /** 올릴 때만 쓴다. 있으면 이 이름들만 관리자 권한으로 올린다. */
      admin?: string[];
    },
    onProgress: (p: Progress) => void,
  ) => invoke<Outcome>("transfer", { ...args, onProgress: new Channel<Progress>(onProgress) }),
  cancelTransfer: (transferId: string) => invoke<void>("cancel_transfer", { transferId }),

  pasteFiles: (
    args: {
      sessionId: string;
      transferId: string;
      from: string;
      names: string[];
      to: string;
      moving: boolean;
      policy: Policy;
    },
    onProgress: (p: Progress) => void,
  ) => invoke<Outcome>("paste_files", { ...args, onProgress: new Channel<Progress>(onProgress) }),
  packFiles: (args: {
    sessionId: string;
    transferId: string;
    dir: string;
    names: string[];
    target: string;
    format: "zip" | "tarGz";
  }) => invoke<void>("pack_files", args),
  unpackFile: (args: { sessionId: string; transferId: string; dir: string; name: string }) =>
    invoke<string>("unpack_file", args),
  previewFile: (sessionId: string, path: string, big: boolean) =>
    invoke<Preview>("preview_file", { sessionId, path, big }),
  listFavorites: (hostId: string) => invoke<string[]>("list_favorites", { hostId }),
  setFavorite: (hostId: string, path: string, on: boolean) =>
    changed(invoke<string[]>("set_favorite", { hostId, path, on })),
  searchFiles: (sessionId: string, dir: string, query: string) =>
    invoke<{ entries: FileEntry[]; partial: boolean }>("search_files", { sessionId, dir, query }),
  fileProperties: (sessionId: string, path: string) =>
    invoke<Properties>("file_properties", { sessionId, path }),
  folderSize: (sessionId: string, path: string) => invoke<number | null>("folder_size", { sessionId, path }),
  setFileMode: (sessionId: string, path: string, mode: number) =>
    invoke<void>("set_file_mode", { sessionId, path, mode }),
  trashFiles: (sessionId: string, dir: string, names: string[], now: string) =>
    invoke<Outcome>("trash_files", { sessionId, dir, names, now }),
  listTrash: (sessionId: string) => invoke<Trashed[]>("list_trash", { sessionId }),
  restoreTrash: (sessionId: string, ids: string[]) => invoke<Outcome>("restore_trash", { sessionId, ids }),
  eraseTrash: (sessionId: string, ids: string[]) => invoke<Outcome>("erase_trash", { sessionId, ids }),

  openDocument: (sessionId: string, path: string, admin: boolean) =>
    invoke<RemoteDocument>("open_document", { sessionId, path, admin }),
  saveDocument: (
    args: Omit<RemoteDocument, "version"> & {
      sessionId: string;
      version: string | null;
      admin: boolean;
      skipCheck: boolean;
    },
  ) => invoke<{ version: string; backup: string | null }>("save_document", args),
  adminUnlocked: (sessionId: string) => invoke<boolean>("admin_unlocked", { sessionId }),
  unlockAdmin: (sessionId: string, password: string) => invoke<void>("unlock_admin", { sessionId, password }),
  opensOutside: (name: string) => invoke<boolean>("opens_outside", { name }),
  openExternal: (sessionId: string, path: string, onChange: () => void) =>
    invoke<string>("open_external", { sessionId, path, onChange: new Channel<null>(onChange) }),
  syncExternal: (id: string, sessionId: string, overwrite: boolean) =>
    invoke<boolean>("sync_external", { id, sessionId, overwrite }),
  showExternal: (id: string) => invoke<void>("show_external", { id }),
  closeExternal: (id: string) => invoke<void>("close_external", { id }),

  syncStatus: () => invoke<SyncStatus>("sync_status"),
  syncLoginStart: () => invoke<string>("sync_login_start"),
  syncLoginPage: () => invoke<void>("sync_login_page"),
  syncLoginFinish: () => invoke<void>("sync_login_finish"),
  syncLoginCancel: () => invoke<void>("sync_login_cancel"),
  syncPrepare: () => invoke<{ repo: string; exists: boolean }>("sync_prepare"),
  syncCreate: (passphrase: string, replace: boolean) => invoke<void>("sync_create", { passphrase, replace }),
  syncUnlock: (passphrase: string) => invoke<void>("sync_unlock", { passphrase }),
  syncRun: (choices: SyncChoices | null) => invoke<SyncReport>("sync_run", { choices }),
  syncLogout: () => invoke<void>("sync_logout"),

  aiState: () => invoke<AiState>("ai_state"),
  aiLog: () => invoke<AiEntry[]>("ai_log"),
  aiClearLog: () => invoke<void>("ai_clear_log"),
  aiEnable: (on: boolean) => invoke<void>("ai_enable", { on }),
  aiSetGrant: (id: string, grant: AiHost["grant"]) => invoke<void>("ai_set_grant", { id, grant }),
  aiAnswer: (id: number, answer: AiAnswer) => invoke<void>("ai_answer", { id, answer }),
  aiConnection: (id: number, allow: boolean) => invoke<void>("ai_connection", { id, allow }),
  aiStop: (id: number) => invoke<void>("ai_stop", { id }),
  aiSetup: () => invoke<string>("ai_setup"),
  aiMakeExtension: () => invoke<string>("ai_make_extension"),

  checkUpdate: () => invoke<UpdateStatus>("check_update"),
  installUpdate: (onProgress: (percent: number) => void) =>
    invoke<void>("install_update", { onProgress: new Channel<number>(onProgress) }),
};
