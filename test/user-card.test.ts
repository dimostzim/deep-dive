// Unit and server tests for user-added custom panels ("kind": "user", POST /api/boards/:boardId/cards).

import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { CARD_ORDER_FILE, CARDS_FOLDER, USER_CARDS_FILE } from "../src/server/board-store.ts";
import { findCardProblem, inspectCardHtml, type CardContext } from "../src/server/card-checker.ts";
import { writeLineOfOrigin } from "../src/server/line-of-origin.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { createRunInstruction } from "../src/server/run-instruction.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import {
  InvalidUserCardRequest,
  MAX_USER_CARD_BODY_BYTES,
  prepareUserCard,
  stripCssComments,
  validateAndNormalizeSvg,
} from "../src/server/user-card.ts";
import { MAX_USER_CARD_IMAGE_BYTES, type BoardReport, type CardRecordReport } from "../src/shared/api.ts";

const RENDERER_FOLDER = fileURLToPath(new URL("../src/renderer", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

// Minimal valid 1x1 PNG image.
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
// Minimal valid JPEG header + EOI marker.
const TINY_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString("base64");
// Minimal valid WebP RIFF/WEBP header.
const TINY_WEBP_BASE64 = Buffer.from("524946461a00000057454250565038200e0000003001009d012a010001000200", "hex").toString("base64");
const CLEAN_SVG = '<svg viewBox="0 0 120 60"><rect width="120" height="60" fill="#2b6cb0"/><text x="12" y="34" fill="#fff">Plot</text></svg>';
const CLEAN_SVG_BASE64 = Buffer.from(CLEAN_SVG, "utf8").toString("base64");

function makeContext(userCardIds: string[] = []): CardContext {
  return {
    sourcesFolder: "/nonexistent",
    sourceNames: new Map(),
    cardIds: [],
    shownCardRecords: new Map(),
    userCardIds: new Set(userCardIds),
    cardsBeforeEvidenceRules: new Map(),
    cardsBeforeResultRules: new Map(),
    cardsBeforeShortQuestionRules: new Map(),
    startUpQuestionCards: new Map(),
  };
}

describe("user-card preparation, strict XML SVG sanitization, and card-checker", () => {
  test("prepares a text-only panel with default width 1, escaped multi-paragraph HTML, and valid user card record", async () => {
    const prepared = prepareUserCard(
      {
        title: "Western blot <Replicate 3> & Notes",
        note: "First line\nsecond line <script>alert(1)</script>\n\nSecond paragraph & \"quotes\".",
      },
      new Date(2026, 11, 10),
    );
    assert.equal(prepared.width, 1);
    assert.equal(prepared.slug, "western-blot-replicate-3-notes");
    assert.deepEqual(prepared.record, {
      kind: "user",
      agentProgram: "User",
      model: "",
      date: "2026-12-10",
      note: "First line\nsecond line <script>alert(1)</script>\n\nSecond paragraph & \"quotes\".",
    });
    assert.match(prepared.html, /<meta name="card-width" content="1">/);
    assert.doesNotMatch(prepared.html, /<div class="figure">/);
    assert.match(prepared.html, /<h1>Western blot &lt;Replicate 3&gt; &amp; Notes<\/h1>/);
    assert.match(prepared.html, /<p>First line<br>second line &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p>/);
    assert.match(prepared.html, /<p>Second paragraph &amp; &quot;quotes&quot;\.<\/p>/);

    const htmlCheck = inspectCardHtml(prepared.html, { checkUserCard: true });
    assert.equal(htmlCheck.leadPicture, undefined);
    assert.equal(htmlCheck.widthText, "1");
    const recordObj: Record<string, unknown> = { ...prepared.record };
    assert.equal(await findCardProblem(makeContext(["user-test-1"]), htmlCheck, recordObj, "user-test-1"), undefined);
    assert.equal(writeLineOfOrigin(recordObj), "Added by you on 2026-12-10");
  });

  test("prepares PNG, JPEG, WebP, and SVG panels with default width 2 and clean origin line", async () => {
    for (const [name, mimeType, dataBase64] of [
      ["blot.png", "image/png", TINY_PNG_BASE64],
      ["gel.jpg", "image/jpeg", TINY_JPEG_BASE64],
      ["microscopy.webp", "image/webp", TINY_WEBP_BASE64],
      ["diagram.svg", "image/svg+xml", CLEAN_SVG_BASE64],
    ] as const) {
      const prepared = prepareUserCard(
        {
          title: `Panel ${name}`,
          image: { name, mimeType, dataBase64 },
        },
        new Date(2026, 11, 10),
      );
      assert.equal(prepared.width, 2);
      assert.equal(prepared.record.imageName, name);
      assert.equal(prepared.record.note, undefined);
      assert.ok(prepared.html.includes(`<img src="data:${mimeType};base64,`));
      if (mimeType === "image/svg+xml") {
        // Missing xmlns is injected automatically so <img> data URI renders cleanly in Chromium.
        const match = /data:image\/svg\+xml;base64,([^"]+)/.exec(prepared.html);
        assert.ok(match);
        const decodedSvg = Buffer.from(match[1]!, "base64").toString("utf8");
        assert.match(decodedSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      }
      const htmlCheck = inspectCardHtml(prepared.html, { checkUserCard: true });
      assert.equal(htmlCheck.leadPicture, "image");
      const recordObj: Record<string, unknown> = { ...prepared.record };
      assert.equal(await findCardProblem(makeContext(["user-test-2"]), htmlCheck, recordObj, "user-test-2"), undefined);
      assert.equal(writeLineOfOrigin(recordObj), `Added by you on 2026-12-10, ${name}`);
    }
  });

  test("rejects magic-byte mismatches, path traversal in imageName, unsupported MIME types, invalid base64, and oversized images", () => {
    assert.throws(
      () => prepareUserCard({ title: "Wrong mime", image: { name: "fake.jpg", mimeType: "image/jpeg", dataBase64: TINY_PNG_BASE64 } }),
      InvalidUserCardRequest,
    );
    assert.throws(
      () => prepareUserCard({ title: "Wrong mime", image: { name: "fake.png", mimeType: "image/png", dataBase64: TINY_JPEG_BASE64 } }),
      InvalidUserCardRequest,
    );
    assert.throws(
      () =>
        prepareUserCard({
          title: "Wrong webp",
          image: { name: "fake.webp", mimeType: "image/webp", dataBase64: Buffer.from("not a webp").toString("base64") },
        }),
      InvalidUserCardRequest,
    );
    assert.throws(
      () => prepareUserCard({ title: "Wrong svg", image: { name: "fake.svg", mimeType: "image/svg+xml", dataBase64: TINY_PNG_BASE64 } }),
      InvalidUserCardRequest,
    );
    for (const badName of ["../../../etc/passwd.svg", "dir/plot.png", "dir\\plot.png", "..", ".", "bad\x00name.png", "bad\nname.png"]) {
      assert.throws(
        () => prepareUserCard({ title: "Bad name", image: { name: badName, mimeType: "image/png", dataBase64: TINY_PNG_BASE64 } }),
        InvalidUserCardRequest,
        `expected imageName ${JSON.stringify(badName)} to be rejected`,
      );
    }
    assert.equal(
      prepareUserCard({ title: "Double dot ok", image: { name: "fig..v2.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64 } }).record
        .imageName,
      "fig..v2.png",
    );
    assert.throws(
      () => prepareUserCard({ title: "Bad mime", image: { name: "anim.gif", mimeType: "image/gif", dataBase64: TINY_PNG_BASE64 } }),
      InvalidUserCardRequest,
    );
    assert.throws(
      () => prepareUserCard({ title: "Bad b64", image: { name: "a.png", mimeType: "image/png", dataBase64: "not!valid!b64" } }),
      InvalidUserCardRequest,
    );
    const oversizedBase64 = "A".repeat(Math.ceil((MAX_USER_CARD_IMAGE_BYTES + 3) / 3) * 4);
    assert.throws(
      () => prepareUserCard({ title: "Too big", image: { name: "huge.png", mimeType: "image/png", dataBase64: oversizedBase64 } }),
      InvalidUserCardRequest,
    );
  });

  test("strictly rejects unsafe and malformed SVGs while allowing safe Matplotlib imshow SVGs", () => {
    const unsafeSvgs = [
      // Scripts, event handlers, foreignObject, unsafe hrefs
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="alert(1)" width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><text>x</text></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><text>x</text></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/html,hi"><text>x</text></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://evil.example/x.png"/></svg>',
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="data:image/svg+xml;base64,${CLEAN_SVG_BASE64}"/></svg>`,
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html;base64,PGgxPmhpPC9oMT4="/></svg>',
      `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,${TINY_JPEG_BASE64}"/></svg>`,
      // Prefixed elements & non-standard prefixed attributes / namespace bindings
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:q="http://www.w3.org/1999/xlink"><a q:href="https://evil.example"><text>x</text></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><use xlink:href="#g"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xml:base="https://evil.example/"><rect width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:foo="https://evil.example"><rect width="10" height="10"/></svg>',
      // CSS escapes, @import, image-set(), and url() in arbitrary attributes
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.example/a.css");</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@\\69mport url("https://evil.example/a.css");</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill: u\\72l(https://evil.example/g.svg#a)" width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill: url(https://evil.example/g.svg#a)" width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>rect { background: image-set("https://evil.example/a.png" 1x); }</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>rect { background: -webkit-image-set("https://evil.example/a.png" 1x); }</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect cursor="url(https://evil.example/a.cur)" width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect cursor="url(#x)" width="10" height="10"/></svg>',
      // CSS comment-in-quoted-string bypasses (must all be rejected)
      '<svg xmlns="http://www.w3.org/2000/svg"><style>text{font-family:"/*"}rect{fill:url(https://evil.example/x#a)}/**/</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style=\'font-family:"/*";fill:url(https://evil.example/x#a);/**/\' width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@charset "/*";@import "https://evil.example/a.css";/**/</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@font-face{font-family:"/*";src:url(https://evil.example/f.woff)}/**/</style></svg>',
      // Malformed XML, DOCTYPE with subset / non-svg, XML entities, CDATA, processing instructions, animations
      '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>',
      '<!DOCTYPE html><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<!DOCTYPE svg [<!ENTITY xxe "boom">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[rect { fill: red; }]]></style></svg>',
      '<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="href" to="javascript:alert(1)"/></svg>',
    ];
    for (const svg of unsafeSvgs) {
      assert.throws(
        () =>
          prepareUserCard({
            title: "Unsafe SVG",
            image: { name: "bad.svg", mimeType: "image/svg+xml", dataBase64: Buffer.from(svg, "utf8").toString("base64") },
          }),
        InvalidUserCardRequest,
        `expected unsafe/malformed SVG to be rejected: ${svg}`,
      );
    }

    // Real default Matplotlib savefig() SVG (with DOCTYPE SVG 1.1, RDF <metadata>, xml:space, and imshow PNG <image>) passes,
    // with DOCTYPE and <metadata> stripped cleanly from the stored SVG.
    const safeMatplotlibImshowSvg = `<?xml version="1.0" encoding="utf-8" standalone="no"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns:xlink="http://www.w3.org/1999/xlink" width="100pt" height="50pt" viewBox="0 0 100 50" xmlns="http://www.w3.org/2000/svg" version="1.1" xml:lang="en">
  <metadata>
    <rdf:RDF xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cc="http://creativecommons.org/ns#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <cc:Work><dc:type rdf:resource="http://purl.org/dc/dcmitype/StillImage"/></cc:Work>
    </rdf:RDF>
  </metadata>
  <defs><linearGradient id="g"><stop offset="0" stop-color="#ff0000"/></linearGradient></defs>
  <rect width="100" height="50" style="fill: url(#g)"/>
  <use xlink:href="#g"/>
  <image width="10" height="10" xlink:href="data:image/png;base64,${TINY_PNG_BASE64}"/>
  <text x="5" y="15" xml:space="preserve">A &amp; B</text>
</svg>`;
    const ok = prepareUserCard({
      title: "Matplotlib imshow SVG",
      image: { name: "fig..v2.svg", mimeType: "image/svg+xml", dataBase64: Buffer.from(safeMatplotlibImshowSvg, "utf8").toString("base64") },
    });
    assert.equal(ok.record.imageName, "fig..v2.svg");
    const encodedMatch = /data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/.exec(ok.html);
    assert.ok(encodedMatch !== null);
    const storedSvg = Buffer.from(encodedMatch[1]!, "base64").toString("utf8");
    assert.equal(storedSvg.includes("<?xml"), false, "XML declaration must be stripped from normalized SVG");
    assert.equal(storedSvg.includes("<!DOCTYPE"), false);
    assert.equal(storedSvg.includes("<metadata"), false);
    assert.equal(storedSvg.includes("<rdf:RDF"), false);
    assert.equal(storedSvg.includes("data:image/png;base64,"), true);
  });

  test("rejects ISO-2022-JP and non-UTF-8 SVG declarations, illegal XML 1.0 C0 control characters, and deeply nested SVGs with generic SVG wording", () => {
    const iso2022JpBypass =
      '<?xml version="1.0" encoding="ISO-2022-JP"?>\n<svg xmlns="http://www.w3.org/2000/svg">\x1b$B<!--\x1b(B<script>alert(1)</script>--></svg>';
    const rejectedPayloads: [string, Buffer][] = [
      ["ISO-2022-JP ESC XSS bypass", Buffer.from(iso2022JpBypass, "utf8")],
      [
        "ISO-2022-JP encoding declaration without ESC",
        Buffer.from('<?xml version="1.0" encoding="ISO-2022-JP"?><svg xmlns="http://www.w3.org/2000/svg"/>', "utf8"),
      ],
      [
        "UTF-16 encoding declaration",
        Buffer.from('<?xml version="1.0" encoding="UTF-16"?><svg xmlns="http://www.w3.org/2000/svg"/>', "utf8"),
      ],
      [
        "Shift_JIS single-quoted encoding declaration",
        Buffer.from("<?xml version='1.0' encoding='Shift_JIS'?><svg xmlns='http://www.w3.org/2000/svg'/>", "utf8"),
      ],
      [
        "raw 0x1B ESC byte inside SVG",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>hi\x1bthere</text></svg>', "utf8"),
      ],
      [
        "raw 0x0B vertical tab C0 control byte",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>hi\x0bthere</text></svg>', "utf8"),
      ],
      [
        "raw 0x7F DEL control byte",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>hi\x7fthere</text></svg>', "utf8"),
      ],
      [
        "numeric entity for 0x1B ESC",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>&#x1b;</text></svg>', "utf8"),
      ],
      [
        "numeric entity for 0x7F DEL",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>&#127;</text></svg>', "utf8"),
      ],
    ];

    for (const [label, bytes] of rejectedPayloads) {
      assert.throws(
        () => validateAndNormalizeSvg(bytes),
        (error: unknown) => {
          assert.ok(error instanceof InvalidUserCardRequest, `expected InvalidUserCardRequest for ${label}`);
          assert.ok(error.message.startsWith("The SVG "), `expected generic "The SVG ..." wording, got: ${error.message}`);
          assert.ok(!error.message.includes("The uploaded SVG"), `unexpected "The uploaded SVG" wording: ${error.message}`);
          return true;
        },
        `expected ${label} to be rejected`,
      );
    }

    // Valid UTF-8 XML declaration (case-insensitive) is accepted and stripped on normalization.
    const utf8Declared = validateAndNormalizeSvg(
      Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="no"?><svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', "utf8"),
    );
    assert.equal(utf8Declared.includes("<?xml"), false);
    assert.ok(utf8Declared.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));

    // Deeply nested SVGs (300 and 5,000 nested <g> elements) are rejected cleanly without stack overflow.
    for (const depth of [300, 5_000]) {
      const deepSvg = `<svg xmlns="http://www.w3.org/2000/svg">${"<g>".repeat(depth)}<rect width="1" height="1"/>${"</g>".repeat(depth)}</svg>`;
      assert.throws(
        () => validateAndNormalizeSvg(Buffer.from(deepSvg, "utf8")),
        (error: unknown) => {
          assert.ok(error instanceof InvalidUserCardRequest, `expected InvalidUserCardRequest at depth ${depth}`);
          assert.match(error.message, /maximum nesting depth/i);
          return true;
        },
      );
    }
  });

  test("card-checker requires user-cards.json registration, skips user-only scans on non-user cards, and preserves computed/extracted rules", async () => {
    const userRecord = {
      kind: "user",
      agentProgram: "User",
      model: "",
      date: "2026-12-10",
      followUpQuestion: "",
    };

    // Custom non-Nature inline SVG passes for a registered user card.
    const customSvgHtml = `<!doctype html><html><body><svg viewBox="0 0 200 100"><rect width="200" height="100" fill="#ff00ff"/><text font-family="Comic Sans MS" font-size="24">Custom</text></svg><h1>Custom</h1></body></html>`;
    const agentInspect = inspectCardHtml(customSvgHtml);
    assert.equal("userCardProblem" in agentInspect, false);
    assert.equal("userCardChecked" in agentInspect, false);
    assert.ok(agentInspect.figureStyleProblem !== undefined);

    const userInspect = inspectCardHtml(customSvgHtml, { checkUserCard: true });
    assert.equal(await findCardProblem(makeContext(["user-custom-1"]), userInspect, userRecord, "user-custom-1"), undefined);

    // Unregistered card claiming kind: "user" is REJECTED (prevents agent forgery).
    const forgedProblem = await findCardProblem(makeContext([]), userInspect, userRecord, "forged-card");
    assert.match(forgedProblem ?? "", /not registered in user-cards\.json/);

    // Registered user card inspected without checkUserCard is also rejected fail-closed.
    const uncheckedProblem = await findCardProblem(makeContext(["user-custom-1"]), agentInspect, userRecord, "user-custom-1");
    assert.match(uncheckedProblem ?? "", /has not passed user-card HTML safety checks/);

    // The exact same SVG fails for a computed card (computed rules stay intact).
    const computedRecord = {
      kind: "computed",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-10",
      followUpQuestion: "Next?",
      code: "print(1)",
      inputFiles: ["data.csv"],
      packageVersions: { python: "3.12.0" },
    };
    const computedProblem = await findCardProblem(makeContext([]), agentInspect, computedRecord, "computed-1");
    assert.match(computedProblem ?? "", /shared figure style/);

    // Registered user card ID whose record is rewritten to another kind is also rejected.
    const rewrittenKindProblem = await findCardProblem(makeContext(["user-custom-1"]), userInspect, computedRecord, "user-custom-1");
    assert.match(rewrittenKindProblem ?? "", /registered in user-cards\.json as a user panel/);

    // Text-only passes for registered user card, fails for extracted card.
    const textOnlyHtml = "<!doctype html><html><body><h1>Note</h1><p>Body</p></body></html>";
    assert.equal(
      await findCardProblem(makeContext(["user-note-1"]), inspectCardHtml(textOnlyHtml, { checkUserCard: true }), userRecord, "user-note-1"),
      undefined,
    );
    const extractedRecord = {
      kind: "extracted",
      agentProgram: "Claude Code",
      model: "claude",
      date: "2026-12-10",
      followUpQuestion: "Next?",
      source: "paper.pdf",
      page: 1,
      figure: "Figure 1",
    };
    const extractedProblem = await findCardProblem(makeContext([]), inspectCardHtml(textOnlyHtml), extractedRecord, "extracted-1");
    assert.match(extractedProblem ?? "", /does not lead with a picture/);

    // Unsafe user cards are rejected by card-checker even when registered.
    for (const unsafeHtml of [
      "<!doctype html><html><body><h1>Hi</h1><script>alert(1)</script></body></html>",
      '<!doctype html><html><body><h1 onclick="alert(1)">Hi</h1></body></html>',
      '<!doctype html><html><body><img src="https://evil.example/a.png"><h1>Hi</h1></body></html>',
      '<!doctype html><html><body><a href="https://evil.example">link</a></body></html>',
      '<!doctype html><html><head><style>@import url("https://evil.example/a.css");</style></head><body><h1>Hi</h1></body></html>',
      '<!doctype html><html><head><style>a[title="/*"]{color:red}body{background:url(https://evil.example/a.png)}/**/</style></head><body><h1>Hi</h1></body></html>',
      '<!doctype html><html><head><style>body{background:\\75rl(https://evil.example/a.png)}</style></head><body><h1>Hi</h1></body></html>',
      '<!doctype html><html><head><style>body{background:image-set("https://evil.example/a.png" 1x)}</style></head><body><h1>Hi</h1></body></html>',
      '<!doctype html><html><body><svg><animate attributeName="x" to="1"/></svg><h1>Hi</h1></body></html>',
      '<!doctype html><html><body><svg><set attributeName="fill" to="red"/></svg><h1>Hi</h1></body></html>',
      '<!doctype html><html><body><audio></audio><h1>Hi</h1></body></html>',
      '<!doctype html><html><body><video></video><h1>Hi</h1></body></html>',
      "<!doctype html><html><body>   </body></html>",
    ]) {
      const problem = await findCardProblem(
        makeContext(["user-bad-1"]),
        inspectCardHtml(unsafeHtml, { checkUserCard: true }),
        userRecord,
        "user-bad-1",
      );
      assert.ok(problem !== undefined, `expected card-checker to reject: ${unsafeHtml}`);
    }

    // Exported helpers validateAndNormalizeSvg and stripCssComments work directly as shared primitives.
    const normalizedSvg = validateAndNormalizeSvg(Buffer.from(CLEAN_SVG, "utf8"));
    assert.match(normalizedSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.throws(
      () => validateAndNormalizeSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8")),
      InvalidUserCardRequest,
    );
    const stripped = stripCssComments('a[title="/*"] { color: red; } /* comment */ b { color: blue; }');
    assert.equal(stripped.unterminatedString, false);
    assert.equal(stripped.unclosedComment, false);
    assert.ok(stripped.stripped.includes('a[title="/*"]'));
    assert.ok(!stripped.stripped.includes("comment"));
  });

  test("run instruction protects kind: user panels and marks user-cards.json as app-owned", () => {
    const instruction = createRunInstruction(
      "Claude Code",
      "sonnet",
      new Date(2026, 11, 10),
      { interactionLogLines: 0, sources: ["paper.pdf"] },
      undefined,
      "run-logs/run.jsonl",
    );
    assert.match(instruction, /"kind": "user"/);
    assert.match(instruction, /NEVER overwrite, restyle, resize, or remove/i);
    assert.match(instruction, /user-cards\.json/);
  });
});

describe("POST /api/boards/:boardId/cards server endpoint", () => {
  let root: string;
  let boardsFolder: string;
  let server: RunningServer;
  let boardId: string;
  function apiFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(server.authHeaders)) {
      if (!headers.has(k)) headers.set(k, v);
    }
    return fetch(input, { ...init, headers });
  }

  let agentProgram: FakeAgentProgram;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "deep-dive-user-card-test-"));
    boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    const droppedDir = path.join(root, "dropped");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder), mkdir(droppedDir)]);
    const sourceFile = path.join(droppedDir, "paper.pdf");
    await writeFile(sourceFile, "%PDF-1.4 fake");
    const agentCards: FakeCard[] = [
      {
        id: "agent-card",
        html: '<!doctype html><html><head><meta name="card-width" content="1"></head><body><svg></svg><h1>Agent Card</h1></body></html>',
        record: {
          kind: "suggestion",
          agentProgram: "fake agent program",
          model: "fake-model",
          date: "2026-12-10",
          followUpQuestion: "Why?",
          reason: "Because.",
          link: "https://example.org/agent-card.pdf",
        },
      },
    ];
    agentProgram = new FakeAgentProgram(agentCards);
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(root, "settings.json"),
      rendererFolder: RENDERER_FOLDER,
      agentPrograms: [agentProgram],
      cardCheckIntervalMs: 10,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });
    const created = await apiFetch(new URL("/api/boards", server.url), {
      method: "POST",
      body: JSON.stringify({ name: "Custom Panels", sourcePaths: [sourceFile], interestLine: "" }),
    });
    assert.equal(created.status, 201);
    const board = (await created.json()) as BoardReport;
    boardId = board.id;
    // Wait for initial fake run to settle.
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = (await (await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}`, server.url))).json()) as BoardReport;
      if (current.run === null && !current.targetedRuns.some((run) => run.kind === "source-ingest" || run.kind === "start-up-questions")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  test("creates panels, writes user-cards.json, prepends card-order.json, preserves order across runs, and supports actions", async () => {
    const sseController = new AbortController();
    const sseResponse = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/events`, server.url), {
      signal: sseController.signal,
    });
    assert.equal(sseResponse.status, 200);
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const readNextSseBoard = async (): Promise<BoardReport> => {
      while (true) {
        const end = sseBuffer.indexOf("\n\n");
        if (end !== -1) {
          const chunk = sseBuffer.slice(0, end);
          sseBuffer = sseBuffer.slice(end + 2);
          return JSON.parse(chunk.slice("data: ".length)) as BoardReport;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("SSE stream closed early");
        sseBuffer += decoder.decode(value, { stream: true });
      }
    };

    try {
      const initialBoard = await readNextSseBoard();
      // The card of the source ingest of paper.pdf, then the card of the first analysis run.
      assert.equal(initialBoard.cards.length, 2);
      const ingestCardId = initialBoard.cards[0]!.id;
      assert.match(ingestCardId, /^s-[0-9a-f]{6}-paper$/);
      assert.equal(initialBoard.cards[1]?.id, "agent-card");

      // 1. Text-only panel (defaults to width 1).
      const textResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards`, server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Key Observation", note: "Paragraph 1.\n\nParagraph 2." }),
      });
      assert.equal(textResp.status, 201);
      const boardAfterText = (await textResp.json()) as BoardReport;
      assert.equal(boardAfterText.cards.length, 3);
      const textCard = boardAfterText.cards[0]!;
      assert.match(textCard.id, /^user-key-observation-[0-9a-f]{8}$/);
      assert.equal(textCard.width, 1);

      const sseAfterText = await readNextSseBoard();
      assert.equal(sseAfterText.cards[0]?.id, textCard.id);

      const cardHtmlResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards/${textCard.id}`, server.url));
      assert.equal(cardHtmlResp.status, 200);
      const cardHtml = await cardHtmlResp.text();
      assert.match(cardHtml, /<h1>Key Observation<\/h1>/);
      assert.match(cardHtml, /<p>Paragraph 1\.<\/p>/);
      assert.match(cardHtml, /<p>Paragraph 2\.<\/p>/);

      const recordResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards/${textCard.id}/record`, server.url));
      assert.equal(recordResp.status, 200);
      const recordReport = (await recordResp.json()) as CardRecordReport;
      assert.equal(recordReport.record.kind, "user");
      assert.equal(recordReport.record.agentProgram, "User");
      assert.equal(recordReport.record.model, "");
      assert.match(recordReport.lineOfOrigin, /^Added by you on \d{4}-\d{2}-\d{2}$/);

      // 2. PNG figure + text panel (defaults to width 2).
      const pngResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards`, server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Blot Figure",
          note: "Replicate 3 band intensity",
          image: { name: "blot.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64 },
        }),
      });
      assert.equal(pngResp.status, 201);
      const boardAfterPng = (await pngResp.json()) as BoardReport;
      const pngCard = boardAfterPng.cards[0]!;
      assert.equal(pngCard.width, 2);

      const pngRecord = (await (
        await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards/${pngCard.id}/record`, server.url))
      ).json()) as CardRecordReport;
      assert.match(pngRecord.lineOfOrigin, /^Added by you on \d{4}-\d{2}-\d{2}, blot\.png$/);

      // 3. JPEG + explicit width 3, and SVG panel.
      const jpegResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards`, server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Gel Photo",
          width: 3,
          image: { name: "gel.jpg", mimeType: "image/jpeg", dataBase64: TINY_JPEG_BASE64 },
        }),
      });
      assert.equal(jpegResp.status, 201);
      const jpegCard = ((await jpegResp.json()) as BoardReport).cards[0]!;
      assert.equal(jpegCard.width, 3);

      const svgResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards`, server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Vector Plot",
          image: { name: "plot.svg", mimeType: "image/svg+xml", dataBase64: CLEAN_SVG_BASE64 },
        }),
      });
      assert.equal(svgResp.status, 201);
      const svgCard = ((await svgResp.json()) as BoardReport).cards[0]!;
      assert.equal(svgCard.width, 2);

      // Verify user-cards.json and card-order.json on disk.
      const registeredUserCards = JSON.parse(await readFile(path.join(boardsFolder, boardId, USER_CARDS_FILE), "utf8")) as string[];
      assert.deepEqual(registeredUserCards, [textCard.id, pngCard.id, jpegCard.id, svgCard.id]);
      const order = JSON.parse(await readFile(path.join(boardsFolder, boardId, CARD_ORDER_FILE), "utf8")) as string[];
      assert.deepEqual(order, [svgCard.id, jpegCard.id, pngCard.id, textCard.id, ingestCardId, "agent-card"]);

      // Starting a subsequent agent run preserves existing user card IDs in card-order.json.
      const runResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/run`, server.url), { method: "POST" });
      assert.equal(runResp.status, 201);
      for (let attempt = 0; attempt < 100; attempt++) {
        const current = (await (await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}`, server.url))).json()) as BoardReport;
        if (current.run === null) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const orderAfterRun = JSON.parse(await readFile(path.join(boardsFolder, boardId, CARD_ORDER_FILE), "utf8")) as string[];
      assert.deepEqual(orderAfterRun, [svgCard.id, jpegCard.id, pngCard.id, textCard.id, ingestCardId, "agent-card"]);

      // Pin and thumbs-down actions work cleanly on user cards.
      const pinResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards/${textCard.id}/actions`, server.url), {
        method: "POST",
        body: JSON.stringify({ action: "pin" }),
      });
      assert.equal(pinResp.status, 200);
      const pinnedBoard = (await pinResp.json()) as BoardReport;
      assert.equal(pinnedBoard.cards[0]?.id, textCard.id);
      assert.equal(pinnedBoard.cards[0]?.pinned, true);

      const thumbDownResp = await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}/cards/${svgCard.id}/actions`, server.url), {
        method: "POST",
        body: JSON.stringify({ action: "thumbs-down" }),
      });
      assert.equal(thumbDownResp.status, 200);
      const afterRemove = (await thumbDownResp.json()) as BoardReport;
      assert.ok(!afterRemove.cards.some((c) => c.id === svgCard.id));
    } finally {
      sseController.abort();
      await reader.cancel().catch(() => {});
    }
  });

  test("rejects manually planted kind: user cards not in user-cards.json and refuses symlinked user-cards.json", async () => {
    const cardsDir = path.join(boardsFolder, boardId, CARDS_FOLDER);
    await writeFile(
      path.join(cardsDir, "forged-user-card.html"),
      '<!doctype html><html><head><meta name="card-width" content="1"></head><body><h1>Forged</h1><p>Planted by agent</p></body></html>\n',
    );
    await writeFile(
      path.join(cardsDir, "forged-user-card.json"),
      JSON.stringify({ kind: "user", agentProgram: "User", model: "", date: "2026-12-10", followUpQuestion: "" }) + "\n",
    );

    const board = (await (await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}`, server.url))).json()) as BoardReport;
    assert.ok(!board.cards.some((c) => c.id === "forged-user-card"), "forged kind: user card must be rejected");

    // Even if an attacker symlinks user-cards.json to an outside file naming forged-user-card, the server ignores the symlink.
    const outsideList = path.join(root, "evil-user-cards.json");
    await writeFile(outsideList, JSON.stringify(["forged-user-card"]) + "\n");
    await rm(path.join(boardsFolder, boardId, USER_CARDS_FILE), { force: true });
    await symlink(outsideList, path.join(boardsFolder, boardId, USER_CARDS_FILE));

    const boardAfterSymlink = (await (
      await apiFetch(new URL(`/api/boards/${encodeURIComponent(boardId)}`, server.url))
    ).json()) as BoardReport;
    assert.ok(!boardAfterSymlink.cards.some((c) => c.id === "forged-user-card"), "symlinked user-cards.json must never be followed");
  });

  test("rejects invalid payloads, traversal imageName, magic-byte mismatches, unsafe SVGs, oversized uploads, and missing boards", async () => {
    const endpoint = new URL(`/api/boards/${encodeURIComponent(boardId)}/cards`, server.url);
    const post = (body: unknown) =>
      apiFetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    assert.equal((await post({ title: "   ", note: "hello" })).status, 400);
    assert.equal((await post({ title: "No body" })).status, 400);
    assert.equal((await post({ title: "Empty note", note: "   " })).status, 400);
    assert.equal((await post({ title: "Bad width", note: "ok", width: 5 })).status, 400);
    assert.equal((await post({ title: "Bad width type", note: "ok", width: "2" })).status, 400);
    assert.equal(
      (await post({ title: "Traversal name", image: { name: "../../../etc/passwd.svg", mimeType: "image/svg+xml", dataBase64: CLEAN_SVG_BASE64 } })).status,
      400,
    );
    assert.equal(
      (await post({ title: "Mismatch", image: { name: "x.jpg", mimeType: "image/jpeg", dataBase64: TINY_PNG_BASE64 } })).status,
      400,
    );
    assert.equal(
      (
        await post({
          title: "Evil SVG",
          image: {
            name: "evil.svg",
            mimeType: "image/svg+xml",
            dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>').toString("base64"),
          },
        })
      ).status,
      400,
    );

    // Decoded image > 20 MiB but HTTP JSON body <= 28 MiB -> 400.
    const justOver20MiBBase64 = "A".repeat(Math.ceil((MAX_USER_CARD_IMAGE_BYTES + 3) / 3) * 4);
    const decodedOversizeResp = await post({
      title: "Over 20 MiB image",
      image: { name: "big.png", mimeType: "image/png", dataBase64: justOver20MiBBase64 },
    });
    assert.equal(decodedOversizeResp.status, 400);

    // HTTP body > MAX_USER_CARD_BODY_BYTES (28 MiB) -> 413 (server replies 413 + Connection: close immediately on headers).
    const hugeStatus = await new Promise<number>((resolve, reject) => {
      let settled = false;
      const req = httpRequest(
        endpoint,
        {
          method: "POST",
          headers: {
            ...server.authHeaders,
            "Content-Type": "application/json",
            "Content-Length": String(MAX_USER_CARD_BODY_BYTES + 1024),
          },
        },
        (res) => {
          res.resume();
          if (!settled) {
            settled = true;
            resolve(res.statusCode ?? 0);
          }
          req.destroy();
        },
      );
      req.on("error", (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
      req.flushHeaders();
    });
    assert.equal(hugeStatus, 413);

    // Unknown / traversal board ids -> 404.
    const missingBoardResp = await apiFetch(new URL("/api/boards/no-such-board/cards", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Note", note: "hello" }),
    });
    assert.equal(missingBoardResp.status, 404);

    const traversalResp = await apiFetch(new URL("/api/boards/..%2Fetc/cards", server.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Note", note: "hello" }),
    });
    assert.equal(traversalResp.status, 404);
  });
});
