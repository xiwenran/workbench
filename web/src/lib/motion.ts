/* 工作台极简动效辅助：零全局 MutationObserver，仅在点击分段控件或窗口变化时按需同步滑块。 */

export function motionReduced(): boolean {
  return document.documentElement.classList.contains("reduce-motion") || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/** 模块切换：直接同步状态，由 CSS 140ms 纯透明度轻淡入承接。 */
export function switchWithTransition(update: () => void, _direction: 1 | -1): void {
  update();
}

const SLIDER_GROUPS = ".rj-seg, .rj-modes, .zf-seg, .publishing-workspace__seg";
const ACTIVE = ':scope > :is(.is-active, .active, .selected, [aria-selected="true"], [aria-pressed="true"], [aria-current="page"])';

function placeSlider(group: HTMLElement) {
  const active = group.querySelector<HTMLElement>(ACTIVE);
  let thumb = group.querySelector<HTMLElement>(":scope > .wb-slider");
  if (!active || active.offsetWidth <= 0 || active.offsetHeight <= 0) {
    thumb?.remove();
    group.classList.remove("has-wb-slider");
    return;
  }
  if (!thumb) {
    thumb = document.createElement("i");
    thumb.className = "wb-slider";
    thumb.setAttribute("aria-hidden", "true");
    group.prepend(thumb);
  }
  group.classList.add("has-wb-slider");
  const nextW = `${active.offsetWidth}px`;
  const nextH = `${active.offsetHeight}px`;
  const nextT = `translate3d(${active.offsetLeft}px, ${active.offsetTop}px, 0)`;
  if (thumb.style.width !== nextW) thumb.style.width = nextW;
  if (thumb.style.height !== nextH) thumb.style.height = nextH;
  if (thumb.style.transform !== nextT) thumb.style.transform = nextT;
}

export function installMotion(): () => void {
  let frame = 0;
  let followFrame = 0;
  const refreshAll = () => {
    cancelAnimationFrame(frame);
    cancelAnimationFrame(followFrame);
    frame = requestAnimationFrame(() => {
      document.querySelectorAll<HTMLElement>(SLIDER_GROUPS).forEach(placeSlider);
      followFrame = requestAnimationFrame(() => {
        document.querySelectorAll<HTMLElement>(SLIDER_GROUPS).forEach(placeSlider);
      });
    });
  };
  const onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("button, [role='tab'], .nav-rail, " + SLIDER_GROUPS)) {
      refreshAll();
    }
  };
  document.addEventListener("click", onClick, true);
  window.addEventListener("resize", refreshAll);
  refreshAll();
  return () => {
    cancelAnimationFrame(frame);
    cancelAnimationFrame(followFrame);
    document.removeEventListener("click", onClick, true);
    window.removeEventListener("resize", refreshAll);
  };
}
