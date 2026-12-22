/**
 * Keeps automated tests away from production (owner, 22 Dec 2026). Loaded with `node --require` by
 * scripts/run-checks.mjs, scripts/ci/test-shell.sh (every test workflow) and `npm run test:safe`.
 * It acts only in processes that run a file from scripts/, so installs and builds are untouched.
 *
 *  1. Refuses to start if a production credential is in the environment.
 *  2. Refuses every connection that is not to this machine. A test that swaps in its own fetch never gets here.
 *  3. Fails the test afterwards, even if the test swallowed the error: a real call in a test is a bug.
 *  4. Starts Chrome with outside addresses switched off, so a request a browser test forgot to mock goes nowhere.
 *
 * Rules and how to fix a failure: docs/testing-safety.md
 */
"use strict";
const path = require("node:path");
const LIST = require("./live-systems.json");

// Any copy of the project: one workflow runs main's checks with this branch's tools.
const entry = path.resolve(process.argv[1] || "").split(path.sep).join("/");
const inScripts = /^(.*)\/(scripts\/.+)$/.exec(entry);
if (inScripts && !entry.includes("/node_modules/") && !global.__testSafetyGuard) {
  global.__testSafetyGuard = true;
  install();
}

function install() {
  const who = inScripts[2];
  const liveRead = process.env.TEST_SAFETY_LIVE_READ === "1";

  // 1. Production credentials. Only names are printed, never values.
  const invented = (v) => /^(test|mock|fake|dummy|isolated|example)/i.test(v) || /^(sk|rk|pk)_test_/.test(v);
  const found = Object.entries(process.env)
    .filter(([name, value]) => value && ((LIST.credentials.includes(name) && !invented(value)) || /\b[srp]k_live_[A-Za-z0-9]{12,}/.test(value)))
    .map(([name]) => name);
  if (found.length) {
    process.stderr.write(`TEST SAFETY: ${who} was not run. Production credentials are present: ${found.join(", ")}. Tests must use invented or test-mode values (docs/testing-safety.md).\n`);
    process.exit(78);
  }
  delete process.env.NODE_USE_ENV_PROXY; // a proxy on this machine would hide the real destination

  // 2 and 3. Connections.
  const attempts = new Set();
  // Build steps that ask the live site a question and already carry on without an answer. Still blocked
  // like everything else; the block just does not fail the build.
  const hasFallback = LIST.buildStepsWithFallback.includes(who);
  const local = (h) => !h || /^(localhost|.*\.localhost|127(\.\d+){3}|\[?::1\]?|\[?::ffff:127(\.\d+){3}\]?|0\.0\.0\.0|\[?::\]?)$/i.test(h);
  // Reserved names that cannot belong to anyone: harmless, but still not contacted.
  const reserved = (h) => /(^|\.)(test|invalid|example|example\.(com|org|net))$/i.test(h);
  const refuse = (what, host) => {
    if (!reserved(host)) attempts.add(what);
    return Object.assign(new Error(`TEST SAFETY: blocked ${what}. Automated tests never contact outside services; mock this call.`), { code: "ETESTSAFETY" });
  };
  const readable = (host) => liveRead && LIST.liveReadOnly.hosts.includes(host);

  const net = require("node:net");
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = first && typeof first === "object" ? first : { path: typeof first === "string" && Number.isNaN(Number(first)) ? first : undefined, host: typeof args[1] === "string" ? args[1] : undefined };
    const host = options.path ? "" : String(options.host || options.hostname || "");
    if (local(host) || readable(options.servername || host)) return connect.apply(this, args);
    const error = refuse(`a connection to ${host}`, host);
    process.nextTick(() => this.destroy(error));
    return this;
  };

  if (typeof globalThis.fetch === "function") {
    const realFetch = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      let url;
      try {
        url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      } catch {
        return realFetch.call(this, input, init);
      }
      if (/^(data|blob):$/.test(url.protocol) || local(url.hostname)) return realFetch.call(this, input, init);
      const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
      if (readable(url.hostname) && (method === "GET" || method === "HEAD" || (method === "POST" && LIST.liveReadOnly.posts.includes(url.hostname + url.pathname)))) {
        return realFetch.call(this, input, init);
      }
      return Promise.reject(refuse(`${method} ${url.origin}${url.pathname}`, url.hostname));
    };
  }

  // 4. Chrome started by Playwright from this process.
  const cp = require("node:child_process");
  const spawn = cp.spawn;
  cp.spawn = function (command, args, ...rest) {
    if (/(^|[\\/])(chrome|chromium|google-chrome[\w-]*|chrome-headless-shell|headless_shell)(\.exe)?$/i.test(String(command)) && Array.isArray(args)) {
      args = ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE *.localhost , EXCLUDE 127.0.0.1 , EXCLUDE [::1]", ...args];
    }
    return spawn.call(this, command, args, ...rest);
  };
  require("node:module").syncBuiltinESMExports();

  process.on("exit", (code) => {
    if (!attempts.size) return;
    process.stderr.write(`\nTEST SAFETY: ${who} tried to reach outside services. Nothing was sent. Mock these calls (docs/testing-safety.md):\n${[...attempts].map((a) => `  - ${a}`).join("\n")}\n`);
    if (!code && !hasFallback) process.exitCode = 1;
  });
}
