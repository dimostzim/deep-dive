// Puts the PDF tools of poppler (pdftoppm, pdfinfo, pdftotext) and the libraries they load into the packaged macOS
// app for Apple Silicon. They come from conda-forge's packages for osx-arm64, which are built for macOS 11 and find
// their libraries relative to their own folder; each package is pinned by name and SHA-256 and kept in a download cache.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { PDF_TOOLS } from "../src/server/pdf-tools.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const DOWNLOAD_CACHE_FOLDER = path.join(repoRoot, "node_modules", ".cache", "deep-dive-pdf-tools");
const TEMPLATE_FOLDER = path.join(repoRoot, "assets", "packaging", "mac", "pdf-tools");
const CONDA_FORGE_URL = "https://conda.anaconda.org/conda-forge/osx-arm64";

interface CondaPackage {
  name: string;
  version: string;
  build: string;
  sha256: string;
}

/** The poppler package, whose version docs/technical-notes.md and the app's SOURCES.txt name. */
export const POPPLER_PACKAGE: CondaPackage = { name: "poppler", version: "26.12.0", build: "h7828424_2", sha256: "4a2b1ceb9ab571a9971dba910c3b9db68c292602ca1ef2d83064b6528cbeca74" };

/** Every package that holds one of the PDF tools or a library that they load, with its digest in conda-forge's index. */
const PDF_TOOLS_PACKAGES: CondaPackage[] = [
  POPPLER_PACKAGE,
  { name: "fontconfig", version: "2.18.4", build: "he47a414_0", sha256: "4c2f527e28e0e43d3963f4c702ec386cd29b7b3bbe9d48e9cf125ed0e4ebaf28" },
  { name: "graphite2", version: "1.3.15", build: "h784d473_1", sha256: "471f34a187fdb4f2df33e26f2e471b16c239a5b277903f643d9c3a8c9a9f44ec" },
  { name: "icu", version: "79.1", build: "py311h7f96da7_0", sha256: "45c4961b3bdf4e95b9f37f69fe9531449789a3737dc4006b8e582747c6c2dc09" },
  { name: "krb5", version: "1.22.3", build: "h323d0d9_1", sha256: "67eec56b024309563612451744ad500b896a22d2d0cb46d9c8030b416887180b" },
  { name: "lcms2", version: "2.20", build: "hce41798_0", sha256: "a5474fb5eea0d8d7219c29362df161327f09f02cb32f11c5ab4fa7460fe7b356" },
  { name: "lerc", version: "4.3.0", build: "h0699d0c_0", sha256: "93b1189cf3e47b93fe613dc08213cf22b892650097e8df77519e50f9301e9f62" },
  { name: "libbrotlicommon", version: "1.2.1", build: "h1dcdb26_1", sha256: "21eb0f62d75c11e4d85b2502eae8978f6f5f918121ac114bb62fb23ed627fcfe" },
  { name: "libbrotlidec", version: "1.2.1", build: "h5295a6a_1", sha256: "52c76b52f9dabe3ef66f146f2abf5c9a42fc119b74885eae7fde269d5194baa6" },
  { name: "libcurl", version: "8.24.0", build: "h287a035_0", sha256: "ecd93e272ac8dc2284e106b2fa1bc6050fc535495c8f834c93dba8f8648d578d" },
  { name: "libcxx", version: "23.1.7", build: "hc645fd0_0", sha256: "16f8f5fff8f2c67b46309dff79388bcb0967790dca51204cf4e862bad80e0964" },
  { name: "libdeflate", version: "1.27", build: "h62135d0_0", sha256: "96b9591cd389d24bc448c7f11fdf6f9bc5e373ebd3fa39f4d2e6c11b1764caae" },
  { name: "libexpat", version: "2.11.0", build: "h367fcd6_0", sha256: "d65a925b2a1c9356d37ee9417ff6e03bf31b91dfb0c3dc519ca5948488b17305" },
  { name: "libfreetype6", version: "2.15.0", build: "h2127bc0_0", sha256: "82fbb17f3b115c71a1e8261de6a97c6f83a4f025872ff98446deaa15ec7d3e8e" },
  { name: "libglib", version: "2.90.2", build: "h082bad5_0", sha256: "e918788d1516bc0c7d8c967e3994c5c1eb5e0735b46005cd3d027307837af3cc" },
  { name: "libharfbuzz", version: "15.2.0", build: "h8b06bb6_1", sha256: "627ab132fdaaf885d89e92b50bc71249ad2c352980e5438a9d4d2760c6d05e5b" },
  { name: "libiconv", version: "1.18", build: "he4c29f2_3", sha256: "689a14968267f2f97c07112fca5636e7d756036b9aee969911267c20bd3eea1f" },
  { name: "libintl", version: "1.0", build: "hae62183_1", sha256: "50cd23514846dd057c5d3d4f38e29a7948909e51b3b53b99fe4b8a541971edb0" },
  { name: "libjpeg-turbo", version: "3.2.1", build: "hb001647_0", sha256: "957469c69b3b9c9e6ae48dc1267c5c9dfe0db9e1aefa5fa9abf9798224aa23c9" },
  { name: "liblzma", version: "5.8.5", build: "hd9a3630_0", sha256: "f56c8d1f6e7ec1bc37642a5c9d00f161320130f0f496d9a552d8b4d3a548d601" },
  { name: "libnghttp2", version: "1.71.0", build: "h94f6461_1", sha256: "41392350f44d56dbc20b605db5d505454fe44cb02a1ee6548cb9cb085deecdab" },
  { name: "libpng", version: "1.6.59", build: "hf5e6511_0", sha256: "4de4dc4cb7432c328c1eaf4f7cc9c6b48c073eab1e9c6723d4533e6d57e7d595" },
  { name: "libpsl", version: "0.23.1", build: "h08d577c_2", sha256: "abbf2067e931cebbedf5440f188f127a71a709d8f01834b23e1c46eff09759cc" },
  { name: "libsqlite", version: "3.55.0", build: "he18a9e5_0", sha256: "060e8003d4f7ecf22b05e520114f7bcb8492a5faacd6c11a47efe28d0e37a4d4" },
  { name: "libssh2", version: "1.11.1", build: "h71ff832_3", sha256: "d37311538f4a81faeb8c39ca10d15f63c8100dbc9f2fc8d558235187f9e14252" },
  { name: "libtiff", version: "4.7.2", build: "h9c541d4_4", sha256: "9a4d62063cfec8834a794975c6c03e322fba69003ae2d64daf85cc219b7796cb" },
  { name: "libwebp-base", version: "1.6.0", build: "h202fb40_1", sha256: "0ff54650d470c7e54cbeffdd53a8c063e055a7bcf784388c0385ce5c4741b0f4" },
  { name: "libzlib", version: "1.3.2", build: "hd9a3630_4", sha256: "0e4f1c06ab6a229b88e87ae0bb0359303cd6ee0d61e26bdeb93fd63e4c321d6e" },
  { name: "nspr", version: "4.41", build: "hfdc29e8_0", sha256: "c0799616992c70813b9a863ebb62b83813c263e5f45377f6eeae67e9521b173d" },
  { name: "nss", version: "3.118", build: "h1c710a3_0", sha256: "d57f7b2cf2860a2a848e3dd43cc4f5488e60050a7d62af1834da3ee43911d9c4" },
  { name: "openjpeg", version: "2.5.4", build: "h4d1e80c_2", sha256: "e71bd04b5d0e39f39a3c039d021d3b76cd65bee3032e7f859ab7082f0ace8be5" },
  { name: "openssl", version: "4.1.1", build: "hbc83236_0", sha256: "d3aa1378466c6b31acbbeaada4bbe61ed6cc7ceed6f4f57d4c3ee9fb5b8189e8" },
  { name: "pcre2", version: "10.49", build: "he63d830_0", sha256: "f43b18fac9436fbd6c34e7d37cbf9db5c689beb90488d54326032ceb59e8905a" },
  { name: "zstd", version: "1.6.0", build: "hc9dc16f_0", sha256: "b16003e36dbfc224fc06e0e789e70a8d17e97872d5b0f2dae9092d3a5394a875" },
];

