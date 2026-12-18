/**
 * OmniMessage / ServerEvent → 侧栏对话视图模型（纯逻辑，不依赖 vscode）。
 *
 * 规则与 Adelie Web 的流模型一致的地方：
 * - 只渲染主会话的消息，`origin` 非空的子智能体消息直接忽略；
 * - `partial_text` / `partial_thinking` 的 start/delta 维护正在生成的一条，
 *   随后的完整 `text` / `thinking` 消息替换同一条内容（不重复追加）；
 * - `tool_call` 以紧凑的一行显示（名称 + 参数预览），`approval_request` 进入待审批列表。
 */
import type { OmniMessage, ServerEvent } from "./client";

export type ChatItemKind = "user" | "assistant" | "thinking" | "tool" | "error";

export interface ChatItem {
  id: string;
  kind: ChatItemKind;
  text: string;
  name?: string;
  toolCallId?: string;
  streaming?: boolean;
  done?: boolean;
  /** 修订号：条目内容/流式状态每变一次加一，侧栏据此只重绘变化的条目。 */
  rev?: number;
}

export interface PendingApproval {
  toolCallId: string;
  name: string;
  arguments: string;
}

export interface TranscriptSnapshot {
  items: ChatItem[];
  running: boolean;
  status: string;
  pendingApprovals: PendingApproval[];
  /** 每次 reset/重建历史加一；侧栏看到代数变化才整屏重画。 */
  generation: number;
  title?: string;
}

const MAX_TOOL_ARGS = 600;

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

function isInternalUserText(payload: Record<string, any>): boolean {
  if (payload.sender && payload.sender !== "user") return true;
  const text = typeof payload.text === "string" ? payload.text : "";
  return (
    text.startsWith("[context_summary]") ||
    text.startsWith("[background_task_done]") ||
    text.startsWith("[user_steering]")
  );
}

export class Transcript {
  private items: ChatItem[] = [];
  private counter = 0;
  private generation = 0;
  private textItemId: string | null = null;
  private thinkingItemId: string | null = null;
  private readonly toolItems = new Map<string, ChatItem>();
  private pending = new Map<string, PendingApproval>();
  private running = false;
  private status = "idle";
  private title: string | undefined;

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  private findItem(id: string | null): ChatItem | undefined {
    if (id === null) return undefined;
    return this.items.find((it) => it.id === id);
  }

  private touch(item: ChatItem): void {
    item.rev = (item.rev ?? 0) + 1;
  }

  reset(): void {
    this.generation += 1;
    this.items = [];
    this.counter = 0;
    this.textItemId = null;
    this.thinkingItemId = null;
    this.toolItems.clear();
    this.pending = new Map();
    this.running = false;
    this.status = "idle";
    this.title = undefined;
  }

  /** 用历史消息重建视图模型（会先清空当前状态）。 */
  applyHistory(messages: OmniMessage[]): void {
    this.reset();
    for (const msg of messages) this.applyHistoryMessage(msg);
  }

