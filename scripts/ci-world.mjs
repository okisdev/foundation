// The tools of scripts/ci.mjs answer from the file WORLD and write down what changed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";

const [program, ...args] = process.argv.slice(2);
const world = JSON.parse(readFileSync(process.env.WORLD, "utf8"));
const save = () => writeFileSync(process.env.WORLD, JSON.stringify(world));
const wrote = (what) => {
  world.writes.push(what);
  save();
};
const leave = (code, text = "", reason = "") => {
  writeSync(1, text);
  writeSync(2, reason);
  process.exit(code);
};
const missing = JSON.stringify({ message: "Not Found" });
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const flag = (name) => args.find((one) => one.startsWith(`${name}=`))?.slice(name.length + 1);
const answer = (value) => {
  const filter = option("--jq");
  const text = JSON.stringify(value);
  leave(0, filter ? execFileSync(process.env.JQ, ["-r", filter], { input: text, encoding: "utf8" }) : text);
};
const digest = (algorithm, bytes, as) => createHash(algorithm).update(bytes).digest(as);
const bytesOf = (content) => Buffer.from(content, "base64");

const gh = {
  api() {
    if (world.silent) leave(1);
    const path = args.find((one) => one.startsWith("repos/"));
    const fields = Object.fromEntries(
      args.flatMap((one, at) => (one === "-f" ? [args[at + 1].split(/=(.*)/s).slice(0, 2)] : [])),
    );
    if (path.endsWith("/actions/caches"))
      answer({
        actions_caches: world.caches.filter(
          ({ key, ref }) => key.startsWith(fields.key) && ref === fields.ref,
        ),
      });
    if (path.endsWith("/actions/artifacts"))
      answer({ artifacts: world.artifacts.filter(({ name }) => name === fields.name) });
    if (path.includes("/commits/refs/tags/")) answer({ sha: world.commit });
    if (path.endsWith(`/compare/main...${world.commit}`)) answer({ status: world.standing });
    if (path.endsWith("/releases/latest")) {
      if (world.away) leave(1, "", "gh: Bad Gateway (HTTP 502)");
      if (!world.latest) leave(1, missing, "gh: Not Found (HTTP 404)");
      answer({ tag_name: world.latest });
    }
    if (path.includes("/jobs")) answer({ jobs: world.jobs });
    if (path.includes("/contents/CHANGELOG.md")) leave(world.changelog ? 0 : 1, world.changelog || missing);
    throw new Error(`no such path: ${path}`);
  },
  release() {
    const [, verb, tag] = args;
    const flags = args.findIndex((one) => one.startsWith("--"));
    const files = args.slice(3, flags === -1 ? undefined : flags);
    const attach = () => {
      for (const file of files) world.release.assets[basename(file)] = readFileSync(file).toString("base64");
    };
    if (world.away) leave(1, "", "HTTP 502: Bad Gateway");
    if (verb === "create") {
      world.release = {
        assets: {},
        prerelease: args.includes("--prerelease"),
        notes: option("--notes-file") ? readFileSync(option("--notes-file"), "utf8").trim() : "generated",
      };
      attach();
      if (!world.release.prerelease) world.latest = tag;
      return wrote("release");
    }
    if (!world.release) leave(1, "", "release not found");
    if (verb === "view") {
      const assets = Object.entries(world.release.assets).map(([name, content]) => ({
        name,
        digest: `sha256:${digest("sha256", bytesOf(content), "hex")}`,
      }));
      answer({ assets, isDraft: world.release.draft ?? false });
    }
    if (verb === "upload") {
      attach();
      return wrote(`release files ${files.map((file) => basename(file)).join(" ")}`);
    }
    if (verb === "download") {
      mkdirSync(option("--dir"), { recursive: true });
      for (const [name, content] of Object.entries(world.release.assets))
        writeFileSync(join(option("--dir"), name), world.corrupt === "release" ? "other" : bytesOf(content));
      return;
    }
    if (verb === "edit") {
      if (args.includes("--prerelease")) world.release.prerelease = true;
      if (flag("--prerelease") === "false") world.release.prerelease = false;
      if (flag("--draft") === "false") {
        world.release.draft = false;
        wrote("draft");
      }
      if (!world.release.prerelease && flag("--latest") !== "false" && world.latest !== tag) {
        world.latest = tag;
        wrote(`latest ${tag}`);
      }
      return save();
    }
    throw new Error(`no such command: gh ${args.join(" ")}`);
  },
};

