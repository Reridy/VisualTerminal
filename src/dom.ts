type Child = Node | string;

/** 사용자나 서버가 준 글자를 HTML로 해석하지 않도록 항상 텍스트 노드로 넣는다. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export function button(label: string, onClick: () => void, className = "") {
  const b = el("button", { type: "button", className }, label);
  b.addEventListener("click", onClick);
  return b;
}

interface DialogOptions<T> {
  title: string;
  body: Child[];
  /** 확인 버튼 글자. 없으면 닫기만 있는 안내 창이 된다. */
  confirm?: string;
  danger?: boolean;
  /** 확인을 눌렀을 때의 결과. 오류를 던지면 창 안에 보여주고 닫지 않는다. */
  submit?: () => T | Promise<T>;
}

/** 취소하거나 Esc를 누르면 null을 돌려준다. */
export function showDialog<T>(o: DialogOptions<T>): Promise<T | null> {
  return new Promise((resolve) => {
    let result: T | null = null;
    const error = el("p", { className: "error" });
    error.setAttribute("role", "alert");
    const cancel = button(o.confirm ? "취소" : "닫기", () => dialog.close());
    const actions = el("div", { className: "actions" }, cancel);
    const heading = el("h2", {}, o.title);
    const form = el("form", {}, heading, ...o.body, error, actions);
    const dialog = el("dialog", {}, form);
    dialog.setAttribute("aria-label", o.title);
    if (o.confirm) {
      const ok = el("button", { type: "submit", className: o.danger ? "danger" : "primary" }, o.confirm);
      actions.append(ok);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        ok.disabled = true;
        error.textContent = "";
        try {
          result = o.submit ? await o.submit() : (true as T);
          dialog.close();
        } catch (err) {
          error.textContent = (err as { message?: string }).message ?? String(err);
          ok.disabled = false;
        }
      });
    }
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
    // 위험한 동작은 Enter 한 번으로 실행되지 않게 취소에 초점을 둔다.
    if (o.danger) cancel.focus();
  });
}

export const confirmDanger = (title: string, message: string, confirm: string) =>
  showDialog<boolean>({ title, body: [el("p", {}, message)], confirm, danger: true });

export const notify = (title: string, message: string) =>
  showDialog<never>({ title, body: [el("p", {}, message)] });

export interface MenuItem {
  label: string;
  /** 오른쪽에 보여줄 단축키 */
  hint?: string;
  disabled?: boolean;
  run: () => void;
}

/** 오른쪽 클릭 메뉴. null은 구분선이다. */
export function showMenu(x: number, y: number, items: (MenuItem | null)[]) {
  document.querySelector<HTMLElement>(".menu")?.hidePopover();
  const before = document.activeElement as HTMLElement | null;
  const menu = el("div", { className: "menu", popover: "auto" }, ...items.map((item) => {
    if (!item) return el("hr");
    const b = button("", () => {
      menu.hidePopover();
      item.run();
    });
    b.append(el("span", {}, item.label), el("kbd", {}, item.hint ?? ""));
    b.setAttribute("role", "menuitem");
    b.disabled = !!item.disabled;
    return b;
  }));
  menu.setAttribute("role", "menu");
  menu.addEventListener("keydown", (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const enabled = [...menu.querySelectorAll<HTMLButtonElement>("button:enabled")];
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    enabled.at((at + step) % enabled.length)?.focus();
  });
  menu.addEventListener("toggle", (e) => {
    if (e.newState === "closed") menu.remove();
  });
  document.body.append(menu);
  menu.showPopover();
  menu.style.left = `${Math.max(0, Math.min(x, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(0, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`;
  menu.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  // 고른 동작이 창을 띄우지 않으면 원래 있던 곳에서 단축키를 이어 쓸 수 있게 한다.
  menu.addEventListener("beforetoggle", (e) => {
    if (e.newState === "closed" && before?.isConnected) before.focus({ preventScroll: true });
  });
}
