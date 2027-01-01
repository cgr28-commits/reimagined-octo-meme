#!/usr/bin/env node
/**
 * Customer data guard.
 *
 * This repository is public. Nothing that identifies a genuine customer may be committed to it or
 * posted in a pull request, issue or comment: no names, home addresses, phone numbers, email
 * addresses, booking references or payment references taken from live bookings, chats, calls or
 * emails. Tests and examples use the made-up people in scripts/fixtures/fictional-customers.ts.
 *
 * The guard reads only the lines a change ADDS and stops the commit or push when one of them looks
 * like a real person's details. It cannot know where a value came from, so it works by default-deny:
 * a phone number, email address, postal address, customer name or reference is allowed only when it
 * is plainly fictional or is listed in scripts/customer-data-allowlist.json (public places, the
 * business's own details). Adding to that list is a deliberate, reviewable act.
 *
 *   node scripts/customer-data-guard.mjs --staged            what is about to be committed
 *   node scripts/customer-data-guard.mjs --range origin/main everything this branch adds
 *   node scripts/customer-data-guard.mjs --text FILE         text for a pull request, issue or comment
 *   node scripts/customer-data-guard.mjs --files A B         whole files
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ALLOWLIST_PATH = path.join(HERE, "customer-data-allowlist.json");

/** Words that mark a value as made up. */
const FICTIONAL = /example|sample|\btest|demo|fictional|invented|placeholder|made-?up|nowhere|specimen|dummy|standin/i;

const STREET_TYPES =
  "Road|Rd|Street|St|Avenue|Ave|Park|Drive|Dr|Lane|Gardens|Close|Court|Crescent|Way|Manor|Green|Grove|Heights|Hill|Mews|Place|Rise|Row|Square|Terrace|Walk|Meadows|Glen|Brae|Mount|Vale|View|Wood|Demesne";
const HOUSE_AND_STREET = new RegExp(`\\b(\\d{1,4}[A-Za-z]?),?\\s+((?:[A-Z][A-Za-z'’-]+\\s){1,3}(?:${STREET_TYPES}))\\b`, "g");
const UK_POSTCODE = /(?<![A-Za-z0-9])[A-Z]{1,2}\d[A-Z\d]?\s?\d[ABD-HJLNP-UW-Z]{2}(?![A-Za-z0-9])/;
const EIRCODE = /(?<![A-Za-z0-9])[AC-FHKNPRTV-Y]\d{2}\s[AC-FHKNPRTV-Y0-9]{4}(?![A-Za-z0-9])/;

const UK_MOBILE = /(?<![\d+])(?:\+?44[\s-]?\(?0?\)?7\d{3}|07\d{3})[\s-]?\d{3}[\s-]?\d{3}(?!\d)/g;
const NI_LANDLINE = /(?<![\d+])(?:\+?44[\s-]?\(?0?\)?28|028)[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g;
const IE_MOBILE = /(?<![\d+])(?:\+?353[\s-]?\(?0?\)?8[3-9]|08[3-9])[\s-]?\d{3}[\s-]?\d{4}(?!\d)/g;
const EMAIL = /[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9][A-Za-z0-9.-]{0,80}\.[A-Za-z]{2,10}(?![A-Za-z0-9])/g;
const NAME_FIELD =
  /(?:customerName|customer_name|passengerName|leadName|contactName|fullName|customerFullName|bookerName|guestName|callerName|profileName)["']?\s*[:=]\s*["'`]([^"'`$\n{}]{2,60})["'`]/g;
// A real person named as the source of a test or a fix: "Sam's chat", "Sam's WhatsApp messages",
// "Sam (26 Nov) wrote", "caller ending" plus digits. Names that are plainly not a customer are let through.
const SOURCE_PERSON =
  /(?<![A-Za-z])([A-Z][a-z]{2,15})['’]s\s+(?:(?:WhatsApp|phone|voice|email|late-night|first|last|own)\s+)?(?:chat|chats|call|calls|message|messages|booking|bookings|enquiry|enquiries|email|emails|quote|quotes|journey|journeys|review|complaint|request)\b/g;
const PERSON_SAID =
  /(?<![A-Za-z])([A-Z][a-z]{2,15})\s+\((?:[A-Z][a-z]{2}\s+)?\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s+\d{4})?(?:,?\s+\d{1,2}[:.]\d{2})?\)\s*(?:wrote|said|asked|messaged|replied|called|rang|typed|sent)\b/g;
const PARTIAL_NUMBER = /\b(?:caller|number|mobile|phone|customer|line)\s+ending\s+(?:in\s+)?\d{3,4}\b/gi;
const NOT_A_CUSTOMER = new Set(
  (
    "owner colin colin's claude olivia google meta facebook instagram whatsapp fonio stripe sumup resend titan vercel " +
    "cloudflare github chatgpt cursor codex copilot customer customers driver drivers caller callers today tomorrow " +
    "yesterday tonight session team partner business company website everyone someone anyone nobody person user " +
    "monday tuesday wednesday thursday friday saturday sunday january february march april june july august september " +
    "october november december belfast dublin derry ireland lisburn newry bangor antrim omagh airport station " +
    "this that last next each every first one other the our your their his her its new old real live test ops " +
    "translink ryanair easyjet aer lingus jet2 citylink ulsterbus"
  ).split(" "),
);
const BOOKING_REF = /(?<![A-Za-z0-9])MAT-(\d{4})(?![\d-])/g;
const PAYMENT_REF = /(?<![A-Za-z0-9])(?:TAA[A-Z0-9]{8,9}|(?:pi|cus|ch|pm|seti)_[A-Za-z0-9]{20,})(?![A-Za-z0-9])/g;

const SAFE_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net|co\.uk)|example|test|invalid|local|localhost|myairporttaxini\.co\.uk)$/i;
const CONSUMER_EMAIL_DOMAIN =
  /^(gmail|googlemail|hotmail|outlook|live|icloud|me|yahoo|aol|btinternet|sky|talktalk|virginmedia|proton|protonmail|msn|ymail)\.[a-z.]{2,8}$/i;
