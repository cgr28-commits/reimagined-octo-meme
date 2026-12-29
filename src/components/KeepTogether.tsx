import type { ReactNode } from "react";
import { splitKeepGroups, type KeepGroup, type KeepPart } from "@/lib/keep-together";

function render(parts: readonly KeepPart[], prefix: string): ReactNode[] {
  return parts.map((part, index) =>
    typeof part === "string" ? (
      part
    ) : (
      <span key={`${prefix}${index}`} data-keep={part.keep}>
        {render(part.parts, `${prefix}${index}-`)}
      </span>
    ),
  );
}

/**
 * Shows `text` word for word, with each listed group of words inside a <span data-keep>. On its own
 * that changes nothing a visitor sees: a page's stylesheet decides what the groups do (the white
 * home page keeps each on one line wherever its box is wide enough). No line breaks are written in.
 */
export default function KeepTogether({ text, groups }: { text: string; groups: readonly KeepGroup[] }) {
  return <>{render(splitKeepGroups(text, groups), "k")}</>;
}
