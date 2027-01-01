import { Fragment } from "react";
import { headingNameGroups, headingNameTail, headingOpensWithLongName, namesCounty, splitKeepGroups } from "@/lib/keep-together";

/**
 * Marks each place name, so the white quote pages can keep it on one line (white-quote-pages.css). The words are
 * unchanged. A <bdi>, not a <span>: older phone and tablet rules turn a <span> inside a heading navy.
 */
function Names({ text }: { text: string }) {
  return splitKeepGroups(text, headingNameGroups(text)).map((part, index) =>
    typeof part === "string" ? <Fragment key={index}>{part}</Fragment> : <bdi key={index} data-keep="name">{part.parts.join("")}</bdi>,
  );
}

/**
 * The green words. A name too long for one line ends in a word that goes on to the next ("Belfast International" /
 * "Airport Taxi & Transfers"). That word is marked, so the white quote pages can give it the navy of the words it
 * lands beside: a line never starts with one green word and carries on in navy (owner, 29 Dec 2026).
 */
function Subject({ text }: { text: string }) {
  const tail = headingNameTail(text);
  if (!tail) return <Names text={text} />;
  return (
    <>
      <Names text={text.slice(0, -tail.word.length)} />
      <bdi data-name-tail={tail.on}>{tail.word}</bdi>
    </>
  );
}

/** Keep the original H1 wording and highlight its place or service in context. */
export default function HubHeadingText({ text, subject }: { text: string; subject: string }) {
  // For routes like “Belfast City Airport to Belfast Taxi”, the destination comes last.
  const start = text.lastIndexOf(subject);
  if (start < 0) return <>{text}</>;

  return (
    <>
      <Names text={text.slice(0, start)} />
      <span data-hub-subject={headingOpensWithLongName(text, subject) ? "whole" : start === 0 && namesCounty(subject) ? "line" : true}><Subject text={subject} /></span>
      <Names text={text.slice(start + subject.length)} />
    </>
  );
}