const FICTIONAL_LOCAL_PART = /^(x|a|b|a\.b|name|user|someone|you|your|test[\w.]*|example[\w.]*|fictional[\w.]*|made\.?up[\w.]*|jane\.?doe|john\.?doe|j\.?smith)(\+[\w.]+)?$/i;
const ASSET_EXTENSION = /\.(png|jpe?g|webp|svg|gif|avif|css|js|mjs|ts|tsx|json|woff2?|map)$/i;

const SKIP_FILE =
  /(^|\/)(package-lock\.json|node_modules\/|\.next\/|_next\/)|\.(png|jpe?g|webp|gif|ico|avif|pdf|woff2?|ttf|otf|mp4|mp3|zip|wasm|svg|vcf|map)$|(^|\/)scripts\/customer-data-allowlist\.json$/i;

export function loadAllowlist(file = ALLOWLIST_PATH) {
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const lower = (list) => new Set((list ?? []).map((value) => String(value).toLowerCase().trim()));
  return {
    phones: new Set((raw.phones ?? []).map((value) => digitsOf(value))),
    emails: lower(raw.emails),
    emailDomains: lower(raw.emailDomains),
    addresses: lower(raw.addresses),
    names: lower(raw.names),
    references: lower(raw.references),
  };
}

function digitsOf(value) {
  let digits = String(value).replace(/\D/g, "");
  // "+44 (0)7700 900123" carries both the country code and the trunk zero: read it as 07700 900123.
  if (digits.startsWith("44")) digits = `0${digits.slice(digits.startsWith("440") ? 3 : 2)}`;
  if (digits.startsWith("353")) digits = `0${digits.slice(digits.startsWith("3530") ? 4 : 3)}`;
  return digits;
}

/** Repeated or counting digits: 07000000000, 07123456789. Nobody's real number. */
function placeholderNumber(digits) {
  return /(\d)\1{5,}/.test(digits) || /0123456|1234567|2345678|9876543/.test(digits);
}

/**
 * Findings in one line of text. Each is { rule, value, hint }.
 * @param {string} line
 * @param {ReturnType<typeof loadAllowlist>} allow
 */
