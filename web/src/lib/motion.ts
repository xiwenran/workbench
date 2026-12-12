/* 工作台极简动效辅助：仅保留减少动态判断、模块切换钩子与分段滑块位置同步。 */

export function motionReduced(): boolean {
  return document.documentElement.classList.contains("reduce-motion") || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/** 模块切换：直接同步状态，由 CSS 140ms 纯透明度轻淡入承接。 */
export function switchWithTransition(update: () => void, _direction: 1 | -1): void {
  update();
}

// 仅对分段按钮组放一个跟随滑块；纯文字底部下划线标签栏由 CSS ::after 承担，不插额外 DOM。
const SLIDER_GROUPS = ".rj-seg, .rj-modes, .zf-seg, .publishing-workspace__seg";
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
  const nextW = `${active.offsetWidth}px`;
  const nextH = `${active.offsetHeight}px`;
  const nextT = `translate3d(${active.offsetLeft}px, ${active.offsetTop}px, 0)`;
  if (thumb.style.width !== nextW) thumb.style.width = nextW;
  if (thumb.style.height !== nextH) thumb.style.height = nextH;
  if (thumb.style.transform !== nextT) thumb.style.transform = nextT;
}

export function installMotion(): () => void {
  let frame = 0;
  const refresh = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => document.querySelectorAll<HTMLElement>(SLIDER_GROUPS).forEach(placeSlider));
  };
  const observer = new MutationObserver((records) => {
    const relevant = records.some((record) => {
      const target = record.target;
      if (!(target instanceof HTMLElement)) return false;
      if (target.classList.contains("wb-slider")) return false;
      if (record.type === "attributes") {
        return Boolean(target.closest(SLIDER_GROUPS));
      }
      return Boolean(target.closest(SLIDER_GROUPS) || target.querySelector?.(SLIDER_GROUPS));
    });
    if (relevant) refresh();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "aria-selected", "aria-pressed", "aria-current"],
  });
  window.addEventListener("resize", refresh);
  refresh();
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    window.removeEventListener("resize", refresh);
  };
}
