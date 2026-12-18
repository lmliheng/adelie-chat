/**
 * Adelie 服务端 HTTP/SSE 客户端（不依赖 vscode，可在 Node 与测试里直接用）。
 *
 * 两种凭据二选一：
 * - 账号密码走 `POST /api/auth/login` 拿 `penguin_session` cookie（服务端/网页版模式）；
 * - 本机 API 令牌（数据根里的 `api-token`，`Authorization: Bearer`，桌面端免密模式；
 *   服务端每次启动换新令牌，和 CLI / 工具子进程用的是同一个凭据）。
 * 之后调用同一组 REST/SSE 接口，所以侧栏看到的就是桌面数据：同一个服务端的项目、
 * 智能体、会话历史，消息也写回同一个会话。
 */

export interface AdelieUser {
  userId: string;
  isAdmin?: boolean;
  displayName?: string;
  [key: string]: unknown;
}

export interface ProjectSummary {
  projectId: string;
  name?: string;
  role?: string;
  [key: string]: unknown;
}

export interface AgentSummary {
  agentId: string;
  name?: string;
  description?: string;
  activeSessionCount?: number;
  [key: string]: unknown;
}

export interface SessionInfo {
  sessionId: string;
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string;
  status?: string;
  approvalMode?: string;
  thinkingLevel?: string;
  createdAt?: string;
  lastActiveAt?: string;
  pendingApprovalCount?: number;
  source?: string;
  archived?: boolean;
  [key: string]: unknown;
}

export interface ModelPricing {
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface ModelInfo {
  provider: string;
  modelId: string;
  displayName?: string;
  isDefault?: boolean;
  pricing?: ModelPricing;
  discount?: number;
  [key: string]: unknown;
}

export interface ModelsResponse {
  defaultModel?: { provider: string; modelId: string };
  models: ModelInfo[];
}

export interface ChatDefaults {
  approvalMode?: string;
  thinkingLevel?: string;
  workspace?: string;
  agentId?: string;
  [key: string]: unknown;
}

export interface SessionPatch {
  approvalMode?: string;
  thinkingLevel?: string;
  title?: string;
}

export interface OmniMessage {
  timestamp?: string;
  type: string;
  payload: Record<string, any>;
  origin?: string[];
  [key: string]: unknown;
}

export interface ServerEvent {
  type: string;
  [key: string]: any;
}

export interface UtilityCompletion {
  ok: boolean;
  text?: string;
  cause?: string;
  error?: string;
}

export class AdelieHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AdelieHttpError";
  }
}

export class AdelieAuthError extends AdelieHttpError {}

/** 调用方主动中止了流读取。 */
export class StreamAbortedError extends Error {
  constructor() {
    super("stream aborted");
    this.name = "StreamAbortedError";
  }
}

/** 流长时间没有任何数据（看门狗主动断开，调用方重连即可）。 */
export class StreamTimeoutError extends Error {
  constructor() {
    super("stream silent for too long");
    this.name = "StreamTimeoutError";
  }
}

export interface SseFrame {
  event: string;
  data: string;
  id: string | null;
}

/** 增量 SSE 解析器：一次推入任意分块的文本，返回完整的帧。 */
export class SseParser {
  private buffer = "";

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    // 统一换行（保留末尾孤立的 \r，等下一块拼上 \n 再处理）。
    this.buffer = this.buffer.replace(/\r\n/g, "\n");
    const frames: SseFrame[] = [];
    for (;;) {
      const sep = this.buffer.indexOf("\n\n");
      if (sep === -1) break;
      const block = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(sep + 2);
      const frame = parseBlock(block);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  finish(): SseFrame[] {
    if (this.buffer.trim() === "") {
      this.buffer = "";
      return [];
    }
    const frame = parseBlock(this.buffer);
    this.buffer = "";
    return frame ? [frame] : [];
  }
}

function parseBlock(block: string): SseFrame | null {
  let event = "message";
  const data: string[] = [];
  let id: string | null = null;
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const idx = line.indexOf(":");
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? "" : line.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id") id = value;
  }
  if (data.length === 0) return null;
  return { event, data: data.join("\n"), id };
}

