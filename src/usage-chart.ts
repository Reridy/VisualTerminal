import { el } from "./dom";

const SPAN = 5 * 60_000;
/** 이보다 오래 비어 있으면 재지 않은 때이므로 선을 잇지 않는다. */
const GAP = 10_000;
const SVG = "http://www.w3.org/2000/svg";

function svg(tag: string, attributes: Record<string, string>) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function ago(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 2) return "지금";
  return seconds < 60 ? `${seconds}초 전` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초 전`;
}

/** 0~100% 값의 최근 5분 그래프 */
export class UsageChart {
  readonly element: HTMLElement;
  private readonly value = el("span", { className: "usage-value" });
  private readonly detail = el("small", {});
  private readonly warning = el("small", { className: "warning" });
  private readonly tip = el("span", { className: "usage-tip", hidden: true });
  private readonly cursor = el("div", { className: "usage-cursor", hidden: true });
  private readonly line = svg("path", { class: "usage-line" });
  private readonly area = svg("path", { class: "usage-area" });
  private readonly plot: HTMLElement;
  private points: { at: number; percent: number }[] = [];

  constructor(private readonly label: string) {
    const picture = svg("svg", { viewBox: "0 -4 100 108", preserveAspectRatio: "none", "aria-hidden": "true" });
    picture.append(svg("path", { class: "usage-grid", d: "M0 50H100" }), this.area, this.line);
    this.plot = el("div", { className: "usage-plot" }, this.cursor, this.tip);
    this.plot.prepend(picture);
    this.plot.setAttribute("role", "img");
    this.plot.addEventListener("pointermove", (e) => this.point((e.clientX - this.plot.getBoundingClientRect().x) / this.plot.clientWidth));
    this.plot.addEventListener("pointerleave", () => {
      this.tip.hidden = this.cursor.hidden = true;
    });
    this.element = el("div", { className: "usage" },
      el("h3", {}, label), this.value, this.plot,
      el("div", { className: "usage-axis" }, el("span", {}, "5분 전"), el("span", {}, "지금")),
      this.detail, this.warning);
  }

  add(percent: number, value: string, detail: string, warning = "") {
    this.points.push({ at: Date.now(), percent });
    this.set(value, detail, warning);
  }

  /** 아직 값이 없다. */
  wait(text: string) {
    this.set(text, "", "");
  }

  fail(reason: string) {
    this.set("읽지 못함", reason, "");
  }

  private set(value: string, detail: string, warning: string) {
    this.value.textContent = value;
    this.detail.textContent = detail;
    this.warning.textContent = warning;
    this.element.classList.toggle("bad", warning !== "");
    this.draw();
  }

  private x(at: number) {
    return 100 - ((Date.now() - at) / SPAN) * 100;
  }

  private draw() {
    const now = Date.now();
    this.points = this.points.filter((p) => now - p.at <= SPAN);
    let line = "";
    let area = "";
    let start = 0;
    this.points.forEach((p, i) => {
      const [x, y] = [this.x(p.at).toFixed(2), (100 - p.percent).toFixed(2)];
      const joined = i > 0 && p.at - this.points[i - 1].at <= GAP;
      if (!joined) start = i;
      line += `${joined ? "L" : "M"}${x} ${y}`;
      area += `${joined ? "" : `M${x} 100`}L${x} ${y}`;
      const next = this.points[i + 1];
      if (!next || next.at - p.at > GAP) area += `L${x} 100L${this.x(this.points[start].at).toFixed(2)} 100Z`;
    });
    this.line.setAttribute("d", line);
    this.area.setAttribute("d", area);
    const values = this.points.map((p) => p.percent);
    this.plot.setAttribute("aria-label", values.length
      ? `${this.label} 최근 5분: 최저 ${Math.round(Math.min(...values))}%, 최고 ${Math.round(Math.max(...values))}%`
      : `${this.label} 최근 5분: 기록 없음`);
  }

  private point(ratio: number) {
    const now = Date.now();
    const at = now - (1 - ratio) * SPAN;
    const nearest = this.points.reduce<(typeof this.points)[number] | null>(
      (best, p) => (!best || Math.abs(p.at - at) < Math.abs(best.at - at) ? p : best), null);
    const hit = nearest && Math.abs(nearest.at - at) <= GAP ? nearest : null;
    this.tip.hidden = this.cursor.hidden = !hit;
    if (!hit) return;
    const x = this.x(hit.at);
    this.cursor.style.left = `${x}%`;
    this.tip.textContent = `${ago(now - hit.at)} · ${Math.round(hit.percent)}%`;
    this.tip.style.left = x < 50 ? `${x}%` : "";
    this.tip.style.right = x < 50 ? "" : `${100 - x}%`;
  }
}