const npm = {
  view() {
    if (world.unreachable) leave(1, JSON.stringify({ error: { code: "ETIMEDOUT" } }));
    const [, name, version] = args[1].match(/^(@?[^@]+)(?:@(.+))?$/);
    const found = world.npm[name];
    if (!found || (version && !found.versions[version]))
      leave(1, JSON.stringify({ error: { code: "E404" } }));
    leave(
      0,
      JSON.stringify(
        args[2] === "dist-tags"
          ? found.tags
          : `sha512-${digest("sha512", bytesOf(found.versions[version]), "base64")}`,
      ),
    );
  },
  publish() {
    const bytes = readFileSync(args[1]);
    const { name, version } = JSON.parse(
      execFileSync("tar", ["-xOf", args[1], "package/package.json"], { encoding: "utf8" }),
    );
    const found = (world.npm[name] ??= { versions: {}, tags: { latest: version } });
    if (found.versions[version]) {
      wrote(`npm refused ${name}@${version}`);
      leave(1);
    }
    found.versions[version] = bytes.toString("base64");
    found.tags[option("--tag")] = version;
    wrote(`npm ${name}@${version}`);
    if (option("--access")) wrote(`npm access ${name}`);
    if (world.lost) leave(1);
  },
  pack() {
    if (world.slow > 0) {
      world.slow -= 1;
      save();
      leave(1);
    }
    const [, name, version] = args.at(-1).match(/^(@?[^@]+)@(.+)$/);
    const content = world.npm[name]?.versions[version];
    if (!content) leave(1);
    writeFileSync(
      join(option("--pack-destination"), `${name.replace("@", "").replace("/", "-")}-${version}.tgz`),
      world.corrupt === "npm" ? "other" : bytesOf(content),
    );
  },
  "dist-tag"() {
    const [, name, version] = args[2].match(/^(@?[^@]+)@(.+)$/);
    if (world.npm[name].tags[args[3]] === version) return;
    world.npm[name].tags[args[3]] = version;
    wrote(`npm ${args[3]} ${name}@${version}`);
  },
};

const mise = {
  trust: () => {},
  install() {
    world.installed = true;
    save();
  },
  env() {
    leave(
      0,
      args.includes("--paths")
        ? "/app/bin\n/tools/node/bin\n"
        : JSON.stringify({ PATH: "/app/bin", APP_MODE: "check" }),
    );
  },
};

const xcrun = {
  simctl() {
    const [, action, target, flag] = args;
    if (action === "list") {
      const identifier = "runtime";
      leave(0, JSON.stringify({
        devicetypes: [{ identifier: "phone", name: "iPhone", productFamily: "iPhone" }],
        runtimes: [{ identifier, platform: "iOS", isAvailable: true }],
        devices: { [identifier]: world.devices },
      }));
    }
    const device = world.devices.find(({ udid }) => udid === target);
    if (action !== "bootstatus" || !device || flag !== "-b") throw new Error("Unexpected device operation");
    if (device.state === "Shutdown") {
      world.starts++;
      if (world.fault === "start") {
        world.fault = null;
        save();
        leave(1, "", "Start failed");
      }
      if (world.fault === "stall") {
        world.fault = null;
        device.state = "Booting";
        save();
        return process.stdin.resume();
      }
    }
    device.state = world.fault === "restart" ? "Shutdown" : "Booted";
    world.fault = null;
    save();
  },
};

if (program !== "sleep") {
  const command = { gh, npm, mise, xcrun }[program][args[0]];
  if (!command) throw new Error(`no such command: ${program} ${args.join(" ")}`);
  command();
}