export interface StreamOptions {
  signal?: AbortSignal;
  lastEventId?: string;
  /** 多久没有任何数据就判定连接已死（毫秒），默认 60 秒。 */
  silenceMs?: number;
  onOpen?: () => void;
  onFrame: (frame: SseFrame) => void;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

const COOKIE_RE = /(?:^|,\s*)penguin_session=([^;,\s]+)/;

function captureCookie(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = COOKIE_RE.exec(header);
  return m ? `penguin_session=${m[1]}` : null;
}

async function toHttpError(res: Response): Promise<AdelieHttpError> {
  let code = "";
  let message = `${res.status} ${res.statusText}`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body?.error?.message) message = body.error.message;
    if (body?.error?.code) code = body.error.code;
  } catch {
    // 不是 JSON 错误体，保留 HTTP 状态描述。
  }
  if (res.status === 401) return new AdelieAuthError(401, code || "unauthorized", message);
  return new AdelieHttpError(res.status, code, message);
}

/**
 * 规整服务端地址：去掉首尾空白和末尾斜杠。注意**不能**把 `localhost` 改写成 `127.0.0.1`：
 * Adelie 桌面端绑定本机回环时把 `localhost` 当作应用入口，把 `127.0.0.1` 当作预览隔离地址，
 * 用 `127.0.0.1` 访问 `/api/*` 会一律返回 401「The API is not served on the preview host.」。
 */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * 连 Adelie 用的 fetch。VS Code 的扩展宿主会把 `globalThis.fetch` 换成带代理/证书补丁的版本
 * （`@vscode/proxy-agent`）；当本机的系统代理设置被带进远端扩展宿主时，补丁会试图在远端连
 * 那个不存在的本机代理端口，结果连本机 Adelie 也报 `fetch failed`。扩展宿主打补丁前把原生
 * fetch 留在 `globalThis.__vscodeOriginalFetch`，这里优先用它直连，失败再用打补丁的版本兜底。
 */
export function fetchAdelie(input: string | URL, init?: RequestInit): Promise<Response> {
  const g = globalThis as { fetch: FetchLike; __vscodeOriginalFetch?: FetchLike };
  const original = g.__vscodeOriginalFetch;
  const patched = g.fetch;
  if (typeof original !== "function" || original === patched) {
    return Promise.resolve().then(() => patched(input, init));
  }
  return Promise.resolve()
    .then(() => original(input, init))
    .catch((err: unknown) => {
      if (init?.signal?.aborted) throw err;
      return patched(input, init);
    });
}

export class AdelieClient {
  readonly baseUrl: string;
  readonly cookie: string;
  readonly token: string;
  readonly userId: string;

