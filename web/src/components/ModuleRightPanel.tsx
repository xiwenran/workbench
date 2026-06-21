import type { ReactNode } from "react";

interface Props {
  children?: ReactNode;
  className?: string;
}

export function ModuleRightPanel({ children, className }: Props) {
  return (
    <aside className={"studio-right-panel" + (className ? " " + className : "")}>
      {children}
    </aside>
  );
}
