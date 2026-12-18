import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildEditPrompt,
  buildGeneratePrompt,
  buildInlinePrompt,
  cleanCompletion,
} from "../src/prompts";

test("inline prompt contains file, language, before/cursor/after", () => {
  const p = buildInlinePrompt({
    fileName: "src/a.ts",
    languageId: "typescript",
    before: "function add(a: number, b: number) {\n  return ",
    after: ";\n}",
  });
  assert.match(p, /File: src\/a\.ts/);
  assert.match(p, /Language: typescript/);
  assert.match(p, /<before>\nfunction add/);
  assert.match(p, /<cursor\/>/);
  assert.match(p, /<after>\n;\n\}/);
  assert.match(p, /Output ONLY the exact text to insert/);
});

test("edit prompt includes the instruction, selection and context", () => {
  const p = buildEditPrompt({
    instruction: "改成 async",
    selected: "function f() {}",
    fileName: "f.ts",
    languageId: "typescript",
    before: "// header",
    after: "// footer",
  });
  assert.match(p, /Task:\n改成 async/);
  assert.match(p, /<code>\nfunction f\(\) \{\}\n<\/code>/);
  assert.match(p, /<before>\n\/\/ header/);
  assert.match(p, /<after>\n\/\/ footer/);
});

test("generate prompt works with and without context", () => {
  const p1 = buildGeneratePrompt({ instruction: "写一个函数", fileName: "a.ts", languageId: "typescript" });
  assert.match(p1, /Task:\n写一个函数/);
  assert.doesNotMatch(p1, /<before>/);
  const p2 = buildGeneratePrompt({
    instruction: "补全",
    fileName: "a.ts",
    languageId: "typescript",
    before: "const a = ",
  });
  assert.match(p2, /<before>\nconst a = \n<\/before>/);
});

test("cleanCompletion strips code fences, wrappers and trailing spaces but keeps indentation", () => {
  assert.equal(cleanCompletion("```ts\nconst a = 1;\n```"), "const a = 1;");
  assert.equal(cleanCompletion("```\nfunction f() {\n  return 1;\n}\n```"), "function f() {\n  return 1;\n}");
  assert.equal(cleanCompletion("<before>\nfoo\n</before>"), "foo");
  assert.equal(cleanCompletion("\n\n  const x = 1;   \n\n"), "  const x = 1;");
  assert.equal(cleanCompletion("return a + b;"), "return a + b;");
  assert.equal(cleanCompletion("  indented();\n  next();"), "  indented();\n  next();");
});
