// Runs standard/ci.json against the commands and workflows with local substitutes for services and devices.
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const yaml = (path) =>
  JSON.parse(execFileSync("yq", ["-o=json", "explode(.)", path], { cwd: root, encoding: "utf8" }));
const check = yaml(".github/workflows/check.yml");
const release = yaml(".github/workflows/release.yml");
const step = (workflow, job, id) => {
  const found = workflow.jobs[job].steps.find((one) => one.id === id || one.name === id);
  if (!found?.run) throw new Error(`the job ${job} has no script called ${id}`);
  return found.run;
};
const snippets = [...read("README.md").matchAll(/^(?:```(\w+)\n)(.*?)^```$/gms)].map(
  ([, language, text]) => ({ language, text }),
);
const example = snippets.find(({ language }) => language === "yaml")?.text;
const lint = snippets.find(({ language, text }) => language === "sh" && text.includes("zizmor"))?.text;
if (!example || !lint) throw new Error("README.md shows the workflow of an app, and how to lint it");

const jq = execFileSync("which", ["jq"], { encoding: "utf8" }).trim();
const temporary = mkdtempSync(join(tmpdir(), "foundation-ci-"));
let folders = 0;
/** An empty place whose tools answer from `world` and change it. */
function place(world) {
  const home = join(temporary, String(folders++));
  const bin = join(home, "bin");
  const work = join(home, "work");
  for (const folder of [bin, work, join(home, "temp")]) mkdirSync(folder, { recursive: true });
  const install = (name, script) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const tools = world.devices ? ["xcrun"] : ["gh", "npm", "sleep", ...(world.mise ? ["mise"] : [])];
  for (const name of tools)
    install(name, `exec "${process.execPath}" "${join(root, "scripts/ci-world.mjs")}" ${name} "$@"`);
  const path = join(home, "world.json");
  const save = () => writeFileSync(path, JSON.stringify(world));
  save();
  const environment = {
    HOME: home,
    PATH: [bin, world.mise === false ? "/usr/bin:/bin" : process.env.PATH].join(delimiter),
    WORLD: path,
  };
  return {
    environment,
    work,
    install,
    world: () => JSON.parse(readFileSync(path, "utf8")),
    change(edit) {
      edit(Object.assign(world, this.world()));
      save();
    },
    async run(script, env = {}, folder = work) {
      const output = join(home, "output");
      writeFileSync(output, "");
      const { code, text } = await new Promise((resolve) => {
        const options = {
          cwd: folder,
          env: {
            ...environment,
            JQ: jq,
            RUNNER_TEMP: join(home, "temp"),
            GITHUB_OUTPUT: output,
            GITHUB_PATH: join(home, "path"),
            GITHUB_ENV: join(home, "env"),
            GITHUB_STEP_SUMMARY: join(home, "summary"),
            GITHUB_REPOSITORY: "someone/app",
            GITHUB_SERVER_URL: "https://github.com",
            GH_REPO: "someone/app",
            MAIN: "main",
            ...env,
          },
        };
        execFile(
          "bash",
          ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
          options,
          (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, text: stdout + stderr }),
        );
      });
      const outputs = {};
      for (const [, name, long, short] of readFileSync(output, "utf8").matchAll(
        /^([\w-]+)(?:<<END\n(.*?)\nEND|=([^\n]*))$/gms,
      ))
        outputs[name] = long ?? short;
      const file = (name) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8") : "");
      return {
        passes: code === 0,
        text,
        outputs,
        summary: file("summary"),
        path: file("path"),
        env: file("env"),
      };
    },
  };
}

function put(folder, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
  }
  execFileSync("git", ["init", "--quiet"], { cwd: folder });
  execFileSync("git", ["add", "--all"], { cwd: folder });
}

