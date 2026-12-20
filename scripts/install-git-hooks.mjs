#!/usr/bin/env node
/**
 * Points git at the hooks in .githooks (the customer data guard runs before every commit and
 * push). Runs from "npm install" through the "prepare" script and by hand with
 * "npm run guard:install". It never fails an install: outside a git checkout, or on a build
 * server, it does nothing.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

try {
  if (existsSync(".git") && existsSync(".githooks") && !process.env.CI && !process.env.VERCEL) {
    execFileSync("git", ["config", "core.hooksPath", ".githooks"], { stdio: "ignore" });
    console.log("git hooks: customer data guard installed (.githooks).");
  }
} catch {
  // A missing git binary or a read-only checkout must not break an install.
}
