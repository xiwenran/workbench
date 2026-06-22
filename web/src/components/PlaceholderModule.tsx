interface PlaceholderModuleProps {
  icon: string;
  title: string;
  description?: string;
}

export function PlaceholderModule({ icon, title, description }: PlaceholderModuleProps) {
  return (
    <div className="placeholder-module">
      <span className="placeholder-module__icon">{icon}</span>
      <h2 className="placeholder-module__title">{title}</h2>
      <p className="placeholder-module__desc">
        {description ?? "即将上线，敬请期待"}
      </p>
    </div>
  );
}
