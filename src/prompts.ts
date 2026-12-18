/**
 * 代码补全 / 生成的提示词拼装与模型输出清理（纯逻辑，可单测）。
 */

export interface InlinePromptInput {
  fileName: string;
  languageId: string;
  before: string;
  after: string;
}

export function buildInlinePrompt(input: InlinePromptInput): string {
  return [
    "You are a code completion engine inside an editor.",
    "Complete the code at the cursor position marked by <cursor/>.",
    "Rules:",
    "- Output ONLY the exact text to insert at the cursor. No explanation, no markdown code fences, no quotes.",
    "- Match the file's language, indentation and style.",
    "- Do not repeat code that already appears before or after the cursor.",
    "- Keep the completion short (at most a few lines). If nothing should be inserted, output nothing.",
    "",
    `File: ${input.fileName || "untitled"}`,
    `Language: ${input.languageId}`,
    "",
    "<before>",
    input.before,
    "</before>",
    "<cursor/>",
    "<after>",
    input.after,
    "</after>",
    "",
    "Text to insert at <cursor/>:",
  ].join("\n");
}

export interface EditPromptInput {
  instruction: string;
  selected: string;
  fileName: string;
  languageId: string;
  before?: string;
  after?: string;
}

export function buildEditPrompt(input: EditPromptInput): string {
  const context: string[] = [];
  if (input.before) context.push("<before>", input.before, "</before>");
  context.push("<code>", input.selected, "</code>");
  if (input.after) context.push("<after>", input.after, "</after>");
  return [
    "You are a coding assistant editing a file in an editor.",
    `File: ${input.fileName || "untitled"}`,
    `Language: ${input.languageId}`,
    "",
    "Task:",
    input.instruction,
    "",
    "Replace the content between <code> and </code> according to the task. If surrounding context is shown, use it to keep the change consistent, but output only the replacement code.",
    "Rules: output only the replacement code (no explanation, no markdown fences).",
    "",
    ...context,
    "",
    "Replacement code:",
  ].join("\n");
}

export interface GeneratePromptInput {
  instruction: string;
  fileName: string;
  languageId: string;
  before?: string;
  after?: string;
}

export function buildGeneratePrompt(input: GeneratePromptInput): string {
  const parts = [
    "You are a coding assistant generating code in an editor.",
    `File: ${input.fileName || "untitled"}`,
    `Language: ${input.languageId}`,
    "",
    "Task:",
    input.instruction,
  ];
  if (input.before || input.after) {
    parts.push(
      "",
      "Existing code around the insertion point (for context and style):",
      ...(input.before ? ["<before>", input.before, "</before>"] : []),
      ...(input.after ? ["<after>", input.after, "</after>"] : []),
      "",
      "Output only the code to insert at the cursor (no explanation, no markdown fences).",
    );
  } else {
    parts.push("", "Output only the code (no explanation, no markdown fences).");
  }
  return parts.join("\n");
}

/**
 * 清理模型给出的补全文本：去掉整段包裹的 markdown 代码围栏、<before>/<after> 标签，
 * 去掉开头多余的空行，保留有意义的缩进与行首空格。
 */
export function cleanCompletion(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n");
  // 去掉误加的 <before>...</before> 包裹
  text = text.replace(/^\s*<before>\n?/, "").replace(/\n?<\/before>\s*$/, "");
  text = text.replace(/^\s*<code>\n?/, "").replace(/\n?<\/code>\s*$/, "");

  const trimmed = text.trim();
  if (trimmed.startsWith("```")) {
    const lines = text.replace(/^\s+/, "").split("\n");
    if (lines[0].startsWith("```")) {
      lines.shift();
      if (lines.length > 0 && lines[lines.length - 1].trim().startsWith("```")) lines.pop();
      text = lines.join("\n");
    }
  }
  text = text.replace(/^\n+/, "");
  text = text.replace(/[ \t]+$/gm, "");
  text = text.replace(/\s+$/, "");
  return text;
}
