// Packs plugins into zips, publishes each as a GitHub release and lists it in
// marketplace.json, which SalBot reads as its plugin catalog.
//
//   pnpm release meta insights
//   pnpm release --dry-run meta    (packs only, prints where the zip is)
//
// A version is published once: bump `version` in plugin.json and package.json first.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { build } from "esbuild";
import { zipSync } from "fflate";

const repo = "SalBot-Labs/plugins";
const root = join(import.meta.dirname, "..");
const marketplace = join(root, "marketplace.json");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Every file under `path`, keyed by its path inside the zip. */
function collect(path, base, files) {
  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path)) collect(join(path, name), base, files);
  } else {
    files[relative(base, path).split(sep).join("/")] = readFileSync(path);
  }
}

async function pack(folder) {
  const manifest = readJson(join(folder, "plugin.json"));
  const npm = readJson(join(folder, "package.json"));
  if (manifest.version !== npm.version) {
    throw new Error(`${folder}: plugin.json and package.json disagree on version`);
  }

  // One file with its dependencies, so the plugin needs only Node.
  const out = mkdtempSync(join(tmpdir(), "salbot-plugin-"));
  await build({
    entryPoints: [join(folder, "src", "cli.ts")],
    outfile: join(out, "cli.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      // The entry's own #! line stays first.
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    logLevel: "warning",
  });

  const files = {};
  for (const entry of npm.files) {
    if (entry !== "dist") collect(join(folder, entry), folder, files);
  }
  files["dist/cli.js"] = readFileSync(join(out, "cli.js"));
  const { scripts, dependencies, devDependencies, exports, packageManager, ...published } = npm;
  files["package.json"] = Buffer.from(JSON.stringify(published, null, 2) + "\n");

  // A fixed time keeps the zip the same for the same files.
  const mtime = new Date("2026-01-01T00:00:00Z");
  const zip = zipSync(
    Object.fromEntries(Object.entries(files).map(([name, data]) => [name, [data, { mtime }]])),
    { level: 9 },
  );
  return { manifest, zip };
}

const dryRun = process.argv.includes("--dry-run");
const names = process.argv.slice(2).filter((a) => a !== "--dry-run");
if (names.length === 0) {
  console.error("Usage: pnpm release <plugin folder>...");
  process.exit(1);
}

const entries = readJson(marketplace);
for (const name of names) {
  const { manifest, zip } = await pack(join(root, "plugins", name));
  const entry = entries.find((e) => e.id === manifest.name);
  if (!entry) throw new Error(`${manifest.name} is not in marketplace.json`);

  const tag = `${manifest.name}@${manifest.version}`;
  const asset = `${manifest.name}-${manifest.version}.zip`;
  const file = join(mkdtempSync(join(tmpdir(), "salbot-plugin-")), asset);
  writeFileSync(file, zip);
  if (dryRun) {
    console.log(`${tag}: ${file}`);
    continue;
  }
  execFileSync(
    "gh",
    ["release", "create", tag, file, "-R", repo, "--title", tag, "--notes", manifest.description ?? ""],
    { stdio: "inherit" },
  );

  Object.assign(entry, {
    description: manifest.description,
    version: manifest.version,
    url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${asset}`,
    sha256: createHash("sha256").update(zip).digest("hex"),
  });
  writeFileSync(marketplace, JSON.stringify(entries, null, 2) + "\n");
  console.log(`${tag}: published`);
}