const runners = {
  async environment({ pool, target, repeat = 1, fault, contender }) {
    const id = (number) => `00000000-0000-0000-0000-${String(number).padStart(12, "0")}`;
    const devices = pool.map((state, index) => ({
      udid: id(index + 1),
      name: state === "reserved" ? "reserved" : state === "other" ? "iPad" : "iPhone",
      deviceTypeIdentifier: state === "other" ? "tablet" : "phone",
      state: { off: "Shutdown", starting: "Booting" }[state] ?? "Booted",
      isAvailable: state !== "unavailable",
    }));
    const here = place({ devices, starts: 0, fault });
    const codes = [];
    const used = [];
    let waited = false;
    let measured = 0;
    let terminated = false;
    let stops;
    const run = (wanted, hold, seconds, release) => {
      let action = hold ? "read -r done" : "true";
      if (fault === "command" && !codes.length) action = "exit 7";
      if (fault === "hang" && hold) {
        action = `trap 'wait' TERM
          python3 -I -c 'import signal
signal.alarm(10)
signal.signal(signal.SIGTERM, lambda *_: print("terminated", flush=True))
signal.pause()' &
          wait`;
      }
      const command = `echo "using $PHONE"; ${action}`;
      const child = spawn("python3", ["-I", join(root, "scripts/simulator.py"), seconds, "sh", "-c", command], {
        cwd: release ? dirname(here.work) : here.work,
        env: {
          ...here.environment,
          PHONE: typeof wanted === "number" ? id(wanted) : (wanted ?? ""),
        },
        timeout: 20000,
      });
      let output = "";
      const { promise: ready, resolve: entered } = Promise.withResolvers();
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("\n")) entered();
      });
      let log = "";
      child.stderr.on("data", (chunk) => {
        log += chunk;
        if (!waited && log.includes("Waiting for")) {
          waited = true;
          if (fault !== "wait") release?.();
        }
      });
      const result = new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => {
          entered();
          const device = devices.findIndex(({ udid }) => output.includes(`using ${udid}`));
          if (device !== -1) used.push(device + 1);
          if (/starts=\d+ wait=\S+ ready=\S+ run=\S+ child_cpu=\S+/.test(log)) measured++;
          if (output.includes("terminated")) terminated = true;
          if ((code && device === -1) || code === 124) stops = log;
          resolve(code);
        });
      });
      return { child, ready, result };
    };
    if (contender) {
      const first = run(1, true, 12);
      await first.ready;
      const release = () => {
        if (!first.child.stdin.writableEnded) first.child.stdin.end("done\n");
      };
      const second = run(contender, false, fault === "wait" ? 2 : 10, release);
      const status = await second.result;
      release();
      codes.push(await first.result, status);
    } else {
      for (let n = 0; n < repeat; n++) {
        const cancel = n === 0 && fault === "cancel";
        const hang = n === 0 && fault === "hang";
        const attempt = run(target, cancel || hang, hang || (n === 0 && fault === "stall") ? 2 : 10);
        if (cancel) {
          await attempt.ready;
          attempt.child.kill("SIGINT");
        }
        codes.push(await attempt.result);
      }
    }
    return {
      codes,
      passed: codes.every((code) => code === 0),
      used: used.sort((a, b) => a - b),
      waited,
      starts: here.world().starts,
      measured: measured === codes.length,
      terminated,
      stops,
    };
  },

  async part({
    part,
    files,
    proven,
    changes = {},
    changedPart = {},
    on = "pull",
    cached = false,
    fresh = false,
    silent = false,
    windows = false,
    list,
    machines = check.on.workflow_call.inputs.machines.default,
  }) {
    const here = place({ artifacts: [], caches: [] });
    const decide = (one, main = false, proving = false) =>
      here.run(step(check, "first", "decide"), {
        PARTS: list ?? JSON.stringify([one]),
        FRESH: String(fresh),
        MACHINES: proving ? check.on.workflow_call.inputs.machines.default : machines,
        GITHUB_REF: main ? "refs/heads/main" : "refs/pull/1/merge",
      });
    put(here.work, files);
    if (proven) {
      const { outputs } = await decide(part, false, true);
      here.change((world) => {
        world.artifacts.push({
          name: outputs.proof,
          expired: proven.expired ?? false,
          workflow_run: { id: 7, repository_id: 1, head_repository_id: proven.stranger ? 2 : 1 },
        });
        if (cached) world.caches.push({ key: outputs.cache, ref: "refs/heads/main" });
      });
    }
    put(here.work, changes);
    here.change((world) => (world.silent = silent));
    if (windows) here.install("jq", `"${jq}" "$@" | awk '{ printf "%s\\r\\n", $0 }'`);
    const { passes, text, outputs } = await decide({ ...part, ...changedPart }, on === "main");
    return passes ? { runs: outputs.left !== "[]", prepares: outputs.prepare === "true" } : { stops: text };
  },

  /** In every job that runs a command of the app, with everything that the job shows to it. */
  async command({ run }) {
    const results = [
      [check, "first"],
      [check, "then"],
      [release, "build"],
      [release, "verify"],
    ].map(async ([workflow, job]) => {
      const { steps, env } = workflow.jobs[job];
      const shown = { ...workflow.env, ...env, ...steps.find((one) => one.name === "The command").env };
      return (await place({}).run(step(workflow, job, "The command"), { ...shown, RUN: run })).passes;
    });
    const different = new Set(await Promise.all(results));
    return { passes: different.size === 1 ? [...different][0] : "in some jobs only" };
  },

  async tools({ machine }) {
    const here = place({ mise: machine === "with mise" });
    const { passes, outputs, path, env } = await here.run(step(check, "first", "tools"));
    if (!passes) return { passes };
    return outputs.missing
      ? { brings: "nothing" }
      : { brings: "mise", installs: here.world().installed, path: path.trim(), env: env.trim() };
  },

  async runs({ of = "check", first, second }) {
    const {
      group,
      queue,
      "cancel-in-progress": cancel = false,
    } = { check: check.concurrency, promote: release.jobs.promote.concurrency }[of];
    const value = (github) =>
      group.replace(/\$\{\{(.+?)\}\}/g, (_, expression) =>
        new Function("github", `return ${expression}`)(github),
      );
    const same = value({ workflow: "app", ...first }) === value({ workflow: "app", ...second });
    return { ends: same && cancel, waits: same && !cancel && queue === "max" };
  },

  /** A result that takes no machine counts as passed, so the condition of the job is a part of the judgement. */
  async result({ first, left, then, wanted = [], fresh = false }) {
    const needs = {
      first: { result: first, outputs: {} },
      left: {
        result: left ?? "skipped",
        outputs: left ? { parts: JSON.stringify(wanted.slice(0, then ? undefined : 0)) } : {},
      },
      then: { result: then ?? "skipped", outputs: {} },
    };
    const inputs = { then: JSON.stringify(wanted), fresh };
    const runs = new Function("needs", "inputs", "always", `return ${check.jobs.result.if}`)(needs, inputs, () => true);
    if (!runs) return { runs, passes: true };
    const { passes } = await place({}).run(step(check, "result", "verdict"), {
      NEEDS: JSON.stringify(needs),
      THEN: inputs.then,
    });
    return { runs, passes };
  },

  async times({ jobs }) {
    const { passes, summary } = await place({ jobs }).run(step(check, "result", "times"), {
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "1",
    });
    return passes ? { rows: summary.trim().split("\n").slice(2) } : { passes };
  },

  async workflow({ workflow }) {
    const { work, run } = place({});
    put(work, { ".github/workflows/app.yml": JSON.stringify(workflow) });
    const { passes, text } = await run(lint, { NO_COLOR: "1" });
    return passes ? {} : { problem: text };
  },

  async release({
    tag = "v1.0.0",
    standing = "behind",
    parts,
    npm,
    assets,
    latest,
    lost,
    corrupt,
    unreachable,
    slow = 0,
    minutes = 10,
    verify = "true",
    changelog = true,
    draft = false,
    moved = false,
    away = false,
    verifyParts = '[{ "run": "true", "runner": "linux" }]',
    machines = release.on.workflow_call.inputs.machines.default,
  }) {
    const built = parts.map((files) =>
      Object.fromEntries(
        Object.entries(files).map(([name, content]) => [
          name,
          typeof content === "string" ? Buffer.from(content) : tarball(content),
        ]),
      ),
    );
    const bytes = (name, content) =>
      (content === "same" ? built.find((files) => files[name])[name] : Buffer.from(content)).toString(
        "base64",
      );
    const registry = Object.fromEntries(
      Object.entries(npm ?? {}).map(([name, { tags, versions = {} }]) => [
        name,
        {
          tags,
          versions: Object.fromEntries(
            Object.entries(versions).map(([version, content]) => [version, bytes(`${name}.tgz`, content)]),
          ),
        },
      ]),
    );
    const there = assets && {
      assets: Object.fromEntries(
        Object.entries(assets).map(([name, content]) => [name, bytes(name, content)]),
      ),
      prerelease: !draft,
      draft,
    };
    const text = "# Changelog\n\n## 1.0.0\n\n- first\n\n## 0.9.0\n\n- old\n";
    const here = place({
      standing,
      commit: "c0ffee",
      away: away === true,
      npm: registry,
      release: there,
      latest,
      lost,
      corrupt,
      unreachable,
      slow,
      writes: [],
      changelog: changelog && text,
    });
    const env = { COMMIT: "c0ffee", TAG: tag, NPM: String(npm !== undefined), MINUTES: String(minutes) };
    Object.assign(env, {
      BUILD: '[{ "run": "make dist", "runner": "linux" }]',
      VERIFY: verifyParts,
      MACHINES: machines,
    });
    let at;
    const next = async (name, job, id, more, folder) => {
      if (at) return { outputs: {} };
      const result = await here.run(step(release, job, id), { ...env, ...more }, folder);
      if (!result.passes) at = { stops: name, says: result.text };
      return result;
    };
    const { outputs: allowed } = await next("build", "build", "version");
    env.VERSION = allowed.version;
    if (moved) here.change((world) => (world.commit = "decade"));
    const machine = (name) => {
      const folder = join(here.work, name);
      mkdirSync(folder);
      return folder;
    };
    const publisher = machine("publisher");
    built.forEach((files, index) => {
      // This is how actions/download-artifact does it: only several artifacts get a folder each.
      const dist = join(publisher, "parts", built.length === 1 ? "" : `dist-${index}`);
      mkdirSync(dist, { recursive: true });
      for (const [name, content] of Object.entries(files)) writeFileSync(join(dist, name), content);
    });
    const { outputs: published } = await next("publish", "publish", "publish", {}, publisher);
    const verifier = machine("verifier");
    await next("verify", "verify", "fetch", { SUMS: published.sums, PACKAGES: published.packages }, verifier);
    await next("verify", "verify", "The command", { RUN: verify }, join(verifier, at ? "" : "dist"));
    if (away === "at the end") here.change((world) => (world.away = true));
    await next("promote", "promote", "promote", { PACKAGES: published.packages });
    const { npm: packages, latest: now, writes, release: shown } = here.world();
    return {
      ...at,
      latest: now ?? null,
      writes,
      notes: shown?.notes,
      tags: Object.fromEntries(Object.entries(packages).map(([name, { tags }]) => [name, tags])),
    };
  },
};

