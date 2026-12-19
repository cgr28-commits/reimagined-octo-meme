/**
 * The customer data guard (scripts/customer-data-guard.mjs): what it stops, what it lets through,
 * and that it is wired in. Every "real-looking" value below is assembled from pieces at run time,
 * so this file itself holds nothing that looks like a person's details. They are arbitrary strings,
 * not anyone's.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

async function main() {
const root = process.cwd();
const guardPath = path.join(root, "scripts/customer-data-guard.mjs");
const { scanLine, scanText, scanDiff, addedLines, loadAllowlist, redact } = (await import(guardPath)) as {
  scanLine: (line: string, allow: unknown) => { rule: string; value: string }[];
  scanText: (text: string, file: string, allow?: unknown) => { rule: string; value: string; line: number }[];
  scanDiff: (diff: string, allow?: unknown) => { file: string; line: number; rule: string; value: string }[];
  addedLines: (diff: string) => { file: string; line: number; text: string }[];
  loadAllowlist: () => unknown;
  redact: (value: string) => string;
};
const allow = loadAllowlist();
const rules = (line: string) => scanLine(line, allow).map((finding) => finding.rule);
const join = (...parts: string[]) => parts.join("");
let passed = 0;
function check(name: string, run: () => void) {
  run();
  passed += 1;
  console.log(`OK  ${name}`);
}

// Arbitrary, assembled values that have the shape of real details.
const mobile = join("07", "4", "58 ", "216", " 9", "03");
const mobileIntl = join("+44 7", "458 ", "216 ", "903");
const whatsappId = join("4474", "5821", "6903");
const landline = join("028 ", "90", "31 ", "42", "57");
const irishMobile = join("08", "7 ", "245 ", "6", "193");
const personalEmail = join("pat", ".mc", "example-person", "@", "gm", "ail.com").replace("example-person", "keown");
const street = join("51 ", "Rav", "enhill", " Rd");
const postcode = join("BT", "23 ", "6N", "W");
const fullName = join("Pat", " Mc", "Keown");
const bookingRef = join("MAT", "-", "48", "17");
const paymentRef = join("TAA", "A6", "PZ", "MB", "A7");

check("phone numbers that are not plainly fictional are stopped", () => {
  for (const value of [mobile, mobileIntl, whatsappId, landline, irishMobile, join("+44 (0)", mobile.slice(1))]) {
    assert.deepEqual(rules(`customerMobile: "${value}"`), ["phone"], value.slice(0, 5));
  }
});

check("fictional and business phone numbers pass", () => {
  for (const value of ["07700 900123", "+44 7700 900456", "+44 (0)7700 900123", "447700900101", "07549 815538", "028 9602 2952", "0333 057 0487", "07000000000", "07123456789", join("028 9649 ", "6123")]) {
    assert.deepEqual(rules(`mobile: "${value}"`), [], value);
  }
});

check("personal email addresses are stopped; example, business and placeholder ones pass", () => {
  assert.deepEqual(rules(`customerEmail: "${personalEmail}"`), ["email"]);
  assert.deepEqual(rules(`from: "Pat <${personalEmail}>"`), ["email"]);
  for (const value of ["alex.example@example.com", "bookings@myairporttaxini.co.uk", "x@gmail.com", "a.b@outlook.com", "jane.doe@gmail.com", "test.user@hotmail.co.uk", "noreply@github.com", "a@b.com"]) {
    assert.deepEqual(rules(`email: "${value}"`), [], value);
  }
  assert.deepEqual(rules('src="/images/logo@2x.png"'), []);
  // A web address written with sign-in details is not an email address; one carried in a query still is.
  assert.deepEqual(rules('const bad = "https://user:pw@g.page/r/abc/review";'), []);
  assert.deepEqual(rules(`fetch("https://example.com/find?email=${personalEmail}")`), ["email"]);
  assert.deepEqual(rules(`href="mailto:${personalEmail}"`), ["email"]);
  assert.deepEqual(rules('import x from "@types/node"'), []);
});

check("a house number and street beside a postcode is stopped unless it is fictional or a listed public place", () => {
  assert.deepEqual(rules(`pickupLabel: "${street}, Ballygowan, Newtownards ${postcode}, UK"`), ["address"]);
  assert.deepEqual(rules(`"12 Example Street, Lisburn BT28 1AA"`), []);
  assert.deepEqual(rules(`"4 Sample Avenue, Bangor BT20 3AA"`), []);
  assert.deepEqual(rules(`"Belfast International Airport, Airport Rd, Aldergrove BT29 4AB"`), []);
  assert.deepEqual(rules(`"Belfast City Hall, 10 Donegall Square, Belfast BT1 5GS"`), []);
  assert.deepEqual(rules(`"Lisburn BT28"`), []);
});

check("customer name fields must hold a made-up name", () => {
  assert.deepEqual(rules(`customerName: "${fullName}",`), ["name"]);
  assert.deepEqual(rules(`"customerName":"${fullName}"`), ["name"]);
  for (const value of ["Alex Example", "Robin Sample", "Jamie Demo", "Test Customer", "Sam"]) {
    assert.deepEqual(rules(`customerName: "${value}",`), [], value);
  }
});

check("booking and payment references must be made up", () => {
  assert.deepEqual(rules(`reference: "${bookingRef}"`), ["booking reference"]);
  assert.deepEqual(rules(`reference: "MAT-0123"`), []);
  assert.deepEqual(rules(`reference: "MAT-261208-AB12"`), []);
  assert.deepEqual(rules(`paymentReference: "${paymentRef}"`), ["payment reference"]);
  assert.deepEqual(rules(`paymentReference: "TAAATEST001"`), []);
  assert.deepEqual(rules(`paymentReference: "PAY-CASEY-B"`), []);
});

check("a real person named as the source of a test or fix is stopped; owners, companies and made-up people pass", () => {
  const person = join("Ber", "nad", "ette");
  for (const line of [
    `// ${person}'s chat, 3 Dec: asked for a pickup "now"`,
    `From ${person}'s WhatsApp messages on 5 Dec`,
    `${person} (26 Nov) wrote "Trying to get a quote"`,
    `Fixes the 09:00 call (caller ${"end"}ing ${join("48", "21")})`,
  ]) assert.ok(rules(line).some((rule) => rule === "named source" || rule === "partial phone number"), line);
  for (const line of [
    "Owner's journeys kept in the ledger",
    "Google's review link",
    "Today's bookings",
    "A customer's chat, rebuilt with made-up details",
    "Robin's chat (fictional)",
    "Translink's journey planner",
  ]) assert.deepEqual(rules(line).filter((rule) => rule === "named source" || rule === "partial phone number"), [], line);
});

check("a merge only reports lines new to both sides, and --not-on skips what main already has", () => {
  const os = require("node:os") as typeof import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-merge-"));
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const guard = (...args: string[]) => {
    try {
      execFileSync("node", ["scripts/customer-data-guard.mjs", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.copyFileSync(guardPath, path.join(dir, "scripts/customer-data-guard.mjs"));
  fs.copyFileSync(path.join(root, "scripts/customer-data-allowlist.json"), path.join(dir, "scripts/customer-data-allowlist.json"));
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "guard@example.com");
  sh("config", "user.name", "Guard Test");
  fs.writeFileSync(path.join(dir, "a.txt"), "start\n");
  sh("add", "-A");
  sh("commit", "-q", "-m", "start");
  sh("checkout", "-q", "-b", "older");
  fs.writeFileSync(path.join(dir, "b.txt"), "branch work\n");
  sh("add", "b.txt");
  sh("commit", "-q", "-m", "branch work");
  sh("checkout", "-q", "main");
  // A line main already carries (it was checked, or allowed, when it reached main).
  fs.writeFileSync(path.join(dir, "a.txt"), `start\ncall ${mobile}\n`);
  sh("commit", "-q", "-am", "main line");
  sh("checkout", "-q", "older");
  try { sh("merge", "--no-commit", "--no-ff", "main"); } catch { /* stops before committing */ }
  assert.equal(guard("--staged"), 0, "merging main into an older branch does not re-report main's lines");
  sh("commit", "-q", "-m", "merge main");
  assert.equal(guard("--range", "HEAD~1", "--not-on", "main"), 0, "a push that only brings main in reports nothing");
  assert.equal(guard("--range", "HEAD~1"), 1, "without --not-on the old behaviour still stops it (main itself keeps it)");
  fs.writeFileSync(path.join(dir, "b.txt"), `branch work\nring ${mobile}\n`);
  sh("commit", "-q", "-am", "new detail on the branch");
  assert.equal(guard("--range", "HEAD~1", "--not-on", "main"), 1, "a detail new to the branch is still stopped");
  fs.rmSync(dir, { recursive: true, force: true });
});

