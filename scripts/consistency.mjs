// Checks what no compiler sees: rules and cases belong together, versions agree, and links lead somewhere.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const text = (path) => readFileSync(join(root, path), "utf8");
const problems = [];

const boundaries = readdirSync(join(root, "standard"))
  .filter((name) => name.endsWith(".md") && name !== "README.md")
  .map((name) => name.replace(".md", ""));
let count = 0;
for (const boundary of boundaries) {
  const rules = [...text(`standard/${boundary}.md`).matchAll(/^### (\S+) /gm)].map(([, rule]) => rule);
  const cases = Object.values(JSON.parse(text(`standard/${boundary}.json`))).flat();
  count += cases.length;
  for (const rule of rules) {
    if (!rule.startsWith(`${boundary}.`)) problems.push(`${rule} is not a rule of ${boundary}`);
    if (!cases.some((one) => one.rule === rule)) problems.push(`${rule} has no case`);
  }
  for (const { id, rule, says } of cases) {
    if (!rules.includes(rule)) problems.push(`the case ${id} proves ${rule}, which does not exist`);
    if (!says) problems.push(`the case ${id} does not say what it proves`);
    if (cases.filter((one) => one.id === id).length > 1) problems.push(`two cases are called ${id}`);
  }
}

const packageIn = (path) => {
  const [, tag, version] = text(path).match(/download\/v([^/]+)\/okisdev-foundation-(.+)\.tgz/) ?? [];
  return { [`${path}, the tag`]: tag, [`${path}, the package`]: version };
};
const versions = {
  "rust/Cargo.toml": text("rust/Cargo.toml").match(/^version = "(.+)"$/m)?.[1],
  "typescript/package.json": JSON.parse(text("typescript/package.json")).version,
  "CHANGELOG.md": text("CHANGELOG.md").match(process.env.TAG ? /^## (\S+)$/m : /^## (?!Unreleased$)(\S+)$/m)?.[1],
  "README.md": text("README.md").match(/tag = "v([^"]+)"/)?.[1],
  "README.md, swift": text("README.md").match(/exact: "([^"]+)"/)?.[1],
  "README.md, swiftlint": text("README.md").match(/foundation\/v([^/]+)\/swift\/swiftlint\.yml/)?.[1],
  ...Object.fromEntries(
    [...text("README.md").matchAll(/(\w+\.yml)@<commit> # v(\S+)/g)].map(([, name, version]) => [
      `README.md, ${name}`,
      version,
    ]),
  ),
  ...packageIn("README.md"),
  ...packageIn("typescript/examples/phone/package.json"),
  ...(process.env.TAG ? { "the tag": process.env.TAG.replace(/^v/, "") } : {}),
};
if (new Set(Object.values(versions)).size !== 1) problems.push(`versions differ: ${JSON.stringify(versions)}`);

const documents = ["", "standard", "rust", "typescript"].flatMap((folder) =>
  readdirSync(join(root, folder))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(folder, name)),
);
for (const document of documents) {
  for (const [, link] of text(document).matchAll(/\]\(([^)#]+)[^)]*\)/g)) {
    if (/^https?:/.test(link)) continue;
    const target = join(root, dirname(document), link);
    if (!existsSync(target)) problems.push(`${document} links to ${relative(root, target)}, which does not exist`);
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`${boundaries.length} boundaries, ${count} cases, version ${versions["rust/Cargo.toml"]}`);
