// Security and hardening regression tests for card-page bridge injection, CSS comment/escape handling,
// and card-checker validation across both user cards and agent/computed cards.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { findCardProblem, inspectCardHtml, type CardContext } from "../src/server/card-checker.ts";
import { addCardBridge } from "../src/server/card-page.ts";
import { buildStyledSvg, CARD_STYLE, LEGACY_CARD_STYLES, WONG_PALETTE } from "../src/server/figure-style.ts";
import { InvalidUserCardRequest, stripCssComments, validateAndNormalizeSvg } from "../src/server/user-card.ts";

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

function makeContext(overrides: Partial<CardContext> = {}): CardContext {
  return {
    sourcesFolder: "/nonexistent",
    sourceNames: new Map([["growth.csv", "growth.csv"]]),
    cardIds: ["other-card"],
    userCardIds: new Set<string>(),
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
      figureStyleProblem: undefined,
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
