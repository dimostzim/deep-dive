// Security and hardening regression tests for card-page bridge injection, CSS comment/escape handling,
// and card-checker validation across both user cards and agent/computed cards.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { describeUninspectedHtml, findCardProblem, hashCardRecord, inspectCardHtml, type CardContext } from "../src/server/card-checker.ts";
import { addCardBridge, CARD_CONTENT_SECURITY_POLICY, loadCardFontStyle } from "../src/server/card-page.ts";
import { PYTHON_VERSION, readCardRecordFields, type CardRecordFields } from "../src/shared/card-record.ts";
import { buildStyledSvg, CARD_STYLE, LEGACY_CARD_STYLES, WONG_PALETTE } from "../src/server/figure-style.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer } from "../src/server/server.ts";
import { InvalidUserCardRequest, stripCssComments, validateAndNormalizeSvg } from "../src/server/user-card.ts";

const execFileAsync = promisify(execFile);
// The card record that Claude Code with Haiku at low effort wrote for a computed card whose code uses only Python's standard library.
const STANDARD_LIBRARY_RECORD_FILE = fileURLToPath(new URL("haiku-growth-card-record.json", import.meta.url));
const DIST_RENDERER_FOLDER = fileURLToPath(new URL("../dist/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

function makeContext(overrides: Partial<CardContext> = {}): CardContext {
  const cardIds = overrides.cardIds ?? ["other-card"];
  return {
    sourcesFolder: "/nonexistent",
    sourceNames: new Map([["growth.csv", "growth.csv"]]),
    cardIds,
    // The cards on the board passed the check, as computed cards with code of their own.
    shownCardRecords: new Map(cardIds.map((cardId) => [cardId, { kind: "computed", inputFiles: ["growth.csv"], code: `print("${cardId}")` }])),
    userCardIds: new Set<string>(),
    cardsBeforeEvidenceRules: new Map(),
    cardsBeforeResultRules: new Map(),
    cardsBeforeShortQuestionRules: new Map(),
    startUpQuestionCards: new Map(),
    ...overrides,
  };
}

function collectTags(root: DefaultTreeAdapterTypes.ParentNode, tagName: string): DefaultTreeAdapterTypes.Element[] {
  const found: DefaultTreeAdapterTypes.Element[] = [];
  for (const child of root.childNodes) {
    if (!("tagName" in child)) continue;
    if (child.tagName.toLowerCase() === tagName) found.push(child);
    found.push(...collectTags(child, tagName));
  }
  return found;
}

function readText(node: DefaultTreeAdapterTypes.ParentNode): string {
  let out = "";
  for (const child of node.childNodes) {
    if (child.nodeName === "#text") out += (child as DefaultTreeAdapterTypes.TextNode).value;
    else if ("childNodes" in child) out += readText(child);
  }
  return out;
}

describe("card-page parse5-based addCardBridge and upgradeLegacyCardStyle", () => {
  test("injects bridge script into the real <head> even when preceded by <!-- <head> -->", () => {
    const html = `<!doctype html>
<!-- <head> -->
<html>
<!-- another <head attr="1"> comment -->
<head>
<meta charset="utf-8">
<title>Card</title>
</head>
<body><a href="https://evil.example">link</a></body>
</html>`;
    const bridged = addCardBridge(html);
    const doc = parse(bridged);
    const scripts = collectTags(doc, "script");
    assert.equal(scripts.length, 1, "bridge script must be parsed as a real <script>, not hidden inside a comment");
    const scriptBody = readText(scripts[0]!);
    assert.match(scriptBody, /deep-dive:card-height/);
    assert.match(scriptBody, /deep-dive:card-theme/);
    assert.match(scriptBody, /deep-dive:card-close/);
    assert.match(scriptBody, /event\.preventDefault\(\)/);
    // The leading comment must remain unmodified.
    assert.ok(bridged.includes("<!-- <head> -->"));
    assert.ok(bridged.includes('<!-- another <head attr="1"> comment -->'));
  });

  test("injects bridge script cleanly outside comments when <head> is absent", () => {
    const cases = [
      "<!doctype html><!-- <head> --><html><body><p>A</p></body></html>",
      "<!-- <head> --><body><p>B</p></body>",
      "<!-- <head> --><div>C</div>",
    ];
    for (const html of cases) {
      const bridged = addCardBridge(html);
      const doc = parse(bridged);
      const scripts = collectTags(doc, "script");
      assert.equal(scripts.length, 1, `expected active bridge script for: ${html}`);
      assert.match(readText(scripts[0]!), /deep-dive:card-height/);
      assert.ok(bridged.includes("<!-- <head> -->"), `comment should stay intact for: ${html}`);
    }
  });

  test("upgradeLegacyCardStyle updates real <style> blocks and never modifies commented-out <style> blocks", () => {
    const legacyCss = LEGACY_CARD_STYLES[0]!;
    const html = `<!doctype html><html><head><!-- <style>${legacyCss}</style> --><style data-role="card">${legacyCss}</style></head><body><p>Hi</p></body></html>`;
    const bridged = addCardBridge(html);
    const doc = parse(bridged);
    const styles = collectTags(doc, "style");
    assert.equal(styles.length, 1);
    assert.equal(styles[0]!.attrs.find((a) => a.name === "data-role")?.value, "card");
    assert.equal(readText(styles[0]!), CARD_STYLE);
    assert.ok(bridged.includes(`<!-- <style>${legacyCss}</style> -->`), "commented legacy style must remain untouched");

    // Pre-existing saved user cards with combined CARD_STYLE + extra rules upgrade cleanly on serve as well.
    const legacyUserCardHtml = `<!doctype html><html><head><style>${legacyCss}\nh1:first-child { margin-top: 0; }\nh1, p { overflow-wrap: anywhere; }\np + p { margin-top: 8px; }\n</style></head><body><h1>Note</h1><p>Body</p></body></html>`;
    const bridgedUser = addCardBridge(legacyUserCardHtml);
    const userDoc = parse(bridgedUser);
    const userStyles = collectTags(userDoc, "style");
    assert.equal(userStyles.length, 1);
    const upgradedUserCss = readText(userStyles[0]!);
    assert.ok(upgradedUserCss.includes("14.5px/1.52"), "upgraded user card must receive updated CARD_STYLE typography");
    assert.ok(upgradedUserCss.includes("font-size: 16px"), "upgraded user card must receive updated h1 size");
    assert.ok(upgradedUserCss.includes("h1, p { overflow-wrap: anywhere; }"), "upgraded user card must keep user-card layout rules");
  });

  test("loadCardFontStyle resolves bundled Inter Variable from rendererFolder/assets first and falls back to node_modules", async () => {
    assert.match(CARD_CONTENT_SECURITY_POLICY, /\bfont-src data:/);
    assert.match(CARD_CONTENT_SECURITY_POLICY, /\bdefault-src 'none'/);

    // Packaged Electron simulation: custom rendererFolder with hashed woff2 under assets/ and no node_modules nearby.
    const packagedRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-card-font-pkg-"));
    try {
      const fakeRenderer = path.join(packagedRoot, "dist", "renderer");
      const fakeAssets = path.join(fakeRenderer, "assets");
      await mkdir(fakeAssets, { recursive: true });
      const sentinelBytes = Buffer.from("wOF2-sentinel-packaged-font");
      await writeFile(path.join(fakeAssets, "inter-latin-wght-normal-TEST1234.woff2"), sentinelBytes);

      const packagedStyle = await loadCardFontStyle(fakeRenderer);
      assert.match(packagedStyle, /^<style data-deep-dive-font="inter-variable">@font-face \{/);
      assert.ok(packagedStyle.includes('font-family: "Inter Variable"'));
      assert.ok(packagedStyle.includes(`src: url("data:font/woff2;base64,${sentinelBytes.toString("base64")}") format("woff2")`));

      // Fallback simulation: rendererFolder with no assets/ resolves real bundled Inter Variable bytes.
      const emptyRenderer = path.join(packagedRoot, "empty-renderer");
      await mkdir(emptyRenderer, { recursive: true });
      const fallbackStyle = await loadCardFontStyle(emptyRenderer);
      assert.match(fallbackStyle, /@font-face \{[^}]*font-family: "Inter Variable"[^}]*data:font\/woff2;base64,[A-Za-z0-9+/=]+/);
      // Real woff2 starts with ASCII "wOF2" -> base64 "d09GMg".
      assert.ok(fallbackStyle.includes("data:font/woff2;base64,d09GMg"), "expected real WOFF2 header bytes");

      const bridged = addCardBridge(`<!doctype html><!-- <head> --><html><head><style>${CARD_STYLE}</style></head><body><h1>Hi</h1></body></html>`, packagedStyle);
      const doc = parse(bridged);
      const styles = collectTags(doc, "style");
      assert.equal(styles.length, 2);
      assert.equal(styles[0]!.attrs.find((a) => a.name === "data-deep-dive-font")?.value, "inter-variable");
      assert.equal(readText(styles[1]!), CARD_STYLE);
      assert.ok(bridged.includes("<!-- <head> -->"));
    } finally {
      await rm(packagedRoot, { recursive: true, force: true });
    }
  });

  test("served card HTML injects bundled Inter Variable @font-face and loads it inside sandboxed card iframes without modifying stored HTML", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "deep-dive-card-font-srv-"));
    const boardsFolder = path.join(workDir, "boards");
    const dataFolder = path.join(workDir, "data");
    const sourceCsv = path.join(workDir, "data.csv");
    await mkdir(boardsFolder, { recursive: true });
    await writeFile(sourceCsv, "x,y\n1,2\n");

    const svg = buildStyledSvg(1, 200, "Font test figure", `<text x="20" y="40">Plot label</text>`);
    const cardHtmlOnDisk = `<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${svg}</div><h1>Card heading</h1><p>Card body text.</p></body></html>`;
    const fakeAgent = new FakeAgentProgram([
      {
        id: "font-card",
        html: cardHtmlOnDisk,
        record: {
          kind: "computed",
          agentProgram: "fake agent program",
          model: "fake-model",
          date: "2026-12-10",
          code: "print('ok')",
          inputFiles: ["data.csv"],
          packageVersions: { python: "3.13.0" },
          followUpQuestion: "Next?",
        },
      },
    ]);

    const server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: DIST_RENDERER_FOLDER,
      agentPrograms: [fakeAgent],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    try {
      const createResp = await fetch(`${server.url}api/boards`, {
        method: "POST",
        headers: server.authHeaders,
        body: JSON.stringify({ name: "Font Board", sourcePaths: [sourceCsv], interestLine: "" }),
      });
      assert.equal(createResp.status, 201);
      const created = (await createResp.json()) as { id: string };

      // Wait until the card is ready.
      for (let attempt = 0; attempt < 80; attempt++) {
        const boardResp = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}`, { headers: server.authHeaders });
        const board = (await boardResp.json()) as { run: unknown; cards: { id: string }[] };
        if (board.run === null && board.cards.some((c) => c.id === "font-card")) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      // Stored card HTML on disk must remain untouched (no injected @font-face data URI).
      const storedHtml = await readFile(path.join(boardsFolder, created.id, "cards", "font-card.html"), "utf8");
      assert.equal(storedHtml, cardHtmlOnDisk);
      assert.doesNotMatch(storedHtml, /data:font\/woff2/);

      // Served card HTML must include the injected Inter Variable @font-face rule and keep the strict CSP.
      const cardResp = await fetch(`${server.url}api/boards/${encodeURIComponent(created.id)}/cards/font-card`, {
        headers: server.authHeaders,
      });
      assert.equal(cardResp.status, 200);
      assert.equal(cardResp.headers.get("content-security-policy"), CARD_CONTENT_SECURITY_POLICY);
      const servedHtml = await cardResp.text();
      assert.match(servedHtml, /<style data-deep-dive-font="inter-variable">@font-face \{[^}]*font-family: "Inter Variable"[^}]*src: url\("data:font\/woff2;base64,d09GMg[^"]+"\) format\("woff2"\); \}<\/style>/);

      // Verify inside a real headless Chromium sandboxed iframe when Playwright is available.
      const hasPlaywright = await execFileAsync("python3", ["-c", "import playwright.sync_api"], { timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      if (hasPlaywright) {
        const pyCheck = `
import sys
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.goto(sys.argv[1], wait_until="domcontentloaded")
    page.get_by_role("button", name="Font Board", exact=True).click()
    frame = page.frame_locator('.card[data-card-id="font-card"] iframe')
    frame.locator("h1").wait_for(state="visible")
    info = frame.locator("body").evaluate("""async (body) => {
      await document.fonts.ready;
      const faces = [...document.fonts].map((f) => ({ family: f.family, status: f.status }));
      const svg = body.querySelector(".figure svg");
      return {
        origin: window.origin,
        loadedInter: faces.some((f) => f.family.replace(/['"]/g, "") === "Inter Variable" && f.status === "loaded"),
        checkInter: document.fonts.check('14.5px "Inter Variable"'),
        bodyFont: getComputedStyle(body).fontFamily,
        svgFont: svg ? getComputedStyle(svg).fontFamily : "",
      };
    }""")
    assert info["origin"] == "null", f"Card iframe must stay sandboxed with opaque origin: {info}"
    assert info["loadedInter"], f"Inter Variable failed to load inside sandboxed card iframe: {info}"
    assert info["checkInter"], f"document.fonts.check failed for Inter Variable: {info}"
    assert "Inter Variable" in info["bodyFont"], info
    assert "Arial" in info["svgFont"], info
    browser.close()
`;
        await execFileAsync("python3", ["-c", pyCheck, server.launchUrl], { timeout: 30_000 });
      }
    } finally {
      await server.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

describe("shared string-aware CSS comment stripping", () => {
  test("preserves /* inside single- and double-quoted strings while stripping real block comments", () => {
    const result = stripCssComments('a[title="/*"] { color: red; } /* real comment */ body { background: url(https://evil.example/x); } /**/');
    assert.equal(result.unterminatedString, false);
    assert.equal(result.unclosedComment, false);
    assert.ok(result.stripped.includes('a[title="/*"]'));
    assert.ok(result.stripped.includes("url(https://evil.example/x)"));
    assert.ok(!result.stripped.includes("real comment"));

    const unterminated = stripCssComments('a[title="unclosed]');
    assert.equal(unterminated.unterminatedString, true);

    const unclosed = stripCssComments("body { color: red; /* unclosed");
    assert.equal(unclosed.unclosedComment, true);
  });
});

describe("card-checker hardening for user cards and computed/agent cards", () => {
  const userRecord: Record<string, unknown> = {
    kind: "user",
    agentProgram: "User",
    model: "",
    date: "2026-12-10",
    followUpQuestion: "",
  };

  const computedRecord: Record<string, unknown> = {
    kind: "computed",
    agentProgram: "Claude Code",
    model: "claude",
    date: "2026-12-10",
    followUpQuestion: "Next?",
    code: "print(1)",
    inputFiles: ["growth.csv"],
    packageVersions: { python: "3.12.0" },
  };

  const insightRecord: Record<string, unknown> = {
    kind: "insight",
    agentProgram: "Claude Code",
    model: "claude",
    date: "2026-12-10",
    followUpQuestion: "Why?",
    restsOn: ["other-card"],
    reasoning: "Because.",
  };

  const suggestionRecord: Record<string, unknown> = {
    kind: "suggestion",
    agentProgram: "Claude Code",
    model: "claude",
    date: "2026-12-10",
    followUpQuestion: "Read?",
    reason: "Relevant paper.",
    link: "https://example.org/paper",
  };

  test("rejects CSS comment-in-string, backslash escape, image-set(), and active tag bypasses in user cards", async () => {
    const bypassHtmls: [string, string][] = [
      [
        'quoted /* comment bypass hiding url()',
        '<!doctype html><html><head><style>a[title="/*"]{color:red}body{background:url(https://evil.example/p.png)}/**/</style></head><body><h1>Hi</h1></body></html>',
      ],
      [
        'quoted /* comment bypass hiding @import',
        '<!doctype html><html><head><style>a[title="/*"]{color:red}@import "https://evil.example/a.css";/**/</style></head><body><h1>Hi</h1></body></html>',
      ],
      [
        'CSS backslash escape \\75rl(...)',
        '<!doctype html><html><head><style>body { background: \\75rl(https://evil.example/p.png); }</style></head><body><h1>Hi</h1></body></html>',
      ],
      [
        'CSS backslash escape @\\69mport',
        '<!doctype html><html><head><style>@\\69mport "https://evil.example/a.css";</style></head><body><h1>Hi</h1></body></html>',
      ],
      [
        'CSS image-set()',
        '<!doctype html><html><head><style>body { background-image: image-set("https://evil.example/a.png" 1x); }</style></head><body><h1>Hi</h1></body></html>',
      ],
      [
        'CSS -webkit-image-set()',
        '<!doctype html><html><head><style>body { background-image: -webkit-image-set("https://evil.example/a.png" 1x); }</style></head><body><h1>Hi</h1></body></html>',
      ],
      [
        'inline style backslash escape',
        '<!doctype html><html><body><h1 style="background: \\75rl(https://evil.example/p.png)">Hi</h1></body></html>',
      ],
      [
        'SMIL <animate> tag',
        '<!doctype html><html><body><svg viewBox="0 0 10 10"><animate attributeName="x" from="0" to="10" dur="1s"/></svg><h1>Hi</h1></body></html>',
      ],
      [
        'SMIL <animateMotion> tag',
        '<!doctype html><html><body><svg viewBox="0 0 10 10"><animateMotion path="M0,0 L10,10" dur="1s"/></svg><h1>Hi</h1></body></html>',
      ],
      [
        'SMIL <animateTransform> tag',
        '<!doctype html><html><body><svg viewBox="0 0 10 10"><animateTransform attributeName="transform" type="rotate" from="0" to="90" dur="1s"/></svg><h1>Hi</h1></body></html>',
      ],
      [
        'SMIL <set> tag',
        '<!doctype html><html><body><svg viewBox="0 0 10 10"><set attributeName="fill" to="red"/></svg><h1>Hi</h1></body></html>',
      ],
      [
        '<audio> tag',
        '<!doctype html><html><body><audio src="data:audio/wav;base64,UklGRg=="></audio><h1>Hi</h1></body></html>',
      ],
      [
        '<video> tag',
        '<!doctype html><html><body><video src="data:video/mp4;base64,AAAA"></video><h1>Hi</h1></body></html>',
      ],
      [
        'hyperlink ping attribute',
        '<!doctype html><html><body><a href="#top" ping="https://evil.example/beacon">Click</a><h1>Hi</h1></body></html>',
      ],
      [
        'SVG cursor url() attribute',
        '<!doctype html><html><body><svg viewBox="0 0 10 10"><rect cursor="url(https://evil.example/a.cur)" width="10" height="10"/></svg><h1>Hi</h1></body></html>',
      ],
      [
        'SVG cursor fragment attribute',
        '<!doctype html><html><body><svg viewBox="0 0 10 10"><rect cursor="url(#x)" width="10" height="10"/></svg><h1>Hi</h1></body></html>',
      ],
    ];

    const ctx = makeContext({ userCardIds: new Set(["user-sec-1"]) });
    for (const [label, html] of bypassHtmls) {
      const check = inspectCardHtml(html, { checkUserCard: true });
      const problem = await findCardProblem(ctx, check, userRecord, "user-sec-1");
      assert.ok(problem !== undefined, `expected user card bypass to be rejected: ${label}`);
    }
  });

  test("rejects <script> in SVG, inline on* handlers, CSS escapes, comment-in-string bypasses, and SMIL in computed and agent cards", async () => {
    const validSvg = buildStyledSvg(
      1,
      200,
      "Valid plot",
      `<rect x="20" y="20" width="40" height="80" fill="${WONG_PALETTE.blue}"/><text x="20" y="120">Strain A</text>`,
    );
    const validComputedHtml = `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${validSvg}</div><h1>Valid</h1></body></html>`;
    const validCheck = inspectCardHtml(validComputedHtml);
    assert.deepEqual(validCheck, {
      leadPicture: "drawing",
      widthText: "1",
      title: "Valid",
      heading: "Valid",
      figureStyleProblem: undefined,
      textCardChecked: true,
    });
    assert.equal(await findCardProblem(makeContext(), validCheck, computedRecord, "valid-computed"), undefined);

    const computedBypasses: [string, string][] = [
      [
        '<script> inside computed <svg>',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${buildStyledSvg(1, 200, "Script svg", "<script>alert(1)</script>")}</div></body></html>`,
      ],
      [
        'onload= on computed <svg>',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${validSvg.replace("<svg ", '<svg onload="alert(1)" ')}</div></body></html>`,
      ],
      [
        'onclick= on computed body element',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${validSvg}</div><h1 onclick="alert(1)">Title</h1></body></html>`,
      ],
      [
        'CSS backslash escape font-s\\69ze in figure <style>',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${buildStyledSvg(1, 200, "Escaped css", "<style>text { font-s\\69ze: 30px; }</style><text x=\"20\" y=\"40\">Hi</text>")}</div></body></html>`,
      ],
      [
        'CSS backslash escape font-s\\69ze in inline style',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${buildStyledSvg(1, 200, "Escaped inline", '<text x="20" y="40" style="font-s\\69ze: 30px">Hi</text>')}</div></body></html>`,
      ],
      [
        'quoted /* comment-in-string bypass in head <style> hiding red text override',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style><style>a[title="/*"]{color:red}text{fill:#ff0000}/**/</style></head><body><div class="figure">${validSvg}</div></body></html>`,
      ],
      [
        'SMIL <set> inside computed <svg>',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${buildStyledSvg(1, 200, "SMIL set", '<text x="20" y="40">Hi<set attributeName="fill" to="#ff0000"/></text>')}</div></body></html>`,
      ],
      [
        'SMIL <animate> inside computed <svg>',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${buildStyledSvg(1, 200, "SMIL animate", '<text x="20" y="40">Hi<animate attributeName="font-size" to="30px" dur="1s"/></text>')}</div></body></html>`,
      ],
      [
        'SMIL <animateTransform> inside computed <svg>',
        `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${buildStyledSvg(1, 200, "SMIL transform", '<text x="20" y="40">Hi<animateTransform attributeName="transform" type="scale" to="4" dur="1s"/></text>')}</div></body></html>`,
      ],
    ];

    for (const [label, html] of computedBypasses) {
      const check = inspectCardHtml(html);
      const problem = await findCardProblem(makeContext(), check, computedRecord, "bad-computed");
      assert.ok(problem !== undefined, `expected computed card bypass to be rejected: ${label}`);
    }

    // Inline on* handlers and <svg><script> are also rejected in insight and suggestion cards.
    const badInsight = `<!doctype html><html><body><div class="figure"><img src="${PNG_DATA_URL}" onerror="alert(1)"></div><h1>Insight</h1></body></html>`;
    assert.ok((await findCardProblem(makeContext(), inspectCardHtml(badInsight), insightRecord, "bad-insight")) !== undefined);

    const badSuggestion = `<!doctype html><html><body><div class="figure"><svg viewBox="0 0 100 50"><script>alert(1)</script></svg></div><h1>Suggest</h1></body></html>`;
    assert.ok((await findCardProblem(makeContext(), inspectCardHtml(badSuggestion), suggestionRecord, "bad-suggestion")) !== undefined);

    const badPingInsight = `<!doctype html><html><body><div class="figure"><img src="${PNG_DATA_URL}"></div><a href="#top" ping="https://evil.example/p">Ref</a><h1>Insight</h1></body></html>`;
    assert.ok((await findCardProblem(makeContext(), inspectCardHtml(badPingInsight), insightRecord, "bad-ping-insight")) !== undefined);
  });

  test("accepts a computed card whose card record names no python or no package at all, and reads the board's Python for it", async () => {
    const record = JSON.parse(await readFile(STANDARD_LIBRARY_RECORD_FILE, "utf8")) as Record<string, unknown>;
    assert.deepEqual(record.packageVersions, {});
    const svg = buildStyledSvg(1, 200, "Growth curves", `<rect x="20" y="20" width="40" height="80" fill="${WONG_PALETTE.blue}"/><text x="20" y="120">Strain A</text>`);
    const htmlCheck = inspectCardHtml(`<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${svg}</div><h1>Strain A grows fastest</h1></body></html>`);
    assert.equal(await findCardProblem(makeContext(), htmlCheck, record, "s-24d558-growth-curves"), undefined);
    assert.equal(await findCardProblem(makeContext(), htmlCheck, { ...record, packageVersions: { numpy: "2.1.3" } }, "numpy-only"), undefined);
    for (const packageVersions of [{ numpy: "" }, { "": "2.1.3" }, ["numpy"], "3.12.7", null]) {
      assert.match(
        (await findCardProblem(makeContext(), htmlCheck, { ...record, packageVersions }, "wrong")) ?? "",
        /needs packageVersions as a map of texts to texts/,
        JSON.stringify(packageVersions),
      );
    }

    assert.deepEqual(readCardRecordFields(record).packageVersions, { python: PYTHON_VERSION });
    assert.deepEqual(readCardRecordFields({ ...record, packageVersions: { numpy: "2.1.3" } }).packageVersions, { python: PYTHON_VERSION, numpy: "2.1.3" });
    assert.deepEqual(readCardRecordFields({ ...record, packageVersions: { Python: "3.12.7" } }).packageVersions, { Python: "3.12.7" });
    // A record may give Python's version as `python --version` prints it; the app reads the number out of it.
    assert.deepEqual(readCardRecordFields({ ...record, packageVersions: { python: "Python 3.12.13", numpy: "2.1.3" } }).packageVersions, { python: "3.12.13", numpy: "2.1.3" });
    assert.deepEqual(readCardRecordFields({ ...record, packageVersions: { Python: " python 3.12 " } }).packageVersions, { Python: "3.12" });
    assert.deepEqual(readCardRecordFields({ ...record, packageVersions: { python: "Python 3.12 and more" } }).packageVersions, { python: "Python 3.12 and more" });
    assert.deepEqual(readCardRecordFields({ ...record, packageVersions: { numpy: "Python 2.1.3" } }).packageVersions, { python: PYTHON_VERSION, numpy: "Python 2.1.3" });
  });

  test("accepts a text-only direction card resting on at least two independent cards on the board, with its conclusion, limitation and next test, and rejects unsafe HTML, no text, a missing part and too few cards", async () => {
    const directionRecord: Record<string, unknown> = {
      kind: "direction",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-10",
      followUpQuestion: "What next?",
      restsOn: ["card-a", "card-b"],
      conclusion: "Strain C grows slowest in both cards.",
      limitation: "A slower exponential phase explains it as well as a longer lag phase.",
      nextTest: "Bootstrap intervals of the lag phase of each strain.",
      nextTestSpec: "j-run01-bootstrap-lag-phase",
    };
    const context = makeContext({ cardIds: ["card-a", "card-b"] });
    const directionHtml = (body: string, head = "") =>
      `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style>${head}</head><body>${body}</body></html>`;
    const validBody = "<h1>Lag phase drives the gap</h1>";
    assert.equal(await findCardProblem(context, inspectCardHtml(directionHtml(validBody)), directionRecord, "direction"), undefined);

    const rejected: [string, string, Record<string, unknown>, RegExp][] = [
      ["one card", directionHtml(validBody), { ...directionRecord, restsOn: ["card-a"] }, /rests on cards that lead to 1 independent result, not to at least 2/],
      ["one card named twice", directionHtml(validBody), { ...directionRecord, restsOn: ["card-a", "card-a"] }, /lead to 1 independent result/],
      ["no conclusion", directionHtml(validBody), { ...directionRecord, conclusion: undefined }, /has no conclusion/],
      ["no limitation", directionHtml(validBody), { ...directionRecord, limitation: undefined }, /has no limitation/],
      ["no next test", directionHtml(validBody), { ...directionRecord, nextTest: undefined }, /has no nextTest/],
      ["an empty next test", directionHtml(validBody), { ...directionRecord, nextTest: " " }, /needs nextTest as a text, when it is there/],
      ["a card not on the board", directionHtml(validBody), { ...directionRecord, restsOn: ["card-a", "gone"] }, /not on the board: gone/],
      ["no text", directionHtml("<div></div>"), directionRecord, /direction card with no text/],
      ["a script", directionHtml(validBody, "<script>alert(1)</script>"), directionRecord, /direction card with disallowed <script>/],
      ["an event handler", directionHtml(`<h1 onclick="alert(1)">Title</h1>`), directionRecord, /disallowed inline event handler/],
      ["an external image", directionHtml(`${validBody}<img src="https://evil.example/x.png">`), directionRecord, /not an embedded image data URI/],
      ["an external CSS url()", directionHtml(validBody, "<style>body { background: url(https://evil.example/x.png); }</style>"), directionRecord, /external or disallowed CSS url/],
    ];
    for (const [label, html, record, problem] of rejected) {
      assert.match((await findCardProblem(context, inspectCardHtml(html), record, "direction")) ?? "", problem, label);
    }
  });

  test("a direction card counts two crops of one figure of one source, whatever the panel, two computed cards with the same input files and code, or a result and an insight that restates it, as one result", async () => {
    const directionRecord: Record<string, unknown> = {
      kind: "direction",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-12",
      followUpQuestion: "What next?",
      restsOn: ["first", "second"],
      conclusion: "Strain C grows slowest.",
      limitation: "One experiment only.",
      nextTest: "Repeat the growth curves.",
    };
    const html = inspectCardHtml(`<!doctype html><html><head><style>${CARD_STYLE}</style></head><body><h1>Strain C grows slowest</h1></body></html>`);
    const figure2b: CardRecordFields = { kind: "extracted", source: "paper.pdf", page: 3, figure: "Figure 2b" };
    const computed: CardRecordFields = { kind: "computed", inputFiles: ["growth.csv", "strains.csv"], code: "fit(growth)" };
    const code: CardRecordFields = { kind: "extracted", source: "paper.pdf", page: 3, figure: "Fitting code" };
    const cases: [string, CardRecordFields, CardRecordFields, boolean][] = [
      ["two crops of one figure", figure2b, { ...figure2b }, false],
      ["two panels of one figure", figure2b, { ...figure2b, figure: "Figure 2c" }, false],
      ["one panel labelled two ways", figure2b, { ...figure2b, figure: "Fig. 2 b" }, false],
      ["one figure on two pages", figure2b, { ...figure2b, page: 4 }, false],
      ["two figures of one source", figure2b, { ...figure2b, figure: "Figure 3" }, true],
      ["a figure and a table of one source", figure2b, { ...figure2b, figure: "Table 2" }, true],
      ["a figure and a supplementary figure of one source", figure2b, { ...figure2b, figure: "Supplementary Figure 2" }, true],
      ["one figure of two sources", figure2b, { ...figure2b, source: "preprint.pdf" }, true],
      ["one piece of code on one page", code, { ...code }, false],
      ["two pieces of code on two pages", code, { ...code, page: 4 }, true],
      ["the same input files, in another order, and code", computed, { ...computed, inputFiles: ["strains.csv", "growth.csv"] }, false],
      ["the same input files and other code", computed, { ...computed, code: "fit(growth, window=6)" }, true],
      ["other input files and the same code", computed, { ...computed, inputFiles: ["growth.csv"] }, true],
      ["a crop and a computed card", figure2b, computed, true],
      ["a result and an insight that restates it", computed, { kind: "insight", restsOn: ["first"] }, false],
      ["two insight cards that rest on one result", { kind: "insight", restsOn: ["base"] }, { kind: "insight", restsOn: ["base"] }, false],
      ["two insight cards that rest on two results", { kind: "insight", restsOn: ["base"] }, { kind: "insight", restsOn: ["base-2"] }, true],
      ["two insight cards that rest on no result", { kind: "insight", restsOn: [] }, { kind: "insight", restsOn: [] }, false],
    ];
    for (const [label, first, second, isIndependent] of cases) {
      const shownCardRecords = new Map<string, CardRecordFields>([
        ["first", first],
        ["second", second],
        ["base", computed],
        ["base-2", { ...computed, code: "fit(strains)" }],
      ]);
      const context = makeContext({ cardIds: [...shownCardRecords.keys()], shownCardRecords });
      const problem = await findCardProblem(context, html, directionRecord, "direction");
      if (isIndependent) assert.equal(problem, undefined, label);
      else assert.match(problem ?? "", /rests on cards that lead to [01] independent result, not to at least 2: an insight or direction card counts as the results it rests on/, label);
    }
  });

  test("a direction or question card on the board before the card checker asked for evidence is checked as before while its card record stays the same", async () => {
    const html = (title: string) => inspectCardHtml(`<!doctype html><html><head><style>${CARD_STYLE}</style></head><body><h1>${title}</h1><p>Text.</p></body></html>`);
    const earlierDirection: Record<string, unknown> = {
      kind: "direction",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-01",
      followUpQuestion: "What next?",
      restsOn: ["card-a", "card-b"],
    };
    const earlierQuestion: Record<string, unknown> = {
      kind: "question",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-01",
      question: "Lag phase or exponential phase next?",
      options: [
        { answer: "Lag phase", effect: "Queue the bootstrap lag-phase spec." },
        { answer: "Exponential phase", effect: "Fit growth rates per replicate." },
      ],
      recommendedAnswer: "Lag phase",
      restsOn: ["card-a"],
    };
    const cases: [string, Record<string, unknown>, string, RegExp][] = [
      ["direction", earlierDirection, "Lag phase drives the gap", /has no conclusion/],
      ["question", earlierQuestion, "Lag phase or exponential phase next?", /has an option with an "effect"/],
    ];
    for (const [cardId, record, title, newProblem] of cases) {
      const cardIds = ["card-a", "card-b", cardId];
      assert.match((await findCardProblem(makeContext({ cardIds }), html(title), record, cardId)) ?? "", newProblem, cardId);
      // A card on the board before the evidence rules was also on it before the short question rules.
      const hashes = new Map([[cardId, hashCardRecord(record)]]);
      const before = makeContext({ cardIds, cardsBeforeEvidenceRules: hashes, cardsBeforeShortQuestionRules: hashes });
      assert.equal(await findCardProblem(before, html(title), record, cardId), undefined, cardId);
      // A card record that changed since, such as a rewritten direction, is checked by the rules of a new one.
      assert.match((await findCardProblem(before, html(title), { ...record, date: "2026-12-12" }, cardId)) ?? "", newProblem, cardId);
      // Another card under the card id of an earlier one is not that card.
      assert.match((await findCardProblem(before, html(title), record, `${cardId}-2`)) ?? "", newProblem, cardId);
    }
    const before = makeContext({ cardIds: ["card-a", "direction"], cardsBeforeEvidenceRules: new Map([["direction", hashCardRecord({ ...earlierDirection, restsOn: ["card-a"] })]]) });
    assert.match(
      (await findCardProblem(before, html("Lag phase drives the gap"), { ...earlierDirection, restsOn: ["card-a"] }, "direction")) ?? "",
      /rests on 1 card, not on at least 2 cards that hold results/,
    );
  });

  test("accepts a text-only question card about a card on the board or about a source, with 2 to 4 options, two of them resting on cards, a recommended one, a why and no follow-up question, and rejects bad records and HTML", async () => {
    const questionRecord: Record<string, unknown> = {
      kind: "question",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-11",
      question: "Lag phase or exponential phase next?",
      options: [
        { answer: "Lag phase", restsOn: ["card-a"] },
        { answer: "Exponential phase", restsOn: ["card-b"] },
      ],
      why: "Card A shows strain C last; the answer decides whether the next analysis fits lag times or growth rates.",
      recommendedAnswer: "Lag phase",
      restsOn: ["card-a"],
    };
    const context = makeContext({ cardIds: ["card-a", "card-b", "question"] });
    const questionHtml = (body: string, head = "") =>
      `<!doctype html><html><head><meta name="card-width" content="2"><style>${CARD_STYLE}</style>${head}</head><body>${body}</body></html>`;
    const validBody = "<h1>Lag phase or exponential phase next?</h1>";
    assert.equal(await findCardProblem(context, inspectCardHtml(questionHtml(validBody)), questionRecord, "question"), undefined);
    const spacedBody = "<h1>Lag phase  or\n exponential phase next?</h1>";
    assert.equal(await findCardProblem(context, inspectCardHtml(questionHtml(spacedBody)), questionRecord, "question"), undefined);
    const fourOptions = ["A", "B", "C", "D"].map((answer) => ({ answer, ...(answer === "D" ? {} : { restsOn: ["card-a"] }) }));
    assert.equal(
      await findCardProblem(context, inspectCardHtml(questionHtml(validBody)), { ...questionRecord, options: fourOptions, recommendedAnswer: "D" }, "question"),
      undefined,
    );
    assert.equal(await findCardProblem(context, inspectCardHtml(questionHtml(validBody)), { ...questionRecord, restsOn: [], sources: ["growth.csv"] }, "question"), undefined);

    const option = (answer: string) => ({ answer });
    const rejected: [string, string, Record<string, unknown>, RegExp][] = [
      ["one option", questionHtml(validBody), { ...questionRecord, options: [option("Lag phase")] }, /needs options as a list of 2 to 4 options/],
      ["five options", questionHtml(validBody), { ...questionRecord, options: ["A", "B", "C", "D", "E"].map(option) }, /needs options/],
      ["the same answer twice", questionHtml(validBody), { ...questionRecord, options: [option("Lag phase"), option("Lag phase ")] }, /needs options/],
      ["an option without an answer", questionHtml(validBody), { ...questionRecord, options: [{ answer: " " }, option("Other")] }, /needs options/],
      [
        "an option that says what it does next",
        questionHtml(validBody),
        { ...questionRecord, options: [{ answer: "Lag phase", effect: "Queue the lag-phase spec.", restsOn: ["card-a"] }, { answer: "Exponential phase", restsOn: ["card-b"] }] },
        /has an option with an "effect": an option is its answer alone/,
      ],
      ["a recommendation that is no option", questionHtml(validBody), { ...questionRecord, recommendedAnswer: "Stationary phase" }, /recommends "Stationary phase", which is not the answer of one of its options/],
      ["no question", questionHtml(validBody), { ...questionRecord, question: "" }, /needs question as a text/],
      ["no card", questionHtml(validBody), { ...questionRecord, restsOn: [] }, /rests on no card other than itself and names no source/],
      ["no card and no source", questionHtml(validBody), { ...questionRecord, restsOn: [], sources: [] }, /rests on no card other than itself and names no source/],
      ["a source not in the sources folder", questionHtml(validBody), { ...questionRecord, restsOn: [], sources: ["gone.csv"] }, /names sources that are not in the sources folder: gone\.csv/],
      ["only itself", questionHtml(validBody), { ...questionRecord, restsOn: ["question"] }, /rests on no card other than itself/],
      ["a card not on the board", questionHtml(validBody), { ...questionRecord, restsOn: ["gone"] }, /not on the board: gone/],
      ["no text", questionHtml("<div></div>"), questionRecord, /question card with no text/],
      ["a form field", questionHtml(`${validBody}<input type="text">`), questionRecord, /question card with disallowed <input>/],
      ["a button", questionHtml(`${validBody}<button>Lag phase</button>`), questionRecord, /question card with disallowed <button>/],
      ["a script", questionHtml(validBody, "<script>alert(1)</script>"), questionRecord, /question card with disallowed <script>/],
      ["a card file that shows another question", questionHtml(validBody), { ...questionRecord, question: "Stationary phase or death phase next?" }, /shows the question "Lag phase or exponential phase next\?", not the question of its card record, "Stationary phase or death phase next\?"/],
      ["a card file whose question is not in its <h1>", questionHtml("<p>Lag phase or exponential phase next?</p>"), questionRecord, /question card whose card file has no <h1> holding the question/],
      ["no why", questionHtml(validBody), { ...questionRecord, why: undefined }, /has no "why", what the choice changes/],
      ["an empty why", questionHtml(validBody), { ...questionRecord, why: "" }, /needs why as a text, when it is there/],
      [
        "one option resting on cards",
        questionHtml(validBody),
        { ...questionRecord, options: [{ answer: "Lag phase", restsOn: ["card-a", "card-b"] }, { answer: "Exponential phase", restsOn: [] }] },
        /has 1 option that rests on cards that lead to a result, not at least 2/,
      ],
      [
        "an option resting on a card not on the board",
        questionHtml(validBody),
        { ...questionRecord, options: [{ answer: "Lag phase", restsOn: ["card-a"] }, { answer: "Exponential phase", restsOn: ["gone"] }] },
        /not on the board: gone/,
      ],
      [
        "an option resting on the question card",
        questionHtml(validBody),
        { ...questionRecord, options: [{ answer: "Lag phase", restsOn: ["card-a"] }, { answer: "Exponential phase", restsOn: ["question"] }] },
        /an option that rests on the question card itself/,
      ],
      [
        "an option whose cards are not a list",
        questionHtml(validBody),
        { ...questionRecord, options: [{ answer: "Lag phase", restsOn: "card-a" }, { answer: "Exponential phase", restsOn: ["card-b"] }] },
        /needs options as a list/,
      ],
    ];
    for (const [label, html, record, problem] of rejected) {
      assert.match((await findCardProblem(context, inspectCardHtml(html), record, "question")) ?? "", problem, label);
    }

    // A start-up question card is asked before the board has the cards its options would rest on, and may rest on no card but on its sources.
    const startUpRecord = { ...questionRecord, options: [option("Lag phase"), option("Exponential phase")], restsOn: [], sources: ["growth.csv"] };
    const startUpContext = makeContext({ cardIds: ["card-a", "start-up-question-1"], startUpQuestionCards: new Map([["start-up-question-1", hashCardRecord(startUpRecord)]]) });
    assert.equal(await findCardProblem(startUpContext, inspectCardHtml(questionHtml(validBody)), startUpRecord, "start-up-question-1"), undefined);
    assert.match((await findCardProblem(context, inspectCardHtml(questionHtml(validBody)), startUpRecord, "question")) ?? "", /has 0 option that rests on cards/);
    // Its card id alone makes no start-up question card: the app's record of the start-up question cards does.
    const lookalikeContext = makeContext({ cardIds: ["card-a", "start-up-question-1"] });
    assert.match((await findCardProblem(lookalikeContext, inspectCardHtml(questionHtml(validBody)), startUpRecord, "start-up-question-1")) ?? "", /has 0 option that rests on cards/);
  });

  test("accepts a question card whose question, answers and why are at their word limits, and refuses one with a word more, which it does not shorten", async () => {
    const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index + 1}`).join(" ");
    const questionHtml = (question: string) => inspectCardHtml(`<!doctype html><html><head><style>${CARD_STYLE}</style></head><body><h1>${question}</h1></body></html>`);
    const record = (question: string, answer: string, why: string): Record<string, unknown> => ({
      kind: "question",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-12",
      question,
      options: [
        { answer, restsOn: ["card-a"] },
        { answer: "Other", restsOn: ["card-b"] },
      ],
      why,
      recommendedAnswer: answer,
      restsOn: ["card-a"],
    });
    const context = makeContext({ cardIds: ["card-a", "card-b", "question"] });
    const atLimits = record(`${words(11)} last?`, words(8), `${words(29)} end.`);
    assert.equal(await findCardProblem(context, questionHtml(atLimits.question as string), atLimits, "question"), undefined);
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["a question of 13 words", record(`${words(12)} last?`, words(8), words(30)), /has a question of 13 words, more than 12/],
      ["an answer of 9 words", record(words(12), words(9), words(30)), /has the answer "word1 word2 word3 word4 word5 word6 word7 word8 word9" of 9 words, more than 8/],
      ["a why of 31 words", record(words(12), words(8), words(31)), /has a why of 31 words, more than 30/],
    ];
    for (const [label, refused, problem] of cases) {
      assert.match((await findCardProblem(context, questionHtml(refused.question as string), refused, "question")) ?? "", problem, label);
    }
  });

  test("a question card on the board before the card checker asked for short questions is shown with its long texts while its card record stays the same", async () => {
    const question = "Should the next analyses study strain C's lag phase or its exponential phase first?";
    const html = inspectCardHtml(`<!doctype html><html><head><style>${CARD_STYLE}</style></head><body><h1>${question}</h1><p>Figure 2b puts strain C last.</p></body></html>`);
    const earlierQuestion: Record<string, unknown> = {
      kind: "question",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-01",
      question,
      options: [
        { answer: "Lag phase", effect: "Queue the bootstrap lag-phase intervals on growth.csv as a spec.", restsOn: ["card-a"] },
        { answer: "Exponential phase", effect: "Fit growth rates per replicate and compare strain C with strains A and B.", restsOn: ["card-b"] },
      ],
      preference: "Whether the start of growth or the rate of growth of strain C matters more to your work.",
      recommendedAnswer: "Lag phase",
      restsOn: ["card-a"],
    };
    const cardIds = ["card-a", "card-b", "question"];
    assert.match((await findCardProblem(makeContext({ cardIds }), html, earlierQuestion, "question")) ?? "", /has a question of 14 words, more than 12/);
    const before = makeContext({ cardIds, cardsBeforeShortQuestionRules: new Map([["question", hashCardRecord(earlierQuestion)]]) });
    assert.equal(await findCardProblem(before, html, earlierQuestion, "question"), undefined);
    // It still names what only the user can decide, as the rules before short questions asked.
    assert.match((await findCardProblem(before, html, { ...earlierQuestion, preference: undefined }, "question")) ?? "", /has a question of 14 words/);
    const withoutPreference = { ...earlierQuestion, preference: undefined };
    const beforeWithoutPreference = makeContext({ cardIds, cardsBeforeShortQuestionRules: new Map([["question", hashCardRecord(withoutPreference)]]) });
    assert.match((await findCardProblem(beforeWithoutPreference, html, withoutPreference, "question")) ?? "", /has no preference, what only the user can decide/);
    // A card record that changed since is checked by the rules of a new one.
    assert.match((await findCardProblem(before, html, { ...earlierQuestion, date: "2026-12-12" }, "question")) ?? "", /has a question of 14 words/);
  });

  test("hides a direction card whose HTML was not inspected or that counts itself among the cards it rests on", async () => {
    const directionRecord: Record<string, unknown> = {
      kind: "direction",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-10",
      followUpQuestion: "What next?",
      restsOn: ["card-a", "card-b"],
    };
    const context = makeContext({ cardIds: ["card-a", "card-b", "direction"] });
    // What the board store keeps when inspecting the card file throws: no lead picture, no width, and no direction check.
    const uninspected = { leadPicture: undefined, widthText: undefined, figureStyleProblem: "its HTML could not be inspected safely (boom)" };
    assert.match((await findCardProblem(context, uninspected, directionRecord, "direction")) ?? "", /has not passed the text-card HTML checks/);
    const inspectionThrew = describeUninspectedHtml(new RangeError("Maximum call stack size exceeded"));
    assert.match((await findCardProblem(context, inspectionThrew, directionRecord, "direction")) ?? "", /could not be inspected safely \(Maximum call stack/);

    const selfCounting = { ...directionRecord, restsOn: ["direction", "card-a"] };
    const validHtml = `<!doctype html><html><head><style>${CARD_STYLE}</style></head><body><h1>Title</h1><p>Text.</p></body></html>`;
    assert.match((await findCardProblem(context, inspectCardHtml(validHtml), selfCounting, "direction")) ?? "", /rests on itself/);
  });

  test("rejects deeply nested HTML (5,000+ divs) cleanly without throwing RangeError", async () => {
    const deepDivs = `${"<div>".repeat(5_500)}<p>Deep</p>${"</div>".repeat(5_500)}`;
    const deepAgentHtml = `<!doctype html><html><head><meta name="card-width" content="1"></head><body>${deepDivs}</body></html>`;
    const agentCheck = inspectCardHtml(deepAgentHtml);
    assert.match(agentCheck.cardSafetyProblem ?? "", /maximum nesting depth/i);
    const agentProblem = await findCardProblem(makeContext(), agentCheck, insightRecord, "deep-insight");
    assert.match(agentProblem ?? "", /maximum nesting depth/i);

    const userCheck = inspectCardHtml(deepAgentHtml, { checkUserCard: true });
    assert.match(userCheck.userCardProblem ?? "", /maximum nesting depth/i);
    const userProblem = await findCardProblem(makeContext({ userCardIds: new Set(["deep-user"]) }), userCheck, userRecord, "deep-user");
    assert.match(userProblem ?? "", /maximum nesting depth/i);

    // Deeply nested <template> fragments are also caught without stack overflow.
    const deepTemplates = `${"<template>".repeat(600)}<p>Deep</p>${"</template>".repeat(600)}`;
    const deepTemplateHtml = `<!doctype html><html><body>${deepTemplates}</body></html>`;
    assert.match(inspectCardHtml(deepTemplateHtml).cardSafetyProblem ?? "", /maximum nesting depth/i);
    assert.match(inspectCardHtml(deepTemplateHtml, { checkUserCard: true }).userCardProblem ?? "", /maximum nesting depth/i);
  });

  test("walks <template> .content fragments (including declarative shadow roots) to reject hidden scripts, event handlers, and unsafe CSS", async () => {
    const validSvg = buildStyledSvg(
      1,
      200,
      "Valid plot",
      `<rect x="20" y="20" width="40" height="80" fill="${WONG_PALETTE.blue}"/><text x="20" y="120">Strain A</text>`,
    );

    const shadowPayloads: [string, string][] = [
      [
        "declarative shadow root with <script>",
        `<template shadowrootmode="open"><script>alert(1)</script></template>`,
      ],
      [
        "declarative shadow root with closed mode and inline onerror",
        `<template shadowrootmode="closed"><img src="x" onerror="alert(1)"></template>`,
      ],
      [
        "nested <template> with <svg><script>",
        `<template><template shadowrootmode="open"><svg><script>alert(1)</script></svg></template></template>`,
      ],
    ];

    for (const [label, snippet] of shadowPayloads) {
      const agentHtml = `<!doctype html><html><head><meta name="card-width" content="1"><style>${CARD_STYLE}</style></head><body><div class="figure">${validSvg}</div><div>${snippet}</div><h1>Title</h1></body></html>`;
      const agentProblem = await findCardProblem(makeContext(), inspectCardHtml(agentHtml), computedRecord, "shadow-computed");
      assert.ok(agentProblem !== undefined, `expected agent card to reject ${label}`);

      const userHtml = `<!doctype html><html><body><div>${snippet}</div><h1>User Note</h1></body></html>`;
      const userProblem = await findCardProblem(
        makeContext({ userCardIds: new Set(["shadow-user"]) }),
        inspectCardHtml(userHtml, { checkUserCard: true }),
        userRecord,
        "shadow-user",
      );
      assert.ok(userProblem !== undefined, `expected user card to reject ${label}`);
    }

    // Declarative shadow root hiding external CSS url() is also rejected in user cards.
    const shadowCssUserHtml = `<!doctype html><html><body><div><template shadowrootmode="open"><style>div{background:url(https://evil.example/track.png)}</style></template></div><h1>Note</h1></body></html>`;
    const shadowCssProblem = await findCardProblem(
      makeContext({ userCardIds: new Set(["shadow-css-user"]) }),
      inspectCardHtml(shadowCssUserHtml, { checkUserCard: true }),
      userRecord,
      "shadow-css-user",
    );
    assert.ok(shadowCssProblem !== undefined, "expected user card to reject external CSS inside declarative shadow root");
  });

  test("validateAndNormalizeSvg rejects ISO-2022-JP, non-UTF-8 declarations, ESC bytes, and deeply nested SVGs", () => {
    const iso2022Jp = Buffer.from(
      '<?xml version="1.0" encoding="ISO-2022-JP"?><svg xmlns="http://www.w3.org/2000/svg">\x1b$B<!--\x1b(B<script>alert(1)</script>--></svg>',
      "utf8",
    );
    assert.throws(() => validateAndNormalizeSvg(iso2022Jp), InvalidUserCardRequest);
    assert.throws(
      () => validateAndNormalizeSvg(Buffer.from('<?xml version="1.0" encoding="Shift_JIS"?><svg xmlns="http://www.w3.org/2000/svg"/>', "utf8")),
      InvalidUserCardRequest,
    );
    assert.throws(
      () => validateAndNormalizeSvg(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${"<g>".repeat(400)}${"</g>".repeat(400)}</svg>`, "utf8")),
      InvalidUserCardRequest,
    );
  });

  test("inspectCardHtml rejects <select> parser-differential elements in user cards", () => {
    const check = inspectCardHtml(
      '<!doctype html><html><head><meta name="card-width" content="1"></head><body><h1>Note</h1><select><button><img src="x" onerror="alert(1)"></button></select></body></html>',
      { checkUserCard: true },
    );
    assert.ok(check.userCardProblem !== undefined, "expected user card to reject <select>");
  });
});