  constructor(options: { baseUrl: string; cookie?: string; token?: string; userId?: string }) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.cookie = options.cookie ?? "";
    this.token = options.token ?? "";
    this.userId = options.userId ?? "";
    if (!this.cookie && !this.token) {
      throw new Error("AdelieClient 需要会话 cookie 或本机 API 令牌。");
    }
  }

  /** 每次请求带上的鉴权头：有令牌用 Bearer，否则用会话 cookie。 */
  private authHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : { Cookie: this.cookie };
  }

  /**
   * 用本机 API 令牌试探服务端：能读到 `/api/me` 就说明地址和令牌都对。
   * 连不上、超时或令牌不对都返回 null（自动发现时用来逐个候选地址试）。
   */
  static async probeToken(
    baseUrl: string,
    token: string,
    timeoutMs = 3000,
  ): Promise<{ user: AdelieUser; baseUrl: string } | null> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base || !token) return null;
    try {
      const res = await fetchAdelie(`${base}/api/me`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { user?: AdelieUser };
      return { user: body.user ?? { userId: "admin" }, baseUrl: base };
    } catch {
      return null;
    }
  }

  /** 登录并拿回可复用的会话 cookie 与用户信息。 */
  static async login(
    baseUrl: string,
    userId: string,
    password: string,
  ): Promise<{ cookie: string; user: AdelieUser; baseUrl: string }> {
    const base = normalizeBaseUrl(baseUrl);
    let res: Response;
    try {
      res = await fetchAdelie(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ userId, password }),
      });
    } catch (err) {
      throw new Error(`连不上 Adelie 服务端 ${base}：${describeAdelieError(err)}`);
    }
    if (!res.ok) throw await toHttpError(res);
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie().join(", ")
        : res.headers.get("set-cookie");
    const cookie = captureCookie(setCookies);
    if (!cookie) throw new Error("服务端登录成功但没有返回 penguin_session cookie。");
    const body = (await res.json()) as { user?: AdelieUser };
    return { cookie, user: body.user ?? { userId }, baseUrl: base };
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...this.authHeaders(),
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await fetchAdelie(this.baseUrl + path, {
        method: options.method ?? "GET",
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      if (options.signal?.aborted) throw new StreamAbortedError();
      throw err;
    }
    if (!res.ok) throw await toHttpError(res);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (text === "") return undefined as T;
    return JSON.parse(text) as T;
  }

  async listProjects(): Promise<ProjectSummary[]> {
    const res = await this.request<{ projects?: ProjectSummary[] }>("/api/projects");
    return res.projects ?? [];
  }

  async listAgents(projectId: string): Promise<AgentSummary[]> {
    const res = await this.request<{ agents?: AgentSummary[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/agents`,
    );
    return res.agents ?? [];
  }

  async listSessions(projectId: string, agentId: string): Promise<SessionInfo[]> {
    const res = await this.request<{ sessions?: SessionInfo[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/sessions?order=activity&limit=100`,
    );
    return res.sessions ?? [];
  }

  async createSession(
    projectId: string,
    agentId: string,
    workspace?: string,
    options: {
      provider?: string;
      modelId?: string;
      approvalMode?: string;
    } = {},
  ): Promise<SessionInfo> {
    const body: Record<string, unknown> = { client: "web" };
    if (workspace) body.workspace = workspace;
    if (options.provider && options.modelId) {
      body.provider = options.provider;
      body.modelId = options.modelId;
    }
    if (options.approvalMode) body.approvalMode = options.approvalMode;
    const res = await this.request<{ session: SessionInfo }>(
      `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/sessions`,
      { method: "POST", body },
    );
    return res.session;
  }

  async getSession(sessionId: string): Promise<SessionInfo> {
    const res = await this.request<{ session: SessionInfo }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
    );
    return res.session;
  }

  /** 更新会话的审批模式 / 思考等级 / 标题（服务端 `PATCH /api/sessions/:id`）。 */
  async updateSession(sessionId: string, patch: SessionPatch): Promise<SessionInfo> {
    const res = await this.request<{ session: SessionInfo }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: "PATCH", body: patch },
    );
    return res.session;
  }

  /**
   * 会话中途换模型（服务端 `POST /api/sessions/:id/switch-model`）。需要先压缩时服务端
   * 回 202，只带 sessionId，真正换完要再查一次会话。
   */
  async switchModel(
    sessionId: string,
    provider: string,
    modelId: string,
  ): Promise<{ session?: SessionInfo; sessionId?: string }> {
    return this.request<{ session?: SessionInfo; sessionId?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/switch-model`,
      { method: "POST", body: { provider, modelId } },
    );
  }

  /** 项目可用的模型列表与默认模型（服务端 `GET /api/projects/:p/models`）。 */
  async listModels(projectId: string): Promise<ModelsResponse> {
    const res = await this.request<Partial<ModelsResponse>>(
      `/api/projects/${encodeURIComponent(projectId)}/models`,
    );
    return {
      models: Array.isArray(res.models) ? res.models : [],
      ...(res.defaultModel ? { defaultModel: res.defaultModel } : {}),
    };
  }

  /** 新对话的默认审批模式 / 思考等级（服务端 `GET /api/projects/:p/chat-defaults`）。 */
  async getChatDefaults(projectId: string): Promise<ChatDefaults> {
    return this.request<ChatDefaults>(
      `/api/projects/${encodeURIComponent(projectId)}/chat-defaults`,
    );
  }

  async getMessages(sessionId: string): Promise<{ messages: OmniMessage[]; live?: { fragments?: OmniMessage[] } }> {
    const res = await this.request<{ messages?: OmniMessage[]; live?: { fragments?: OmniMessage[] } }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    );
    return { messages: res.messages ?? [], ...(res.live ? { live: res.live } : {}) };
  }

  async postTask(sessionId: string, text: string): Promise<{ sessionId: string; queued?: boolean }> {
    return this.request<{ sessionId: string; queued?: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/tasks`,
      { method: "POST", body: { input: [{ type: "text", text }], queueIfBusy: true } },
    );
  }

  async abortSession(sessionId: string): Promise<void> {
    await this.request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST",
      body: {},
    });
  }

  async approve(sessionId: string, toolCallId: string, decision: "allow" | "deny"): Promise<void> {
    await this.request<void>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(toolCallId)}`,
      { method: "POST", body: { decision } },
    );
  }

  /** 项目默认模型上的一次性纯文本补全（服务端 `POST /api/projects/:p/complete`，不需要会话）。 */
  async complete(
    projectId: string,
    prompt: string,
    maxTokens?: number,
    signal?: AbortSignal,
  ): Promise<UtilityCompletion> {
    const body: Record<string, unknown> = { prompt };
    if (maxTokens !== undefined) body.maxTokens = maxTokens;
    try {
      return await this.request<UtilityCompletion>(
        `/api/projects/${encodeURIComponent(projectId)}/complete`,
        { method: "POST", body, ...(signal ? { signal } : {}) },
      );
    } catch (err) {
      if (signal?.aborted) throw new StreamAbortedError();
      throw err;
    }
  }

  /**
   * 打开一个会话的 SSE 流（`GET /api/sessions/:id/stream`），按帧回调直到流结束或被中止。
   * 观看者需要自己处理重连（见 chat-view）。
   */
  async streamSession(sessionId: string, options: StreamOptions): Promise<void> {
    const silenceMs = options.silenceMs ?? 60_000;
    const ac = new AbortController();
    let timedOut = false;
    let callerAborted = false;

    const onCallerAbort = () => {
      callerAborted = true;
      ac.abort();
    };
    if (options.signal) {
      if (options.signal.aborted) throw new StreamAbortedError();
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    let lastHeard = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - lastHeard >= silenceMs) {
        timedOut = true;
        ac.abort();
      }
    }, Math.max(250, Math.min(1000, Math.floor(silenceMs / 4))));

    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      ...this.authHeaders(),
    };
    if (options.lastEventId) headers["Last-Event-ID"] = options.lastEventId;

    try {
      let res: Response;
      try {
        res = await fetchAdelie(`${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/stream`, {
          headers,
          signal: ac.signal,
        });
      } catch (err) {
        if (callerAborted) throw new StreamAbortedError();
        if (timedOut) throw new StreamTimeoutError();
        throw err;
      }
      if (!res.ok) throw await toHttpError(res);
      options.onOpen?.();
      if (!res.body) throw new Error("stream response has no body");
      lastHeard = Date.now();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          lastHeard = Date.now();
          const text = decoder.decode(value, { stream: true });
          for (const frame of parser.push(text)) options.onFrame(frame);
        }
        const tail = decoder.decode();
        if (tail) for (const frame of parser.push(tail)) options.onFrame(frame);
        for (const frame of parser.finish()) options.onFrame(frame);
      } catch (err) {
        if (callerAborted) throw new StreamAbortedError();
        if (timedOut) throw new StreamTimeoutError();
        throw err;
      } finally {
        reader.cancel().catch(() => undefined);
      }
    } finally {
      clearInterval(watchdog);
      options.signal?.removeEventListener("abort", onCallerAbort);
    }
  }
}

/** 把服务端错误翻译成一句给人看的话。 */
export function describeAdelieError(err: unknown): string {
  if (err instanceof AdelieHttpError) {
    if (err.status === 401) return "登录已过期，请重新登录 Adelie。";
    if (err.status === 404 && err.code === "" ) return "请求的接口不存在（如果服务端版本较旧，请先升级 Adelie 服务端）。";
    return err.message || `${err.status}`;
  }
  if (err instanceof StreamAbortedError) return "已取消。";
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const c = cause as { code?: unknown; message?: unknown } | undefined;
    const code = typeof c?.code === "string" ? c.code : "";
    const detail =
      typeof c?.message === "string" ? c.message : cause instanceof Error ? cause.message : "";
    if (detail && code) {
      return `${err.message}（${detail.includes(code) ? detail : `${code}: ${detail}`}）`;
    }
    if (detail) return `${err.message}（${detail}）`;
    if (code) return `${err.message}（${code}）`;
    return err.message;
  }
  return String(err);
}