check("only added lines of a change are read, with their file and line number", () => {
  const diff = [
    "diff --git a/scripts/a.ts b/scripts/a.ts",
    "--- a/scripts/a.ts",
    "+++ b/scripts/a.ts",
    "@@ -10,2 +10,3 @@",
    ` const kept = "${mobile}";`,
    `-const removed = "${mobile}";`,
    `+const added = "${mobile}";`,
    `+const fine = "07700 900111";`,
    "diff --git a/scripts/customer-data-allowlist.json b/scripts/customer-data-allowlist.json",
    "+++ b/scripts/customer-data-allowlist.json",
    "@@ -1,0 +2,1 @@",
    `+"${mobile}"`,
    "diff --git a/package-lock.json b/package-lock.json",
    "+++ b/package-lock.json",
    "@@ -1,0 +2,1 @@",
    `+"${personalEmail}"`,
  ].join("\n");
  assert.equal(addedLines(diff).length, 4);
  const findings = scanDiff(diff, allow);
  assert.equal(findings.length, 1);
  assert.deepEqual([findings[0]!.file, findings[0]!.line, findings[0]!.rule], ["scripts/a.ts", 11, "phone"]);
});

check("reports never repeat a detail in full", () => {
  assert.ok(!redact(mobile).includes(mobile.slice(4)));
  assert.ok(redact(personalEmail).length < personalEmail.length / 2);
});

