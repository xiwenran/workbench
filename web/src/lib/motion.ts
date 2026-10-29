import { flushSync } from "react-dom";

/* 工作台动效（对照原型 app.css）：模块切换出 170ms／入 260ms，页内切换 240ms，标签滑块 250ms，点击涟漪 600ms。 */

export function motionReduced(): boolean {
  return document.documentElement.classList.contains("reduce-motion") || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/** 模块切换：旧页按方向淡出上移、新页从反方向淡入；不支持视图过渡或已减少动效时直接切换。 */
export function switchWithTransition(update: () => void, direction: 1 | -1): void {
  const doc = document as Document & { startViewTransition?: (callback: () => void) => unknown };
  if (motionReduced() || typeof doc.startViewTransition !== "function") { update(); return; }
  document.documentElement.style.setProperty("--dy", String(direction));
  doc.startViewTransition(() => flushSync(update));
}

const RIPPLE_TARGETS = ".primary-button, .ghost-button, .rj-primary, .zf-primary, .skills-page__plugins";

function ripple(event: PointerEvent) {
  if (event.button !== 0 || motionReduced()) return;
  const button = (event.target as Element | null)?.closest?.<HTMLElement>(RIPPLE_TARGETS);
  if (!button || (button as HTMLButtonElement).disabled) return;
  const rect = button.getBoundingClientRect(), size = Math.max(rect.width, rect.height) * 2.2;
  const wave = document.createElement("span");
  wave.className = "wb-ripple";
  wave.style.cssText = `width:${size}px;height:${size}px;left:${event.clientX - rect.left - size / 2}px;top:${event.clientY - rect.top - size / 2}px`;
  button.appendChild(wave);
  wave.addEventListener("animationend", () => wave.remove(), { once: true });
  setTimeout(() => wave.remove(), 800);
}

// 标签条与分段控件：在容器内放一个滑块，跟随当前选中项的位置与宽度移动。
const SLIDER_GROUPS = ".studio-settings-tabs, .knowledge-settings__tabs, .zf-topic-tabs, .rj-seg, .rj-modes, .zf-seg, .research-nav__items, .zf-primary-rail nav, .publishing-workspace__seg";
const ACTIVE = ':scope > :is(.is-active, .active, .selected, [aria-selected="true"], [aria-pressed="true"], [aria-current="page"])';

function placeSlider(group: HTMLElement) {
  const active = group.querySelector<HTMLElement>(ACTIVE);
  let thumb = group.querySelector<HTMLElement>(":scope > .wb-slider");
  if (!active) { thumb?.remove(); return; }
  if (!thumb) {
    thumb = document.createElement("i");
    thumb.className = "wb-slider";
    thumb.setAttribute("aria-hidden", "true");
    group.prepend(thumb);
    group.classList.add("has-wb-slider");
  }
  thumb.style.width = `${active.offsetWidth}px`;
  thumb.style.height = `${active.offsetHeight}px`;
  thumb.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
}

// 页内切换：点击标签类控件后 300ms 内新插入且有一定高度的内容块，淡入上移 8px，240ms。
const TAB_TRIGGERS = `${SLIDER_GROUPS}, [role="tab"], .studio-settings-nav__item`;
let tabSwitchUntil = 0;
function markTabSwitch(event: MouseEvent) {
  if ((event.target as Element | null)?.closest?.(TAB_TRIGGERS)) tabSwitchUntil = performance.now() + 300;
}
function fadeInserted(records: MutationRecord[]) {
  if (performance.now() > tabSwitchUntil || motionReduced()) return;
  const added = records.flatMap((record) => [...record.addedNodes]).filter((node): node is HTMLElement =>
    node instanceof HTMLElement && !node.matches(".wb-slider, .wb-ripple") && !node.closest(".workbench-modal-backdrop, .workbench-choice"));
  for (const node of added) {
    if (added.some((other) => other !== node && other.contains(node)) || node.offsetHeight < 40) continue;
    node.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 240, easing: "cubic-bezier(0.215, 0.61, 0.355, 1)" });
  }
}

export function installMotion(): () => void {
  document.addEventListener("pointerdown", ripple, true);
  document.addEventListener("click", markTabSwitch, true);
  let frame = 0;
  const refresh = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => document.querySelectorAll<HTMLElement>(SLIDER_GROUPS).forEach(placeSlider));
  };
  const observer = new MutationObserver((records) => {
    fadeInserted(records);
    if (records.some((record) => !(record.target instanceof HTMLElement && record.target.classList.contains("wb-slider")))) refresh();
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "aria-selected", "aria-pressed", "aria-current", "style"] });
  window.addEventListener("resize", refresh);
  refresh();
  return () => { document.removeEventListener("pointerdown", ripple, true); document.removeEventListener("click", markTabSwitch, true); observer.disconnect(); window.removeEventListener("resize", refresh); };
}