  private applyHistoryMessage(msg: OmniMessage): void {
    if (msg.origin && msg.origin.length > 0) return;
    const p = msg.payload ?? {};
    switch (p.type) {
      case "text": {
        if (typeof p.text !== "string" || p.text.trim() === "") return;
        if (p.role === "user") {
          if (isInternalUserText(p)) return;
          this.items.push({ id: this.nextId("user"), kind: "user", text: p.text });
        } else if (p.role === "assistant") {
          this.items.push({ id: this.nextId("assist"), kind: "assistant", text: p.text });
        }
        return;
      }
      case "tool_call": {
        if (typeof p.tool_call_id !== "string") return;
        const item: ChatItem = {
          id: `tool-${p.tool_call_id}`,
          kind: "tool",
          name: typeof p.name === "string" ? p.name : "tool",
          text: clip(typeof p.arguments === "string" ? p.arguments : "", MAX_TOOL_ARGS),
          toolCallId: p.tool_call_id,
        };
        this.items.push(item);
        this.toolItems.set(p.tool_call_id, item);
        return;
      }
      case "tool_call_output": {
        if (typeof p.tool_call_id !== "string") return;
        const item = this.toolItems.get(p.tool_call_id);
        if (item) {
          item.done = true;
          this.touch(item);
        }
        return;
      }
      case "approval_decision": {
        if (typeof p.tool_call_id === "string") this.pending.delete(p.tool_call_id);
        return;
      }
      case "image_url":
      case "video_url": {
        if (p.role === "user") {
          this.items.push({
            id: this.nextId("user"),
            kind: "user",
            text: p.type === "video_url" ? "[视频]" : "[图片]",
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private applyPartialText(p: Record<string, any>): void {
    const eventType = p.event_type as string;
    const delta = typeof p.text === "string" ? p.text : "";
    if (eventType === "start") {
      const prev = this.findItem(this.textItemId);
      if (prev && prev.streaming) {
        prev.streaming = false;
        this.touch(prev);
      }
      const item: ChatItem = { id: this.nextId("assist"), kind: "assistant", text: delta, streaming: true };
      this.items.push(item);
      this.textItemId = item.id;
      return;
    }
    let item = this.findItem(this.textItemId);
    if (!item || !item.streaming) {
      item = { id: this.nextId("assist"), kind: "assistant", text: "", streaming: true };
      this.items.push(item);
      this.textItemId = item.id;
    }
    if (eventType === "delta") {
      item.text += delta;
      this.touch(item);
    }
    if (eventType === "stop") {
      item.streaming = false;
      this.touch(item);
    }
  }

  private applyCompleteText(p: Record<string, any>): void {
    if (p.role === "user") {
      if (typeof p.text !== "string" || p.text.trim() === "") return;
      if (isInternalUserText(p)) return;
      // 同一文本的本地回显不重复添加。
      const last = this.items[this.items.length - 1];
      if (last && last.kind === "user" && last.text === p.text) return;
      this.items.push({ id: this.nextId("user"), kind: "user", text: p.text });
      return;
    }
    if (p.role !== "assistant") return;
    const text = typeof p.text === "string" ? p.text : "";
    if (text.trim() === "") return;
    const open = this.findItem(this.textItemId);
    if (open) {
      open.text = text;
      open.streaming = false;
      this.touch(open);
      this.textItemId = null;
    } else {
      this.items.push({ id: this.nextId("assist"), kind: "assistant", text });
    }
  }

  private applyPartialThinking(p: Record<string, any>): void {
    const eventType = p.event_type as string;
    const delta = typeof p.thinking === "string" ? p.thinking : "";
    if (eventType === "start") {
      const prev = this.findItem(this.thinkingItemId);
      if (prev && prev.streaming) {
        prev.streaming = false;
        this.touch(prev);
      }
      const item: ChatItem = { id: this.nextId("think"), kind: "thinking", text: delta, streaming: true };
      this.items.push(item);
      this.thinkingItemId = item.id;
      return;
    }
    let item = this.findItem(this.thinkingItemId);
    if (!item || !item.streaming) {
      item = { id: this.nextId("think"), kind: "thinking", text: "", streaming: true };
      this.items.push(item);
      this.thinkingItemId = item.id;
    }
    if (eventType === "delta") {
      item.text += delta;
      this.touch(item);
    }
    if (eventType === "stop") {
      item.streaming = false;
      this.touch(item);
    }
  }

  private applyCompleteThinking(p: Record<string, any>): void {
    const text = typeof p.thinking === "string" ? p.thinking : "";
    if (text.trim() === "") return;
    const open = this.findItem(this.thinkingItemId);
    if (open) {
      open.text = text;
      open.streaming = false;
      this.touch(open);
      this.thinkingItemId = null;
    } else {
      this.items.push({ id: this.nextId("think"), kind: "thinking", text });
    }
  }

  private applyPartialToolCall(p: Record<string, any>): void {
    const id = typeof p.tool_call_id === "string" ? p.tool_call_id : "";
    if (!id) return;
    const eventType = p.event_type as string;
    const args = typeof p.arguments === "string" ? p.arguments : "";
    let item = this.toolItems.get(id);
    if (!item) {
      item = {
        id: `tool-${id}`,
        kind: "tool",
        name: typeof p.name === "string" && p.name ? p.name : "tool",
        text: "",
        toolCallId: id,
        streaming: true,
      };
      this.items.push(item);
      this.toolItems.set(id, item);
      // 使用带前缀的稳定 id，并保证与已存在项不冲突
      item.id = `tool-${id}`;
    }
    let changed = false;
    if (typeof p.name === "string" && p.name && p.name !== item.name) {
      item.name = p.name;
      changed = true;
    }
    if (eventType === "start") {
      item.text = clip(args, MAX_TOOL_ARGS);
      changed = true;
    } else if (eventType === "delta") {
      item.text = clip(item.text + args, MAX_TOOL_ARGS);
      changed = true;
    }
    if (eventType === "stop") {
      item.streaming = false;
      changed = true;
    }
    if (changed) this.touch(item);
  }

  private applyCompleteToolCall(p: Record<string, any>): void {
    const id = typeof p.tool_call_id === "string" ? p.tool_call_id : "";
    if (!id) return;
    const args = typeof p.arguments === "string" ? clip(p.arguments, MAX_TOOL_ARGS) : "";
    const name = typeof p.name === "string" && p.name ? p.name : "tool";
    const existing = this.toolItems.get(id);
    if (existing) {
      existing.name = name;
      existing.text = args;
      existing.streaming = false;
      this.touch(existing);
    } else {
      const item: ChatItem = {
        id: `tool-${id}`,
        kind: "tool",
        name,
        text: args,
        toolCallId: id,
      };
      this.items.push(item);
      this.toolItems.set(id, item);
    }
  }

  applyMessage(msg: OmniMessage): void {
    if (msg.origin && msg.origin.length > 0) return;
    const p = msg.payload ?? {};
    if (msg.type === "model_msg" || p.type?.startsWith?.("partial_") === true) {
      switch (p.type) {
        case "partial_text":
          this.applyPartialText(p);
          return;
        case "partial_thinking":
          this.applyPartialThinking(p);
          return;
        case "partial_tool_call":
          this.applyPartialToolCall(p);
          return;
        case "partial_tool_call_output":
          return;
        case "text":
          this.applyCompleteText(p);
          return;
        case "thinking":
          this.applyCompleteThinking(p);
          return;
        case "tool_call":
          this.applyCompleteToolCall(p);
          return;
        case "tool_call_output": {
          if (typeof p.tool_call_id === "string") {
            const item = this.toolItems.get(p.tool_call_id);
            if (item) {
              item.done = true;
              item.streaming = false;
            }
          }
          return;
        }
        default:
          return;
      }
    }
    if (msg.type === "event_msg") {
      if (p.type === "approval_decision" && typeof p.tool_call_id === "string") {
        this.pending.delete(p.tool_call_id);
      }
      return;
    }
  }

  /** 处理服务端事件；返回 "resync" 表示客户端需要重新拉一次历史。 */
  applyServerEvent(ev: ServerEvent): "ok" | "resync" {
    switch (ev.type) {
      case "approval_request": {
        const toolCall = ev.toolCall as OmniMessage | undefined;
        const p = toolCall?.payload ?? {};
        const toolCallId = typeof p.tool_call_id === "string" ? p.tool_call_id : "";
        if (!toolCallId) return "ok";
        this.pending.set(toolCallId, {
          toolCallId,
          name: typeof p.name === "string" ? p.name : "tool",
          arguments: clip(typeof p.arguments === "string" ? p.arguments : "", 1200),
        });
        return "ok";
      }
      case "task_state": {
        const state = typeof ev.state === "string" ? ev.state : "idle";
        this.status = state;
        this.running = state === "running" || state === "compacting";
        if (state === "idle") this.pending.clear();
        return "ok";
      }
      case "session_title": {
        if (typeof ev.title === "string") this.title = ev.title;
        return "ok";
      }
      case "resync_required":
        return "resync";
      default:
        return "ok";
    }
  }

  /** 用户点了审批按钮后立即从待审批列表移除（乐观更新）。 */
  resolveApproval(toolCallId: string): void {
    this.pending.delete(toolCallId);
  }

  setTitle(title: string | undefined): void {
    this.title = title;
  }

  clearError(): void {
    // 预留：错误条目由错误提示区显示，不进入对话流。
  }

  snapshot(): TranscriptSnapshot {
    return {
      items: this.items.map((it) => ({ ...it })),
      running: this.running,
      status: this.status,
      pendingApprovals: [...this.pending.values()].map((p) => ({ ...p })),
      generation: this.generation,
      ...(this.title !== undefined ? { title: this.title } : {}),
    };
  }
}
