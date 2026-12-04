// Writes the published version of this package into the compiled version modules.
//
// src/version.ts holds a placeholder because the build runs before the release tooling
// sets the package.json version. `prepack` runs this script after that bump and before
// npm builds the tarball, so the tarball carries the real version in both dist/esm and
// dist/cjs. A package.json version of 0.0.0 (a local build) leaves the placeholder.
//
// Usage: node stamp-version.mjs [--package <package.json>] [--dist <dist dir>]
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLACEHOLDER = "0.0.0-dev";
const here = path.dirname(fileURLToPath(import.meta.url));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : path.resolve(process.argv[index + 1] ?? "");
}

const packageFile = option("--package", path.resolve(here, "..", "package.json"));
const distDir = option("--dist", path.resolve(here, "..", "dist"));

const { version } = JSON.parse(readFileSync(packageFile, "utf8"));
if (typeof version !== "string" || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`stamp-version: ${packageFile} has no valid semver version (${JSON.stringify(version)}).`);
  process.exit(1);
}

const targets = ["esm", "cjs"].map((dir) => path.join(distDir, dir, "version.js"));
const contents = targets.map((file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    console.error(`stamp-version: ${file} is missing. Run the build before packing.`);
    process.exit(1);
  }
});

if (version === "0.0.0") {
  console.log(`stamp-version: package version is 0.0.0, leaving the ${PLACEHOLDER} placeholder in place.`);
  process.exit(0);
}

// Only the `VERSION = "..."` assignment is read and rewritten, never a comment that mentions
// the placeholder. A file already stamped with this version is left as it is, so running the
// script again (a second `npm pack`, or `npm pack` followed by `npm publish`) succeeds.
const ASSIGNMENT = /(\bVERSION\s*=\s*)(["'])([^"'\n]*)\2/g;

const stamped = targets.map((file, index) => {
  const matches = [...contents[index].matchAll(ASSIGNMENT)];
  const found = matches.length === 1 ? matches[0][3] : undefined;
  if (found === version) return undefined;
  if (found !== PLACEHOLDER) {
    const detail = matches.length === 1 ? `holds ${JSON.stringify(found)}` : `has ${matches.length} VERSION assignments`;
    console.error(
      `stamp-version: ${file} ${detail}, not the ${PLACEHOLDER} placeholder or ${version}. Rebuild before packing.`
    );
    process.exit(1);
  }
  return contents[index].replace(ASSIGNMENT, (_, prefix, quote) => `${prefix}${quote}${version}${quote}`);
});

stamped.forEach((content, index) => {
  if (content !== undefined) writeFileSync(targets[index], content);
});
const written = stamped.filter((content) => content !== undefined).length;
console.log(
  written === 0
    ? `stamp-version: ${targets.length} files already carry ${version}.`
    : `stamp-version: stamped ${version} into ${written} files.`
);
