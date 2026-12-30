// Wording checks across the built renderer bundle and server code: user-facing copy uses v2
// terminology (never stale v1 "spec" or legacy "visual research board" wording).

import { parse } from "acorn";
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPOSITORY_FOLDER = fileURLToPath(new URL("..", import.meta.url));
const RENDERER_BUNDLE = path.join(REPOSITORY_FOLDER, "dist/renderer/app.js");
const SERVER_CODE_FOLDERS = ["src/server", "src/agent-programs", "src/shared", "src/main"];
/** "spec" or "specs" as a word: not part of a name such as "spec-modal", "SPEC_FILE" or "spec.md". */
const SPEC_WORD = /(?<![\w./-])specs?(?![\w/-]|\.\w)/i;
/** Legacy v1 board-era copy that should no longer appear in user-facing UI strings. */
const LEGACY_BOARD_COPY = /visual research board|drop files onto the board/i;

interface AstNode {
  type: string;
  [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

/** Returns the string literals and template texts of `source`, leaving out those inside console calls. */
function listTexts(source: string): string[] {
  const texts: string[] = [];
  const visit = (node: AstNode): void => {
    if (node.type === "CallExpression" && isAstNode(node.callee) && node.callee.type === "MemberExpression") {
      const object = node.callee.object;
      if (isAstNode(object) && object.type === "Identifier" && object.name === "console") return;
    }
    if (node.type === "Literal" && typeof node.value === "string") texts.push(node.value);
    if (node.type === "TemplateElement") texts.push((node.value as { raw: string }).raw);
    for (const child of Object.values(node)) {
      for (const item of Array.isArray(child) ? child : [child]) if (isAstNode(item)) visit(item);
    }
  };
  visit(parse(source, { ecmaVersion: "latest", sourceType: "module" }) as unknown as AstNode);
  return texts;
}

function findDisallowedRendererCopy(texts: readonly string[]): string[] {
  return texts.filter((text) => SPEC_WORD.test(text) || LEGACY_BOARD_COPY.test(text));
}

function findSpecWords(texts: readonly string[]): string[] {
  return texts.filter((text) => SPEC_WORD.test(text));
}

test("the built window uses v2 project wording, never legacy spec or board-drop copy", async (t) => {
  if (!(await stat(RENDERER_BUNDLE).catch(() => undefined))?.isFile()) {
    if (process.env.REQUIRE_UI_TESTS === "1") {
      throw new Error("REQUIRE_UI_TESTS=1: dist/renderer/app.js is missing; run npm run build first.");
    }
    t.skip("dist/renderer is not built yet; run npm run build first");
    return;
  }
  assert.deepEqual(findDisallowedRendererCopy(listTexts(await readFile(RENDERER_BUNDLE, "utf8"))), []);
});

test("server, shared, main, and agent-program strings never leak legacy spec wording", async () => {
  const found: string[] = [];
  for (const folder of SERVER_CODE_FOLDERS) {
    for (const name of (await readdir(path.join(REPOSITORY_FOLDER, folder))).filter((name) => name.endsWith(".ts"))) {
      const file = `${folder}/${name}`;
      const texts = listTexts(stripTypeScriptTypes(await readFile(path.join(REPOSITORY_FOLDER, file), "utf8")));
      found.push(...findSpecWords(texts).map((text) => `${file}: ${text}`));
    }
  }
  assert.deepEqual(found, []);
});
