#!/usr/bin/env node
// Typecheck and test everything our patches touch, in parallel, and report only what is new.
//
//   node fork-infra/verify.mjs [--only <name>[,<name>]]
//
// known-red.txt lists the failures upstream or our patches cause by design (README, Absorption
// checklist). A failure outside it is run once more on its own, since load alone can fail a
// timing test; what fails again fails the run. A listed failure that passes is named, so the
// list shrinks. Full output: /tmp/t3-verify/<name>.log. Exit 1 on anything new.
import { spawn } from "node:child_process";
import * as FS from "node:fs";
import * as Path from "node:path";
import { stripVTControlCharacters } from "node:util";

const ROOT = Path.resolve(import.meta.dirname, "..");
const OUT = "/tmp/t3-verify";
const VP = Path.join(ROOT, "node_modules/.bin/vp");
const TSGO = Path.join(ROOT, "node_modules/.bin/effect-tsgo");
// Measured on the MBP (18 cores): more shards or workers are slower, and starve timing tests.
const SERVER_SHARDS = 5;
const WORKERS = "--maxWorkers=4";

const TYPES = [
  "apps/server", "apps/web", "apps/desktop", "packages/shared", "packages/contracts",
  "packages/client-runtime", "packages/issue-tracker-plane", "packages/source-control-core",
  "packages/source-control-github", "packages/provider-core", "packages/provider-pi",
];
const SERVER = ["src/provider", "src/auth", "src/issue", "src/mcp", "src/persistence",
  "src/orchestration-v2/Adapters", "src/telemetry", "src/usage", "src/wrapped"];
const WEB = ["src/components/usage", "src/components/sidebar", "src/components/Sidebar",
  "src/components/ChatMarkdown", "src/components/issue", "src/components/fork"];

const vitest = (name, dir, ...args) => ({ name, dir, args: [...args, WORKERS], kind: "test" });
// As upstream's own test tasks run these packages; without it gt-i18n has no setup and tests fail.
const ROOT_CONFIG = ["--config", "../../vite.config.ts", "--dir", "."];
const jobs = [
  ...TYPES.map((dir) => ({ name: `types:${dir}`, dir, kind: "types" })),
  // Longest first. Upstream turns file parallelism off for the server, whose tests share too much
  // within one process, and splits them into shards in CI; separate processes do the same here.
  // The timeout is upstream's 120 s cut to 30 s: the slowest test needs a few seconds, and two
  // known reds always wait it out.
  ...Array.from({ length: SERVER_SHARDS }, (_, i) =>
    vitest(`server-${i + 1}`, "apps/server", ...SERVER, `--shard=${i + 1}/${SERVER_SHARDS}`, "--testTimeout=30000")),
  vitest("web-browser", "apps/web", "--project", "browser", ...WEB),
  vitest("client-runtime", "packages/client-runtime"),
  vitest("web-unit", "apps/web", "--project", "unit", ...WEB, "src/components/settings", "src/markdown"),
  vitest("shared", "packages/shared", ...ROOT_CONFIG),
  vitest("contracts", "packages/contracts", ...ROOT_CONFIG),
  vitest("issue-tracker-plane", "packages/issue-tracker-plane", ...ROOT_CONFIG),
  vitest("source-control-core", "packages/source-control-core", ...ROOT_CONFIG),
  vitest("source-control-github", "packages/source-control-github", ...ROOT_CONFIG, "src/server/GitHubIssueTracker.test.ts"),
  vitest("provider-core", "packages/provider-core", ...ROOT_CONFIG),
];

const only = process.argv[2] === "--only" ? process.argv[3].split(",") : undefined;
const selected = jobs.filter((job) => !only || only.some((name) => job.name.startsWith(name)));
if (selected.length === 0) {
  console.error(`nothing matches --only; names: ${jobs.map((job) => job.name).join(" ")}`);
  process.exit(2);
}

// `<package dir>\t<test name>` or `types\t<file>\t<code>`
const known = new Set(
  FS.readFileSync(Path.join(ROOT, "fork-infra/known-red.txt"), "utf8")
    .split("\n").map((line) => line.trimEnd()).filter((line) => line && !line.startsWith("#")),
);

const run = (command, args, cwd, log) =>
  new Promise((resolve) => {
    const out = FS.openSync(log, "w");
    const child = spawn(command, args, { cwd, stdio: ["ignore", out, out] });
    child.on("error", (error) => { FS.writeSync(out, String(error)); });
    child.on("close", (code) => { FS.closeSync(out); resolve(code ?? 1); });
  });