export function scanLine(line, allow) {
  const findings = [];
  const add = (rule, value, hint) => findings.push({ rule, value, hint });

  const phone = (regex, isFictional) => {
    for (const match of line.matchAll(regex)) {
      const digits = digitsOf(match[0]);
      if (allow.phones.has(digits) || placeholderNumber(digits) || isFictional(digits)) continue;
      add("phone", match[0], "Use a made-up number: 07700 900000 to 07700 900999, or 028 9649 6000 to 6999.");
    }
  };
  phone(UK_MOBILE, (digits) => digits.startsWith("07700900"));
  phone(NI_LANDLINE, (digits) => digits.startsWith("0289649" + "6"));
  phone(IE_MOBILE, () => false);

  for (const match of line.matchAll(EMAIL)) {
    const address = match[0].toLowerCase();
    const [local, domain] = [address.slice(0, address.lastIndexOf("@")), address.slice(address.lastIndexOf("@") + 1)];
    if (ASSET_EXTENSION.test(address) || /^\d/.test(domain)) continue;
    // "https://user:pw@host/path" is a web address written with sign-in details, not an email address.
    if (/[a-z][a-z0-9+.-]*:\/\/[^\s/@"'`<>]*$/i.test(line.slice(0, match.index))) continue;
    if (SAFE_EMAIL_DOMAIN.test(domain) || allow.emails.has(address) || allow.emailDomains.has(domain)) continue;
    if (CONSUMER_EMAIL_DOMAIN.test(domain) && FICTIONAL_LOCAL_PART.test(local)) continue;
    if (!CONSUMER_EMAIL_DOMAIN.test(domain) && /^(x|y|a|b|acme|company|bf|else)\.(com|co|co\.uk|con)$/.test(domain)) continue;
    add("email", match[0], "Use an @example.com address.");
  }

  if (UK_POSTCODE.test(line) || EIRCODE.test(line)) {
    for (const match of line.matchAll(HOUSE_AND_STREET)) {
      const street = `${match[1]} ${match[2]}`.replace(/\s+/g, " ").toLowerCase();
      if (FICTIONAL.test(match[2]) || allow.addresses.has(street)) continue;
      add("address", `${match[1]} ${match[2]}`, 'Use a made-up street, for example "12 Example Street", or list a public place in the allowlist.');
    }
  }

  for (const match of line.matchAll(NAME_FIELD)) {
    const name = match[1].trim();
    if (!/\s/.test(name) || !/^[A-Za-z][A-Za-z'’. -]+$/.test(name)) continue;
    if (FICTIONAL.test(name) || allow.names.has(name.toLowerCase())) continue;
    add("name", name, 'Use a made-up customer from scripts/fixtures/fictional-customers.ts, for example "Alex Example".');
  }

  const namedSource = (regex) => {
    for (const match of line.matchAll(regex)) {
      const name = match[1];
      if (NOT_A_CUSTOMER.has(name.toLowerCase()) || FICTIONAL.test(name)) continue;
      if ([...allow.names].some((listed) => listed.split(" ")[0] === name.toLowerCase())) continue;
      add("named source", match[0], "Describe it without the person: \"a customer's chat\", \"a late-night call\". Rebuild the case with a made-up customer.");
    }
  };
  namedSource(SOURCE_PERSON);
  namedSource(PERSON_SAID);
  for (const match of line.matchAll(PARTIAL_NUMBER)) {
    add("partial phone number", match[0], "Leave out any part of a real phone number.");
  }

  for (const match of line.matchAll(BOOKING_REF)) {
    if (match[1].startsWith("0") || allow.references.has(match[0].toLowerCase())) continue;
    add("booking reference", match[0], "Use a made-up reference from MAT-0000 to MAT-0999.");
  }

  for (const match of line.matchAll(PAYMENT_REF)) {
    const value = match[0];
    if (/TEST|FAKE|DEMO|SAMPLE|EXAMPLE/i.test(value) || allow.references.has(value.toLowerCase())) continue;
    if (/^TAA/.test(value) && (value.match(/\d/g) ?? []).length < 2) continue;
    add("payment reference", value, 'Use a made-up reference that contains "TEST", for example TAAATEST001.');
  }

  return findings;
}

/** @returns {{file: string, line: number, rule: string, value: string, hint: string}[]} */
export function scanText(text, file, allow = loadAllowlist()) {
  const out = [];
  text.split("\n").forEach((line, index) => {
    for (const finding of scanLine(line, allow)) out.push({ file, line: index + 1, ...finding });
  });
  return out;
}

/** Added lines of a unified diff, as { file, line, text }. */
export function addedLines(diff) {
  const lines = [];
  let file = "";
  let lineNumber = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      file = raw.slice(4).replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      lineNumber = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      lines.push({ file, line: lineNumber, text: raw.slice(1) });
      lineNumber += 1;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      lineNumber += 1;
    }
  }
  return lines;
}

export function scanDiff(diff, allow = loadAllowlist()) {
  const out = [];
  for (const added of addedLines(diff)) {
    if (!added.file || added.file === "/dev/null" || SKIP_FILE.test(added.file)) continue;
    for (const finding of scanLine(added.text, allow)) out.push({ file: added.file, line: added.line, ...finding });
  }
  return out;
}

/** Part of a value, so a report does not repeat the detail in full. */
export function redact(value) {
  const text = String(value);
  if (text.length <= 6) return `${text.slice(0, 2)}…`;
  return `${text.slice(0, 4)}…${text.slice(-2)}`;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function gitOptional(args) {
  try {
    return git(args).trim();
  } catch {
    return "";
  }
}

/** Findings of `a` that `b` also has (same file, rule, value), keeping `a`'s line numbers. */
export function keepCommon(a, b) {
  const seen = new Set(b.map((finding) => `${finding.file}\u0000${finding.rule}\u0000${finding.value}`));
  return a.filter((finding) => seen.has(`${finding.file}\u0000${finding.rule}\u0000${finding.value}`));
}

function main(argv) {
  const allow = loadAllowlist();
  let findings = [];
  let scope = "";
  if (argv.includes("--staged")) {
    scope = "the staged changes";
    findings = scanDiff(git(["diff", "--cached", "--unified=0", "--no-color", "--no-ext-diff"]), allow);
    // A merge commit: only lines new to BOTH parents are new. What either side brings in was checked
    // when it was committed there, so merging main into an older branch does not re-report main.
    const mergeHead = gitOptional(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    if (mergeHead) {
      const fromOther = scanDiff(git(["diff", "--cached", "--unified=0", "--no-color", "--no-ext-diff", mergeHead]), allow);
      findings = keepCommon(findings, fromOther);
      scope = "the staged merge";
    }
  } else if (argv.includes("--range")) {
    const base = argv[argv.indexOf("--range") + 1] ?? "origin/main";
    try {
      git(["rev-parse", "--verify", "--quiet", base]);
    } catch {
      console.log(`customer-data-guard: ${base} is not available here, so there is nothing to compare with.`);
      return 0;
    }
    scope = `what this branch adds to ${base}`;
    findings = scanDiff(git(["diff", "--unified=0", "--no-color", "--no-ext-diff", `${base}...HEAD`]), allow);
    // --not-on <ref>: of those, report only what <ref> does not already contain (a push that brings an
    // older branch up to date with main carries main's own lines, which were checked on main).
    if (argv.includes("--not-on")) {
      const ref = argv[argv.indexOf("--not-on") + 1];
      if (ref && gitOptional(["rev-parse", "--verify", "--quiet", ref])) {
        const notOnRef = scanDiff(git(["diff", "--unified=0", "--no-color", "--no-ext-diff", `${ref}...HEAD`]), allow);
        findings = keepCommon(findings, notOnRef);
        scope += ` and not already on ${ref}`;
      }
    }
  } else if (argv.includes("--text")) {
    const file = argv[argv.indexOf("--text") + 1];
    scope = file;
    findings = scanText(readFileSync(file, "utf8"), file, allow);
  } else if (argv.includes("--files")) {
    const files = argv.slice(argv.indexOf("--files") + 1).filter((name) => !name.startsWith("--"));
    scope = `${files.length} file(s)`;
    for (const file of files) {
      if (!SKIP_FILE.test(file)) findings.push(...scanText(readFileSync(file, "utf8"), file, allow));
    }
  } else {
    console.error("Usage: customer-data-guard.mjs --staged | --range <base> [--not-on <ref>] | --text <file> | --files <file...>");
    return 2;
  }

  if (!findings.length) {
    console.log(`customer-data-guard: no customer details found in ${scope}.`);
    return 0;
  }
  console.error(`\ncustomer-data-guard: STOPPED. ${findings.length} possible customer detail(s) in ${scope}.\n`);
  for (const finding of findings.slice(0, 60)) {
    console.error(`  ${finding.file}:${finding.line}  ${finding.rule}: ${redact(finding.value)}\n      ${finding.hint}`);
  }
  if (findings.length > 60) console.error(`  ... and ${findings.length - 60} more.`);
  console.error(
    "\nThis repository is public. Replace real details with the made-up customers in\n" +
      "scripts/fixtures/fictional-customers.ts. A public place or one of the business's own details\n" +
      "can be listed in scripts/customer-data-allowlist.json. See AGENTS.md, \"Customer data\".\n",
  );
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
