import { CopyButton } from "./CopyButton.tsx";
import { highlightJson } from "./json.tsx";

export interface CodeBlockProps {
  code: string;
  /** Caption above the code, e.g. "curl" or "402 response". */
  title?: string;
  lang?: "json" | "text";
  copy?: boolean;
  label?: string;
}

export function CodeBlock({ code, title, lang = "text", copy = true, label }: CodeBlockProps) {
  return (
    <figure className={lang === "json" ? "slip slip--wrap" : "slip"}>
      {(title || copy) && (
        <figcaption className="slip__bar">
          <span>{title}</span>
          {copy && <CopyButton text={code} />}
        </figcaption>
      )}
      <pre tabIndex={0} aria-label={label ?? title ?? "Code"}>
        <code>{lang === "json" ? highlightJson(code) : code}</code>
      </pre>
    </figure>
  );
}