/** @returns {{ count: number, statuses: Map<string, string[]>, failed: {key: string, file?: string}[], ran: Set<string> }} */
const runTests = async (job, name = job.name) => {
  const json = `${OUT}/${name}.json`;
  FS.rmSync(json, { force: true });
  const code = await run(VP, ["test", "run", ...job.args, "--reporter=default", "--reporter=json", `--outputFile.json=${json}`],
    Path.join(ROOT, job.dir), `${OUT}/${name}.log`);
  const result = { count: 0, statuses: new Map(), failed: [], ran: new Set() };
  if (!FS.existsSync(json)) {
    result.failed.push({ key: `${job.dir}\t(no result: ${name} exited ${code}; see its log)` });
    return result;
  }
  const report = JSON.parse(FS.readFileSync(json, "utf8"));
  for (const file of report.testResults) {
    const failures = file.assertionResults.filter((test) => test.status === "failed");
    for (const test of file.assertionResults) {
      result.ran.add(`${job.dir}\t${test.fullName}`);
      if (test.status === "passed") result.count++;
      // Parameterized cases can share one name, so a name has every status its cases had.
      const id = `${job.dir}\t${test.fullName}\t${file.name}`;
      result.statuses.set(id, [...(result.statuses.get(id) ?? []), test.status]);
    }
    for (const test of failures) result.failed.push({ key: `${job.dir}\t${test.fullName}`, file: file.name });
    // A file that does not load has no tests to report.
    if (file.status === "failed" && failures.length === 0) {
      result.failed.push({ key: `${job.dir}\t(file) ${Path.relative(Path.join(ROOT, job.dir), file.name)}`, file: file.name });
    }
  }
  // An error outside any test fails the run, but the JSON leaves it out: only the console summary
  // ("Errors  1 error") has it, and a known red beside it would hide the exit code.
  const log = stripVTControlCharacters(FS.readFileSync(`${OUT}/${name}.log`, "utf8"));
  if (/^\s*Errors\s+\d+ errors?$/m.test(log) || (code !== 0 && result.failed.length === 0)) {
    result.failed.push({ key: `${job.dir}\t(run) ${name} had errors outside its tests; see its log` });
  }
  if (result.ran.size === 0) result.failed.push({ key: `${job.dir}\t(run) ${name} ran no tests` });
  return result;
};

const runTypes = async (job) => {
  const log = `${OUT}/${job.name.replaceAll(/[:/]/g, "-")}.log`;
  const code = await run(TSGO, ["tsrs", "--noEmit"], Path.join(ROOT, job.dir), log);
  const failed = [];
  for (const [, file, tsCode] of FS.readFileSync(log, "utf8").matchAll(/^(\S+?)\(\d+,\d+\): error (TS\d+)/gm)) {
    failed.push({ key: `types\t${Path.relative(ROOT, Path.resolve(ROOT, job.dir, file))}\t${tsCode}` });
  }
  if (code !== 0 && failed.length === 0) failed.push({ key: `types\t${job.dir}\texited ${code}; see ${log}` });
  return { count: 0, statuses: new Map(), failed, ran: new Set() };
};

FS.mkdirSync(OUT, { recursive: true });
const startedAt = Date.now();
const seconds = (from) => `${Math.round((Date.now() - from) / 1000)}s`;
// The server shards run beside one lane for everything else, which takes about as long.
const isServer = (job) => job.name.startsWith("server-");
const results = [];
const lane = async (queue, width) => {
  await Promise.all(Array.from({ length: width }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const from = Date.now();
      const result = await (job.kind === "types" ? runTypes(job) : runTests(job));
      results.push({ job, result, took: seconds(from) });
    }
  }));
};
await Promise.all([
  lane(selected.filter(isServer), SERVER_SHARDS),
  lane(selected.filter((job) => !isServer(job)), 1),
]);
results.sort((a, b) => selected.indexOf(a.job) - selected.indexOf(b.job));

const seenRed = new Set();
const ran = new Set();
const fresh = [];
for (const { job, result, took } of results) {
  for (const name of result.ran) ran.add(name);
  const unknown = result.failed.filter(({ key }) => !known.has(key));
  for (const { key } of result.failed) seenRed.add(key);
  fresh.push(...unknown.map((failure) => ({ ...failure, job })));
  const counts = job.kind === "types" ? "" : ` ${result.count} passed,`;
  console.log(`${unknown.length === 0 ? "ok  " : "NEW "} ${job.name}:${counts} ${result.failed.length - unknown.length} known red, ${unknown.length} new (${took})`);
}

// Several packages see the same type error.
const confirmed = [...new Map(fresh.filter((f) => !f.file).map((f) => [f.key, f])).values()];
const retry = Map.groupBy(fresh.filter((failure) => failure.file), (failure) => failure.file);
for (const [file, failures] of retry) {
  const { job } = failures[0];
  const project = job.args.indexOf("--project");
  const config = job.args.includes("--config") ? ROOT_CONFIG : [];
  const again = await runTests(
    { ...job, args: [...config, ...(project < 0 ? [] : job.args.slice(project, project + 2)), file] }, `retry-${Path.basename(file)}`);
  // Flaky means this very test ran again and every case under its name passed.
  for (const failure of failures) {
    if (again.statuses.get(`${failure.key}\t${file}`)?.every((status) => status === "passed")) {
      console.log(`FLAKY passed on its own: ${failure.key.replaceAll("\t", " > ")}`);
    } else confirmed.push(failure);
  }
  const reported = new Set(failures.map(({ key }) => key));
  confirmed.push(...again.failed.filter(({ key }) => !known.has(key) && !reported.has(key)));
}

for (const key of known) {
  const checked = key.startsWith("types\t") ? !only : ran.has(key);
  if (checked && !seenRed.has(key)) console.log(`FIXED drop from known-red.txt: ${key.replaceAll("\t", " > ")}`);
}
for (const { key, file } of confirmed) {
  console.log(`FAIL ${key.replaceAll("\t", " > ")}${file ? `\n     ${Path.relative(ROOT, file)}` : ""}`);
}
const passed = results.reduce((sum, { result }) => sum + result.count, 0);
console.log(`== ${confirmed.length === 0 ? "VERIFY OK" : `VERIFY FAILED: ${confirmed.length} new`} — ${passed} passed, ${[...seenRed].filter((key) => known.has(key)).length} known red, ${seconds(startedAt)}`);
process.exit(confirmed.length === 0 ? 0 : 1);
