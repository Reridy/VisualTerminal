import { Channel, invoke } from "@tauri-apps/api/core";

export interface Host {
  id: string;
  name: string;
  address: string;
  port: number;
  user: string;
  auth: "password" | "key";
  keyPath: string;
}

export interface AppError {
  code: string;
  message: string;
  hostKey?: { algorithm: string; fingerprint: string; key: string };
}

export type Closed = { kind: "exited" | "lost" };

/** Rust 쪽 오류는 AppError로 오지만, 그 밖의 오류(예: 잘못된 호출)도 같은 모양으로 맞춘다. */
export function toAppError(e: unknown): AppError {
  if (typeof e === "object" && e !== null && "code" in e && "message" in e) return e as AppError;
  return { code: "unknown", message: `예상하지 못한 오류입니다. (${String(e)})` };
}

export const api = {
  listHosts: () => invoke<Host[]>("list_hosts"),
  saveHost: (host: Host) => invoke<Host>("save_host", { host }),
  deleteHost: (id: string) => invoke<void>("delete_host", { id }),
  trustHostKey: (id: string, key: string) => invoke<void>("trust_host_key", { id, key }),
  forgetHostKey: (id: string) => invoke<void>("forget_host_key", { id }),
  hasSavedSecret: (id: string) => invoke<boolean>("has_saved_secret", { id }),
  forgetSecret: (id: string) => invoke<void>("forget_secret", { id }),
  connect(
    args: { id: string; secret: string | null; remember: boolean; size: [number, number] },
    handlers: { data: (bytes: Uint8Array) => void; closed: (c: Closed) => void },
  ) {
    const onData = new Channel<ArrayBuffer>((buf) => handlers.data(new Uint8Array(buf)));
    const onClosed = new Channel<Closed>(handlers.closed);
    return invoke<{ sessionId: string; warning: string | null }>("connect", {
      ...args,
      onData,
      onClosed,
    });
  },
  write: (sessionId: string, data: string) => invoke<void>("write", { sessionId, data }),
  resize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("resize", { sessionId, cols, rows }),
  seen: (sessionId: string, bytes: number) => invoke<void>("seen", { sessionId, bytes }),
  disconnect: (sessionId: string) => invoke<void>("disconnect", { sessionId }),
};
