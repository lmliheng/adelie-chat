/**
 * Adelie Chat — VS Code 扩展入口：
 * - 侧栏 Webview 对话（ChatViewProvider）
 * - 内联代码补全（InlineCompletionItemProvider）
 * - 生成代码 / 修改选中代码命令
 */
import * as vscode from "vscode";
import {
  AdelieHttpError,
  StreamAbortedError,
  describeAdelieError,
} from "./client";
import { ChatViewProvider } from "./chat-view";
import {
  buildEditPrompt,
  buildGeneratePrompt,
  buildInlinePrompt,
  cleanCompletion,
} from "./prompts";

const CONTEXT_CHARS_BEFORE = 4000;
const CONTEXT_CHARS_AFTER = 1200;
const ACTION_CONTEXT_BEFORE = 3000;
const ACTION_CONTEXT_AFTER = 800;

let warnedNoCompleteRoute = false;

function waitCancellable(ms: number, token: vscode.CancellationToken): Promise<void> {
  return new Promise((resolve) => {
    if (token.isCancellationRequested) return resolve();
    const timer = setTimeout(() => {
      sub.dispose();
      resolve();
    }, ms);
    const sub = token.onCancellationRequested(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

class AdelieInlineCompletionProvider implements vscode.InlineCompletionItemProvider {
  private cacheKey = "";
  private cacheText = "";

  constructor(private readonly chat: ChatViewProvider) {}

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionList | undefined> {
    const config = vscode.workspace.getConfiguration("adelieChat");
    if (!config.get<boolean>("inlineCompletion.enabled", true)) return undefined;
    if (!["file", "untitled", "vscode-remote"].includes(document.uri.scheme)) return undefined;
    if (
      context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic &&
      !config.get<boolean>("inlineCompletion.auto", true)
    ) {
      return undefined;
    }
    if (document.lineCount > 8000) return undefined;
    const fullText = document.getText();
    if (fullText.length > 400_000) return undefined;

    const delay = Math.max(0, config.get<number>("inlineCompletion.debounceMs", 350));
    if (delay > 0) {
      await waitCancellable(delay, token);
      if (token.isCancellationRequested) return undefined;
    }

    const backend = await this.chat.completionBackend();
    if (!backend || token.isCancellationRequested) return undefined;

    const offset = document.offsetAt(position);
    const before = fullText.slice(Math.max(0, offset - CONTEXT_CHARS_BEFORE), offset);
    const after = fullText.slice(offset, Math.min(fullText.length, offset + CONTEXT_CHARS_AFTER));
    const fileName = vscode.workspace.asRelativePath(document.uri, false);
    const prompt = buildInlinePrompt({
      fileName,
      languageId: document.languageId,
      before,
      after,
    });
    const maxTokens = config.get<number>("inlineCompletion.maxTokens", 160);
    const cacheKey = `${backend.projectId}|${document.uri.toString()}|${document.version}|${offset}`;
    if (cacheKey === this.cacheKey) {
      if (!this.cacheText) return undefined;
      return {
        items: [
          new vscode.InlineCompletionItem(
            this.cacheText,
            new vscode.Range(position, position),
          ),
        ],
      };
    }

    const ac = new AbortController();
    const sub = token.onCancellationRequested(() => ac.abort());
    try {
      const raw = await this.chat.completeOnce(
        backend.projectId,
        prompt,
        maxTokens,
        cacheKey,
        ac.signal,
      );
      if (token.isCancellationRequested) return undefined;
      let text = cleanCompletion(raw);
      text = this.removeDuplicatedPrefix(before, text);
      if (!text || text.includes("<before>") || text.includes("</after>")) return undefined;
      this.cacheKey = cacheKey;
      this.cacheText = text;
      return {
        items: [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))],
      };
    } catch (err) {
      if (!(err instanceof StreamAbortedError)) {
        this.noteFailure(err);
      }
      return undefined;
    } finally {
      sub.dispose();
    }
  }

  /** 有些模型会把光标前的最后一行再抄一遍，去掉这层重复。 */
  private removeDuplicatedPrefix(before: string, text: string): string {
    const nl = before.lastIndexOf("\n");
    const currentLinePrefix = before.slice(nl + 1);
    if (currentLinePrefix.length >= 8 && text.startsWith(currentLinePrefix)) {
      return text.slice(currentLinePrefix.length).replace(/^\n/, "");
    }
    return text;
  }

  private noteFailure(err: unknown): void {
    if (err instanceof AdelieHttpError && err.status === 404) {
      if (!warnedNoCompleteRoute) {
        warnedNoCompleteRoute = true;
        this.chat.outputLine(
          "[inline] 当前 Adelie 服务端没有补全接口 /api/projects/:p/complete（服务端版本较旧？）",
        );
      }
      return;
    }
    this.chat.outputLine(`[inline] ${describeAdelieError(err)}`);
  }
}

function getWorkspaceContext(
  editor: vscode.TextEditor,
  selection: vscode.Selection,
): { before: string; after: string; selected: string } {
  const doc = editor.document;
  const text = doc.getText();
  const start = doc.offsetAt(selection.start);
  const end = doc.offsetAt(selection.end);
  return {
    before: text.slice(Math.max(0, start - ACTION_CONTEXT_BEFORE), start),
    after: text.slice(end, Math.min(text.length, end + ACTION_CONTEXT_AFTER)),
    selected: selection.isEmpty ? "" : text.slice(start, end),
  };
}

async function runCompletionWithProgress(
  chat: ChatViewProvider,
  prompt: string,
  maxTokens: number,
  title: string,
): Promise<string | undefined> {
  const backend = await chat.completionBackend();
  if (!backend) return undefined;
  try {
    return await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (_progress, token) => {
        const ac = new AbortController();
        const sub = token.onCancellationRequested(() => ac.abort());
        try {
          const raw = await backend.client
            .complete(backend.projectId, prompt, maxTokens, ac.signal)
            .then((res) => {
              if (!res.ok) {
                throw new Error(res.error || `模型没有给出结果（${res.cause ?? "failed"}）`);
              }
              return res.text ?? "";
            });
          return cleanCompletion(raw);
        } finally {
          sub.dispose();
        }
      },
    );
  } catch (err) {
    if (err instanceof StreamAbortedError) return undefined;
    if (err instanceof AdelieHttpError && err.status === 404) {
      void vscode.window.showErrorMessage(
        "当前 Adelie 服务端还没有代码补全接口，请升级 Adelie 服务端（或先在侧栏把服务端指向已升级的测试实例）。",
      );
      return undefined;
    }
    void vscode.window.showErrorMessage(`Adelie：${describeAdelieError(err)}`);
    return undefined;
  }
}

async function generateCode(chat: ChatViewProvider, editOnly: boolean): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showErrorMessage("请先打开一个代码文件。");
    return;
  }
  const selection = editor.selection;
  const selected = selection.isEmpty ? "" : editor.document.getText(selection);
  if (editOnly && !selected) {
    void vscode.window.showErrorMessage("请先选中要修改的代码。");
    return;
  }
  const instruction = await vscode.window.showInputBox({
    prompt: editOnly ? "描述要怎么修改选中的代码" : "描述要生成或改写的代码",
    placeHolder: editOnly
      ? "例如：把这段改成 async/await，并补上错误处理"
      : "例如：写一个读取 JSON 文件并解析的函数",
  });
  if (!instruction || !instruction.trim()) return;

  const cfg = vscode.workspace.getConfiguration("adelieChat");
  const maxTokens = cfg.get<number>("codeCompletion.maxTokens", 2048);
  const fileName = vscode.workspace.asRelativePath(editor.document.uri, false);
  const context = getWorkspaceContext(editor, selection);

  let prompt: string;
  if (editOnly || (!selection.isEmpty && selected)) {
    prompt = buildEditPrompt({
      instruction: instruction.trim(),
      selected: selected || context.before,
      fileName,
      languageId: editor.document.languageId,
      ...(context.before ? { before: context.before } : {}),
      ...(context.after ? { after: context.after } : {}),
    });
  } else {
    prompt = buildGeneratePrompt({
      instruction: instruction.trim(),
      fileName,
      languageId: editor.document.languageId,
      ...(context.before ? { before: context.before } : {}),
      ...(context.after ? { after: context.after } : {}),
    });
  }

  const text = await runCompletionWithProgress(chat, prompt, maxTokens, "Adelie 正在生成…");
  if (!text) {
    if (text === "") void vscode.window.showWarningMessage("Adelie 没有返回内容。");
    return;
  }
  const ok = await editor.edit((builder) => {
    if (!selection.isEmpty) builder.replace(selection, text);
    else builder.insert(selection.active, text);
  });
  if (ok) {
    void vscode.window.setStatusBarMessage("Adelie 已写入编辑器（可撤销）", 4000);
  } else {
    void vscode.window.showErrorMessage("写入编辑器失败。");
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Adelie Chat");
  context.subscriptions.push(output);
  const chat = new ChatViewProvider(context, output);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, chat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(
      { pattern: "**" },
      new AdelieInlineCompletionProvider(chat),
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("adelieChat.focus", () =>
      vscode.commands.executeCommand("workbench.view.extension.adelieChat"),
    ),
    vscode.commands.registerCommand("adelieChat.login", () => chat.focusForLogin()),
    vscode.commands.registerCommand("adelieChat.logout", () => chat.logoutFromCommand()),
    vscode.commands.registerCommand("adelieChat.newSession", () => chat.newSessionFromCommand()),
    vscode.commands.registerCommand("adelieChat.refresh", () => chat.refreshFromCommand()),
    vscode.commands.registerCommand("adelieChat.generateCode", () => generateCode(chat, false)),
    vscode.commands.registerCommand("adelieChat.editSelection", () => generateCode(chat, true)),
  );

  // 未打开侧栏时也把已保存的登录状态加载出来，这样内联补全直接能用。
  void chat.initialize();
}

export function deactivate(): void {
  // 无需清理：资源随 context.subscriptions 释放。
}
