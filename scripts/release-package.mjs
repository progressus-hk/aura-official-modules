#!/usr/bin/env node
/**
 * Validates, stages, compiles native helpers, packs, and publishes official
 * Aura packages under `packages/`.
 *
 * Usage:
 *   node scripts/release-package.mjs --validate-all
 *   node scripts/release-package.mjs --validate aura.git-worktree
 *   node scripts/release-package.mjs --pack aura.mobile-preview --target darwin-arm64 [--out out/]
 *   node scripts/release-package.mjs --pack-all [--out out/]
 *   node scripts/release-package.mjs --publish aura.git-worktree --target universal [--visibility public] [--registry https://...]
 *   node scripts/release-package.mjs --list-targets aura.mobile-preview
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PACKAGES_DIR = path.join(REPO_ROOT, "packages");

function listPackageIds() {
  return readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function readBuildConfig(pkgDir) {
  const buildPath = path.join(pkgDir, "build.json");
  if (!existsSync(buildPath)) return null;
  return JSON.parse(readFileSync(buildPath, "utf8"));
}

function resolveAuraPkgInvocation() {
  if (process.env.AURA_PKG_BIN) {
    const bin = path.resolve(process.env.AURA_PKG_BIN);
    return bin.endsWith(".js") || bin.endsWith(".mjs")
      ? { cmd: process.execPath, prefixArgs: [bin] }
      : { cmd: bin, prefixArgs: [] };
  }
  const localBin = path.join(REPO_ROOT, "node_modules", ".bin", "aura-pkg");
  if (existsSync(localBin)) {
    return { cmd: localBin, prefixArgs: [] };
  }
  return { cmd: "aura-pkg", prefixArgs: [] };
}

function runCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: "inherit",
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `Command failed with exit ${res.status}: ${cmd} ${args.join(" ")}`,
    );
  }
}

function runAuraPkg(args, cwd = REPO_ROOT) {
  const { cmd, prefixArgs } = resolveAuraPkgInvocation();
  runCommand(cmd, [...prefixArgs, ...args], { cwd });
}

function checkManifestParity(pkgId) {
  const pkgDir = path.join(PACKAGES_DIR, pkgId);
  const pluginPath = path.join(pkgDir, "plugin.json");
  if (!existsSync(pluginPath)) {
    throw new Error(`Missing plugin.json in ${pkgDir}`);
  }
  const plugin = JSON.parse(readFileSync(pluginPath, "utf8"));
  if (plugin.name !== pkgId) {
    throw new Error(
      `Directory "${pkgId}" does not match plugin.json name "${plugin.name}"`,
    );
  }
  const ext = plugin.extensions?.["com.progressushk.aura"];
  const moduleRelDirs = ext?.modules ?? [];
  for (const relDir of moduleRelDirs) {
    const modManifestPath = path.join(pkgDir, relDir, "aura-app.json");
    if (!existsSync(modManifestPath)) {
      throw new Error(`Declared module manifest missing: ${modManifestPath}`);
    }
    const mod = JSON.parse(readFileSync(modManifestPath, "utf8"));
    if (mod.version !== plugin.version) {
      throw new Error(
        `Version mismatch in ${pkgId}: plugin.json is ${plugin.version} but ${relDir}/aura-app.json is ${mod.version}`,
      );
    }
  }
  return { pkgDir, plugin };
}

/**
 * Copies `packages/<pkgId>` into a clean staging folder (omitting `build.json`
 * and any stray binaries), compiles native binaries if `target` is declared in
 * `build.json`, and stamps `permissions.nativeBinaries` SHA-256 hashes into the
 * staged `aura-app.json`.
 */
