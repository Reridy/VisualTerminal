const SAFE = /^[\w@%+=:,./-]+$/;
export const quote = (s: string) => (SAFE.test(s) ? s : `'${s.replace(/['\\]/g, (c) => `'\\${c}'`)}'`);
export const join = (dir: string, name: string) => (dir.endsWith("/") ? dir : `${dir}/`) + name;
export const parent = (path: string) => path.replace(/\/[^/]*$/, "") || "/";
export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** rm이나 mv에 -로 시작하는 이름을 옵션으로 넘기지 않도록 항상 전체 경로를 쓴다. */
export const paths = (dir: string, names: string[]) => names.map((n) => quote(join(dir, n))).join(" ");
/** 여러 항목을 짧게 부르는 말 */
export const describe = (names: string[]) => (names.length > 1 ? `${names[0]} 외 ${names.length - 1}개` : names[0]);

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
export const formatDate = (seconds: number) => dateFormat.format(seconds * 1000);

/** 내 PC의 시각. 예: 2026-01-02T03:04:05 */
export function localNow() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}
