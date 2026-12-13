// The texts the user reads call a spec an "analysis plan": the built window and every text of the server code, apart
// from logs, the code name itself and the texts that only runs read.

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
/** The kind of a job and of a run in the API and the stored records. */
const SPEC_CODE_NAME = "spec";
/** Texts that only runs read, which keep the board folder's word. */
const ALLOWED_PLACES: readonly { file: string; text?: RegExp }[] = [
  { file: "src/server/run-instruction.ts" },
  // The refusals of the uv wrapper go to the commands of a run.
  { file: "src/server/python-environment.ts", text: /while a spec runs on this board|of a running spec run/ },
];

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

function findSpecWords(texts: readonly string[]): string[] {
  return texts.filter((text) => text !== SPEC_CODE_NAME && SPEC_WORD.test(text));
}

test('the built window says "analysis plan", never "spec"', async (t) => {
  if (!(await stat(RENDERER_BUNDLE).catch(() => undefined))?.isFile()) {
    t.skip("dist/renderer is not built yet; run npm run build first");
    return;
  }
  assert.deepEqual(findSpecWords(listTexts(await readFile(RENDERER_BUNDLE, "utf8"))), []);
});

test('the messages of the server say "analysis plan", never "spec", except in the texts that only runs read', async () => {
  const found: string[] = [];
  for (const folder of SERVER_CODE_FOLDERS) {
    for (const name of (await readdir(path.join(REPOSITORY_FOLDER, folder))).filter((name) => name.endsWith(".ts"))) {
      const file = `${folder}/${name}`;
      const texts = listTexts(stripTypeScriptTypes(await readFile(path.join(REPOSITORY_FOLDER, file), "utf8")));
      const places = ALLOWED_PLACES.filter((place) => place.file === file);
      found.push(...findSpecWords(texts).filter((text) => !places.some((place) => place.text?.test(text) ?? true)).map((text) => `${file}: ${text}`));
    }
  }
  assert.deepEqual(found, []);
});