/**
 * Fills `pdfToolsFolder` with the PDF tools: `bin/` holds for each tool a script that sets fontconfig's configuration
 * file and runs the tool in `libexec/`, `lib/` the libraries the tools load, `etc/fonts/` the configuration,
 * `licenses/` each package's licence files and `SOURCES.txt` each package's version and source.
 */
export async function carryPdfTools(pdfToolsFolder: string): Promise<void> {
  const workFolder = await mkdtemp(path.join(tmpdir(), "deep-dive-pdf-tools-"));
  try {
    const prefix = path.join(workFolder, "prefix");
    await mkdir(prefix);
    for (const condaPackage of PDF_TOOLS_PACKAGES) {
      const packageFile = await downloadCondaPackage(condaPackage);
      await extractCondaPackage(packageFile, path.join(workFolder, nameCondaPackage(condaPackage)), prefix);
    }
    await mkdir(pdfToolsFolder);
    for (const folder of ["bin", "libexec", "lib", "etc/fonts", "licenses"]) await mkdir(path.join(pdfToolsFolder, folder), { recursive: true });
    for (const tool of PDF_TOOLS) {
      await copyFile(path.join(prefix, "bin", tool), path.join(pdfToolsFolder, "libexec", tool));
      await copyFile(path.join(TEMPLATE_FOLDER, "pdf-tool"), path.join(pdfToolsFolder, "bin", tool));
      await chmod(path.join(pdfToolsFolder, "bin", tool), 0o755);
    }
    // Copying dereferences the library links, so each library sits under the name the tools load it by.
    for (const library of listLoadedLibraries(prefix, PDF_TOOLS.map((tool) => path.join("bin", tool)))) {
      await copyFile(path.join(prefix, "lib", library), path.join(pdfToolsFolder, "lib", library));
    }
    await copyFile(path.join(TEMPLATE_FOLDER, "fonts.conf"), path.join(pdfToolsFolder, "etc", "fonts", "fonts.conf"));
    for (const condaPackage of PDF_TOOLS_PACKAGES) {
      const licenses = path.join(workFolder, nameCondaPackage(condaPackage), "info", "licenses");
      await cp(licenses, path.join(pdfToolsFolder, "licenses", condaPackage.name), { recursive: true }).catch((error: NodeJS.ErrnoException) => {
        // Some packages, such as libfreetype6 and libsqlite, carry no licence files; SOURCES.txt names their licence.
        if (error.code !== "ENOENT") throw error;
      });
    }
    await writeFile(path.join(pdfToolsFolder, "SOURCES.txt"), await describeSources(workFolder));
  } finally {
    await rm(workFolder, { recursive: true, force: true });
  }
}