function stageForTarget(pkgId, target) {
  const { pkgDir, plugin } = checkManifestParity(pkgId);
  const buildCfg = readBuildConfig(pkgDir);
  const nativeSpec = buildCfg?.targets?.[target] ?? null;

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), `aura-mod-${pkgId}-`));
  const stageDir = path.join(tmpRoot, pkgId);

  // Exclude build.json and any pre-existing native output binaries before copying.
  const excludedRelPaths = new Set(["build.json"]);
  if (buildCfg?.targets) {
    for (const spec of Object.values(buildCfg.targets)) {
      for (const bin of spec.binaries ?? []) {
        excludedRelPaths.add(
          path.posix.join("modules", spec.moduleId, bin.output),
        );
      }
    }
  }

  cpSync(pkgDir, stageDir, {
    recursive: true,
    filter: (srcPath) => {
      const rel = path.relative(pkgDir, srcPath).replace(/\\/g, "/");
      if (!rel) return true;
      if (rel === ".DS_Store" || rel.endsWith("/.DS_Store")) return false;
      return !excludedRelPaths.has(rel);
    },
  });

  if (nativeSpec) {
    const modDir = path.join(stageDir, "modules", nativeSpec.moduleId);
    const modManifestPath = path.join(modDir, "aura-app.json");
    const modManifest = JSON.parse(readFileSync(modManifestPath, "utf8"));
    const nativeEntries = [];

    for (const bin of nativeSpec.binaries ?? []) {
      const srcAbs = path.join(modDir, bin.source);
      const outAbs = path.join(modDir, bin.output);
      if (!existsSync(srcAbs)) {
        throw new Error(`Native binary source not found: ${srcAbs}`);
      }
      mkdirSync(path.dirname(outAbs), { recursive: true });
      const [cmd, ...rawArgs] = bin.command;
      const args = rawArgs.map((a) =>
        a.replaceAll("{source}", srcAbs).replaceAll("{output}", outAbs),
      );
      console.log(`[${pkgId}][${target}] Compiling ${bin.source} -> ${bin.output}`);
      runCommand(cmd, args, { cwd: modDir });
      chmodSync(outAbs, 0o755);
      const sha256 = sha256File(outAbs);
      console.log(`[${pkgId}][${target}] Built ${bin.output} (sha256:${sha256})`);
      nativeEntries.push({
        path: bin.output,
        sha256,
        ...(bin.description ? { description: bin.description } : {}),
      });
    }

    modManifest.permissions = {
      ...(modManifest.permissions ?? {}),
      nativeBinaries: nativeEntries,
    };
    writeFileSync(
      modManifestPath,
      `${JSON.stringify(modManifest, null, 2)}\n`,
      "utf8",
    );
  } else if (target !== "universal") {
    throw new Error(
      `Package "${pkgId}" does not define a "${target}" build in build.json`,
    );
  }

  return {
    tmpRoot,
    stageDir,
    version: plugin.version,
    cleanup: () => rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

function validatePackage(pkgId, target = "universal") {
  const staged = stageForTarget(pkgId, target);
  try {
    console.log(`\n=== Validating ${pkgId}@${staged.version} (${target}) ===`);
    runAuraPkg(["validate", staged.stageDir]);
  } finally {
    staged.cleanup();
  }
}

function packPackage(pkgId, target = "universal", outDir = path.join(REPO_ROOT, "out")) {
  mkdirSync(outDir, { recursive: true });
  const staged = stageForTarget(pkgId, target);
  try {
    const outFile = path.join(outDir, `${pkgId}-${staged.version}-${target}.aurapkg`);
    console.log(`\n=== Packing ${pkgId}@${staged.version} (${target}) -> ${outFile} ===`);
    runAuraPkg(["pack", staged.stageDir, "-o", outFile]);
    return outFile;
  } finally {
    staged.cleanup();
  }
}

function publishPackage(pkgId, opts) {
  const target = opts.target ?? "universal";
  const staged = stageForTarget(pkgId, target);
  try {
    console.log(`\n=== Validating ${pkgId}@${staged.version} (${target}) ===`);
    runAuraPkg(["validate", staged.stageDir]);

    const publishArgs = ["publish", staged.stageDir, "--target", target];
    if (opts.visibility) publishArgs.push("--visibility", opts.visibility);
    if (opts.registry) publishArgs.push("--registry", opts.registry);
    if (opts.changelog) publishArgs.push("--changelog", opts.changelog);

    console.log(`\n=== Publishing ${pkgId}@${staged.version} (${target}) ===`);
    runAuraPkg(publishArgs);
  } finally {
    staged.cleanup();
  }
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--validate-all") opts.mode = "validate-all";
    else if (arg === "--pack-all") opts.mode = "pack-all";
    else if (arg === "--validate" && argv[i + 1]) {
      opts.mode = "validate";
      opts.pkg = argv[++i];
    } else if (arg === "--pack" && argv[i + 1]) {
      opts.mode = "pack";
      opts.pkg = argv[++i];
    } else if (arg === "--publish" && argv[i + 1]) {
      opts.mode = "publish";
      opts.pkg = argv[++i];
    } else if (arg === "--list-targets" && argv[i + 1]) {
      opts.mode = "list-targets";
      opts.pkg = argv[++i];
    } else if (arg === "--target" && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg === "--visibility" && argv[i + 1]) {
      opts.visibility = argv[++i];
    } else if (arg === "--registry" && argv[i + 1]) {
      opts.registry = argv[++i];
    } else if (arg === "--changelog" && argv[i + 1]) {
      opts.changelog = argv[++i];
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allPackages = listPackageIds();

  if (opts.mode === "validate-all") {
    for (const pkgId of allPackages) {
      validatePackage(pkgId, "universal");
    }
    console.log(`\nValidated ${allPackages.length} official packages cleanly.`);
    return;
  }

  if (opts.mode === "pack-all") {
    for (const pkgId of allPackages) {
      packPackage(pkgId, "universal", opts.out);
    }
    return;
  }

  if (opts.mode === "list-targets") {
    if (!opts.pkg || !allPackages.includes(opts.pkg)) {
      throw new Error(`Unknown package: ${opts.pkg}`);
    }
    const buildCfg = readBuildConfig(path.join(PACKAGES_DIR, opts.pkg));
    const nativeTargets = Object.keys(buildCfg?.targets ?? {});
    console.log(JSON.stringify(["universal", ...nativeTargets]));
    return;
  }

  if (!opts.pkg || !allPackages.includes(opts.pkg)) {
    console.error(
      `Usage: node scripts/release-package.mjs (--validate-all | --pack-all | --validate <pkg> | --pack <pkg> | --publish <pkg> | --list-targets <pkg>)`,
    );
    console.error(`Available packages: ${allPackages.join(", ")}`);
    process.exit(1);
  }

  if (opts.mode === "validate") {
    validatePackage(opts.pkg, opts.target ?? "universal");
  } else if (opts.mode === "pack") {
    packPackage(opts.pkg, opts.target ?? "universal", opts.out);
  } else if (opts.mode === "publish") {
    publishPackage(opts.pkg, opts);
  }
}

main();