function tarball(manifest) {
  const folder = mkdtempSync(join(temporary, "package-"));
  mkdirSync(join(folder, "package"));
  writeFileSync(join(folder, "package/package.json"), JSON.stringify(manifest));
  return execFileSync("tar", ["-cf", "-", "package/package.json"], { cwd: folder });
}

/** What someone reads only has to contain what is expected. Everything else is the same, and nobody complains unexpectedly. */
const READ = ["env", "notes", "problem", "says", "stops"];
function matches(expected, found) {
  const complaints = ["problem", "stops"].filter((field) => found[field] !== undefined);
  return (
    complaints.every((field) => field in expected) &&
    Object.entries(expected).every(([field, value]) =>
      READ.includes(field) ? found[field]?.includes(value) : isDeepStrictEqual(value, found[field]),
    )
  );
}

const problems = [];
const cases = Object.entries(JSON.parse(read("standard/ci.json"))).flatMap(([group, list]) =>
  list.map((one) => ({ group, one })),
);
const queue = cases.values();
async function worker() {
  for (const { group, one } of queue) {
    const { id, rule: _, says, expect, ...situation } = one;
    if (!runners[group]) throw new Error(`nothing runs the group ${group}`);
    const known = new Set();
    const found = await runners[group](
      new Proxy(situation, { get: (target, field) => (known.add(field), target[field]) }),
    );
    for (const field of Object.keys(situation))
      if (!known.has(field)) throw new Error(`${group} does not know the field ${field}`);
    if (!matches(expect, found))
      problems.push(
        `${id}: ${says}\n  expected ${JSON.stringify(expect)}\n  found    ${JSON.stringify(found)}`,
      );
  }
}

try {
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, worker));

  // The shared workflows and the example in README.md pass the lint that README.md recommends.
  const own = place({});
  put(own.work, {
    ".github/workflows/check.yml": read(".github/workflows/check.yml"),
    ".github/workflows/release.yml": read(".github/workflows/release.yml"),
    ".github/workflows/foundation.yml": read(".github/workflows/foundation.yml"),
    ".github/actionlint.yaml": read(".github/actionlint.yaml"),
    ".github/zizmor.yml": read(".github/zizmor.yml"),
    ".github/workflows/ci.yml": example.replaceAll(
      /okisdev\/foundation(\/\.github\/workflows\/\w+\.yml)@.*$/gm,
      ".$1",
    ),
  });
  const { passes, text } = await own.run(lint, { NO_COLOR: "1" });
  if (!passes) problems.push(text);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`ci: ${cases.length} cases`);