check("the fictional customers pass the guard", () => {
  const file = "scripts/fixtures/fictional-customers.ts";
  assert.deepEqual(scanText(fs.readFileSync(path.join(root, file), "utf8"), file, allow), []);
});

check("text for GitHub can be checked from a file, and a finding stops with a non-zero exit", () => {
  const tmp = path.join(root, ".customer-data-guard-selftest.tmp");
  try {
    fs.writeFileSync(tmp, `Regression for the booking of ${fullName}.\ncustomerName: "${fullName}"\nCall ${mobile}\n`);
    let failed = false;
    try {
      execFileSync("node", [guardPath, "--text", tmp], { stdio: "pipe" });
    } catch (error) {
      failed = true;
      const stderr = String((error as { stderr?: Buffer }).stderr ?? "");
      assert.match(stderr, /STOPPED/);
      assert.ok(!stderr.includes(mobile), "the report must not print the number in full");
    }
    assert.ok(failed, "the guard must exit non-zero");
    fs.writeFileSync(tmp, "All good: Alex Example, 07700 900101, alex.example@example.com.\n");
    execFileSync("node", [guardPath, "--text", tmp], { stdio: "pipe" });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

check("the guard is wired in: hooks, install script, CI backstop and agent rules", () => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
  assert.match(read(".githooks/pre-commit"), /customer-data-guard\.mjs --staged/);
  assert.match(read(".githooks/pre-push"), /customer-data-guard\.mjs --range origin\/main/);
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts.prepare, "node scripts/install-git-hooks.mjs");
  assert.match(pkg.scripts["guard:customer-data"]!, /customer-data-guard\.mjs --range origin\/main/);
  assert.match(read(".github/workflows/customer-data-guard.yml"), /fetch-depth: 0[\s\S]*customer-data-guard\.mjs --range/);
  const agents = read("AGENTS.md");
  assert.match(agents, /## Customer data \(owner instruction, 19 Dec 2026/);
  assert.match(agents, /All testing uses fictional customer information/);
  assert.match(agents, /Do not rewrite shared Git history/);  const workflow = fs.readFileSync(path.join(root, ".github/workflows/customer-data-guard.yml"), "utf8");
  for (const trigger of ["pull_request:", "push:", "issues:", "issue_comment:", "pull_request_review:", "pull_request_review_comment:"]) {
    assert.match(workflow, new RegExp(`^  ${trigger}`, "m"), `workflow runs on ${trigger}`);
  }
  assert.match(workflow, /--text "\$RUNNER_TEMP\/text\.md"/, "pull request, issue and comment text is checked");
  assert.doesNotMatch(workflow, /run:[^\n]*\$\{\{ github\.event\.(comment|issue|review|pull_request)\.(body|title)/, "text reaches the shell only through env");
});

check("scripts that call the live Worker from CI do not print records", () => {
  const resend = fs.readFileSync(path.join(root, "scripts/resend-latest-paid-confirmation.mjs"), "utf8");
  assert.doesNotMatch(resend, /JSON\.stringify\((listBody|resendBody)/);
  assert.doesNotMatch(resend, /console\.log\([^)]*customerEmail\b(?!Sent)/);
  for (const name of fs.readdirSync(path.join(root, ".github/workflows"))) {
    const workflow = fs.readFileSync(path.join(root, ".github/workflows", name), "utf8");
    assert.doesNotMatch(workflow, /body=\$\(head -c \d+ \/tmp\/pb\.json\)/, name);
  }
});

check("this branch adds no customer details (when main is available to compare with)", () => {
  let diff = "";
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", "origin/main"], { stdio: "pipe" });
    diff = execFileSync("git", ["diff", "--unified=0", "--no-color", "--no-ext-diff", "origin/main...HEAD"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  } catch {
    console.log("    (origin/main is not available in this checkout; the pull request workflow covers this)");
    return;
  }
  const findings = scanDiff(diff, allow);
  assert.deepEqual(findings.map((finding) => `${finding.file}:${finding.line} ${finding.rule}`), []);
});

console.log(`\n${passed} customer data guard checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
