import path from "node:path";

const repoRoot = import.meta.dirname;
const metainfoPath = path.join(repoRoot, "assets/packaging/linux/app.deepdive.desktop.metainfo.xml");

export const MAC_SIGNING_ENV_VARS = [
  "CSC_LINK",
  "CSC_NAME",
  "APPLE_ID",
  "APPLE_API_KEY",
  "APPLE_KEYCHAIN",
  "APPLE_KEYCHAIN_PROFILE",
];

export function hasMacSigningCredentials(env = process.env) {
  return MAC_SIGNING_ENV_VARS.some((name) => {
    const value = env[name];
    return value !== undefined && value.trim() !== "";
  });
}

/** @param {Record<string, string | undefined>} [env] @returns {import("electron-builder").Configuration} */
export function createElectronBuilderConfig(env = process.env) {
  const signingConfigured = hasMacSigningCredentials(env);
  return {
    appId: "app.deepdive.desktop",
    productName: "Deep Dive",
    asar: true,
    npmRebuild: false,
    nodeGypRebuild: false,
    directories: {
      output: "release",
      buildResources: "assets/packaging",
    },
    // All main, preload, and renderer dependencies are bundled by esbuild into dist/.
    files: [
      "dist/**/*",
      "!node_modules/**/*",
    ],
    extraResources: [
      { from: "LICENSE", to: "LICENSE" },
    ],
    afterPack: path.join(repoRoot, "scripts/after-pack.mjs"),
    mac: {
      category: "public.app-category.education",
      icon: "assets/packaging/icon.icns",
      target: [
        {
          target: "dmg",
          arch: ["arm64"],
        },
      ],
      // Local builds without Apple credentials sign ad-hoc (valid under codesign --verify --deep --strict);
      // builds with signing credentials use Developer ID signing, hardened runtime, and optional notarization.
      ...(signingConfigured
        ? { hardenedRuntime: true }
        : { identity: "-", hardenedRuntime: false, notarize: false }),
      gatekeeperAssess: false,
      artifactName: "Deep-Dive-${version}-${arch}.${ext}",
    },
    dmg: {
      title: "${productName} ${version} Installer",
      // Base 640x432 PNG; electron-builder automatically pairs dmg-background@2x.png (1280x864) into a Retina TIFF.
      background: "assets/packaging/dmg/dmg-background.png",
      window: {
        width: 640,
        height: 432,
      },
      contents: [
        { x: 166, y: 214, type: "file" },
        { x: 474, y: 214, type: "link", path: "/Applications" },
      ],
      iconSize: 120,
      iconTextSize: 12,
    },
    linux: {
      executableName: "deep-dive",
      syncDesktopName: true,
      icon: "assets/packaging/icons",
      category: "Science;Education;Utility",
      synopsis: "Desktop research engine for testing hypotheses and building reproducible results",
      maintainer: "Deep Dive <maintainers@deepdive.app>",
      target: [
        {
          target: "deb",
          arch: ["x64"],
        },
      ],
      desktop: {
        entry: {
          Name: "Deep Dive",
          Comment: "Desktop research engine for testing hypotheses and building reproducible results",
          Categories: "Science;Education;Utility;",
        },
      },
    },
    deb: {
      // electron-builder expands ${arch} to Debian architecture names (amd64 for x64, arm64 for arm64).
      artifactName: "${name}_${version}_${arch}.${ext}",
      packageCategory: "science",
      fpm: [
        `${metainfoPath}=/usr/share/metainfo/app.deepdive.desktop.metainfo.xml`,
      ],
      // Debian 13 / Ubuntu 24.04 use 64-bit time_t package names; keep old names as fallbacks.
      // poppler-utils provides pdftotext, pdftoppm, and pdfinfo for reading PDF sources; python3 provides
      // system Python for host tooling and replay; bubblewrap and socat provide the OS sandbox on Linux.
      depends: [
        "libgtk-3-0t64 | libgtk-3-0",
        "libnotify4",
        "libnss3",
        "libxss1",
        "libxtst6",
        "xdg-utils",
        "libatspi2.0-0t64 | libatspi2.0-0",
        "libuuid1",
        "libsecret-1-0",
        "libasound2t64 | libasound2",
        "libgbm1",
        "poppler-utils",
        "python3",
        "bubblewrap",
        "socat",
      ],
      recommends: [
        "curl",
      ],
    },
  };
}

export default createElectronBuilderConfig();