function nameCondaPackage(condaPackage: CondaPackage): string {
  return `${condaPackage.name}-${condaPackage.version}-${condaPackage.build}`;
}

/** Returns the package file from the download cache, downloading it first when missing; refuses a file whose SHA-256 differs from the pin. */
async function downloadCondaPackage(condaPackage: CondaPackage): Promise<string> {
  const fileName = `${nameCondaPackage(condaPackage)}.conda`;
  const cached = path.join(DOWNLOAD_CACHE_FOLDER, fileName);
  let bytes = await readFile(cached).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (bytes === undefined) {
    const response = await fetch(`${CONDA_FORGE_URL}/${fileName}`);
    if (!response.ok) throw new Error(`Downloading ${fileName} from conda-forge failed: HTTP ${response.status}.`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== condaPackage.sha256) throw new Error(`${fileName} has SHA-256 ${sha256}, not the pinned ${condaPackage.sha256}.`);
  await mkdir(DOWNLOAD_CACHE_FOLDER, { recursive: true });
  await writeFile(cached, bytes);
  return cached;
}

/** A .conda file is a zip archive of two zstd-compressed tar archives: `info-*.tar.zst` and `pkg-*.tar.zst`. */
async function extractCondaPackage(packageFile: string, packageFolder: string, prefix: string): Promise<void> {
  const archives = path.join(packageFolder, "archives");
  await mkdir(archives, { recursive: true });
  execFileSync("/usr/bin/tar", ["-xf", packageFile, "-C", archives]);
  for (const archive of (await readdir(archives)).filter((name) => name.endsWith(".tar.zst"))) {
    // From a file, not a pipe: tar stops reading at the end-of-archive mark, and writing the padding after it fails.
    const tarFile = path.join(archives, archive.replace(/\.zst$/, ""));
    await writeFile(tarFile, zstdDecompressSync(await readFile(path.join(archives, archive))));
    execFileSync("/usr/bin/tar", ["-xf", tarFile, "-C", archive.startsWith("info-") ? packageFolder : prefix]);
  }
}

/** The file names, in `prefix/lib`, of every library that the given Mach-O files load, directly or through another library. */
function listLoadedLibraries(prefix: string, machOFiles: string[]): string[] {
  const libraries = new Set<string>();
  const pending = [...machOFiles];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const lines = execFileSync("/usr/bin/otool", ["-L", path.join(prefix, file)], { encoding: "utf8" }).split("\n").slice(1);
    for (const installName of lines.map((line) => line.trim().split(" (")[0]!).filter((name) => name !== "")) {
      if (installName.startsWith("/usr/lib/") || installName.startsWith("/System/")) continue;
      if (!installName.startsWith("@rpath/")) throw new Error(`${file} loads ${installName}, which is neither carried nor part of macOS.`);
      const library = installName.slice("@rpath/".length);
      if (libraries.has(library)) continue;
      libraries.add(library);
      pending.push(path.join("lib", library));
    }
  }
  return [...libraries].sort();
}

async function describeSources(workFolder: string): Promise<string> {
  const lines = [
    "Deep Dive carries the PDF tools pdftoppm, pdfinfo and pdftotext of poppler, and the libraries they load, as conda-forge built them for macOS on Apple Silicon.",
    `poppler ${POPPLER_PACKAGE.version} is under the GNU General Public License (licenses/poppler/COPYING). Its source is https://poppler.freedesktop.org/poppler-${POPPLER_PACKAGE.version}.tar.xz, and conda-forge's build recipe is https://github.com/conda-forge/poppler-feedstock.`,
    "",
    "Each package, with its version, its licence and the page of its source; the licence files are in licenses/<package>/:",
  ];
  for (const condaPackage of PDF_TOOLS_PACKAGES) {
    const about = JSON.parse(await readFile(path.join(workFolder, nameCondaPackage(condaPackage), "info", "about.json"), "utf8")) as { license?: string; home?: string };
    lines.push(`${nameCondaPackage(condaPackage)} (conda-forge, osx-arm64): ${about.license ?? "licence not stated"}; ${about.home ?? "no home page stated"}`);
  }
  return `${lines.join("\n")}\n`;
}
