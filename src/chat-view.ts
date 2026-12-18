/**
 * 侧栏 Webview：显示 Adelie 的项目 / 智能体 / 会话（与桌面版同一服务端数据），
 * 流式渲染当前会话，并转发用户操作到 AdelieClient。
 */
import { randomBytes } from "node:crypto";
import * as os from "node:os";
import * as vscode from "vscode";
import {
  AdelieAuthError,
  AdelieClient,
  AdelieHttpError,
  StreamAbortedError,
  describeAdelieError,
  normalizeBaseUrl,
} from "./client";
import { discoverLocalTokens, tokenFileCandidates } from "./local-auth";
import type {
  AdelieUser,
  AgentSummary,
  OmniMessage,
  ProjectSummary,
  ServerEvent,
  SessionInfo,
  SseFrame,
} from "./client";
import { Transcript } from "./transcript";

const COOKIE_KEY = "adelieChat.cookie";
const TOKEN_KEY = "adelieChat.localToken";
const STATE_SERVER = "adelieChat.serverUrl";
const DEFAULT_SERVER_URL = "http://localhost:4000";
const STATE_USER = "adelieChat.user";
const STATE_PROJECT = "adelieChat.projectId";
const STATE_AGENT = "adelieChat.agentId";
const STATE_SESSION = "adelieChat.sessionId";

interface ViewState {
  serverUrl: string;
  loggedIn: boolean;
  user: AdelieUser | null;
  loginError: string;
  error: string;
  projects: Array<{ projectId: string; name?: string }>;
  agents: Array<{ agentId: string; name?: string; description?: string }>;
  sessions: Array<{
    sessionId: string;
    title?: string;
    status?: string;
    lastActiveAt?: string;
  }>;
  selectedProjectId: string;
  selectedAgentId: string;
  selectedSessionId: string;
  transcript: ReturnType<Transcript["snapshot"]>;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = "adelieChat.sidebar";

  private webviewView: vscode.WebviewView | undefined;
  private client: AdelieClient | null = null;
  private authMode: "cookie" | "token" | null = null;
  private user: AdelieUser | null = null;
  private serverUrl: string;
  private projects: ProjectSummary[] = [];
  private agents: AgentSummary[] = [];
  private sessions: SessionInfo[] = [];
  private selectedProjectId = "";
  private selectedAgentId = "";
  private selectedSessionId = "";
  private transcript = new Transcript();
  private streamAbort: AbortController | null = null;
  private streamGen = 0;
  private streamSessionId = "";
  private postTimer: ReturnType<typeof setTimeout> | undefined;
  private error = "";
  private loginError = "";
  private initPromise: Promise<void> | undefined;
  private reconnecting = false;
  private discoverNote = "";
  private loadedOnce = false;
  private lastCacheKey = "";
  private lastCacheValue = "";

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {
    const config = vscode.workspace.getConfiguration("adelieChat");
    const saved = this.context.globalState.get<string>(STATE_SERVER) ?? "";
    this.serverUrl = normalizeBaseUrl(
      this.explicitServerUrl() ||
        saved ||
        config.get<string>("serverUrl", DEFAULT_SERVER_URL) ||
        DEFAULT_SERVER_URL,
    );
    this.selectedProjectId = this.context.globalState.get<string>(STATE_PROJECT) ?? "";
    this.selectedAgentId = this.context.globalState.get<string>(STATE_AGENT) ?? "";
    this.selectedSessionId = this.context.globalState.get<string>(STATE_SESSION) ?? "";
  }

  private ensureInit(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        if (this.client) return;
        const user = this.context.globalState.get<AdelieUser>(STATE_USER);
        const cookie = await this.context.secrets.get(COOKIE_KEY);
        if (cookie && user) {
          this.authMode = "cookie";
          this.client = new AdelieClient({
            baseUrl: this.serverUrl,
            cookie,
            userId: user.userId,
          });
          this.user = user;
          return;
        }
        const token = await this.context.secrets.get(TOKEN_KEY);
        if (token && user) {
          this.authMode = "token";
          this.client = new AdelieClient({
            baseUrl: this.serverUrl,
            token,
            userId: user.userId,
          });
          this.user = user;
          return;
        }
        // 没有存过的凭据：看看这台机器上有没有 Adelie 桌面端的数据根，有令牌就直接连上。
        await this.discoverAndConnect(false);
      })();
    }
    return this.initPromise;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.webviewView = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((msg: unknown) => {
      void this.onWebviewMessage(msg as Record<string, any>);
    });
    webviewView.onDidDispose(() => {
      if (this.webviewView === webviewView) this.webviewView = undefined;
    });
  }

  private setError(message: string): void {
    this.error = message;
  }

  private async handleError(err: unknown): Promise<void> {
    if (err instanceof AdelieAuthError) {
      if (this.authMode === "token") {
        // 本机令牌每次服务端启动都会换新：重新从数据根读一份再试一次。
        if (await this.discoverAndConnect(false)) {
          this.loadedOnce = true;
          await this.loadAll();
          this.schedulePost(true);
          return;
        }
        await this.clearLogin(
          "本机令牌已失效（Adelie 重启后会换新令牌），也没能重新读到新的令牌，请重新连接。",
        );
        return;
      }
      await this.clearLogin("登录已过期，请重新登录。");
      return;
    }
    this.logError("request", err, this.serverUrl);
    // 本机桌面端重启后端口可能变化（桌面端每次可能挑新端口），连不上时按数据根的
    // server.lock / api-token 重新发现一次，桌面端换了端口也能自己跟过去；
    // 账号密码模式也试一次，本机开着桌面端就直接切到免密连接。
    let note = "";
    if (
      !(err instanceof AdelieHttpError) &&
      !(err instanceof StreamAbortedError) &&
      !this.reconnecting
    ) {
      this.reconnecting = true;
      try {
        if (await this.discoverAndConnect(false)) {
          this.loadedOnce = true;
          await this.loadAll();
          this.schedulePost(true);
          return;
        }
      } finally {
        this.reconnecting = false;
      }
      note = this.discoverNote;
    }
    let message = describeAdelieError(err);
    if (!(err instanceof AdelieHttpError) && this.serverUrl) {
      message = `${message}\n（服务端：${this.serverUrl}）`;
    }
    if (note) message = `${message}\n（本机 Adelie：${note}）`;
    this.setError(message);
    this.schedulePost(true);
  }

  /** 把完整错误（含 cause / 堆栈）写进「Adelie Chat」输出面板，方便远程排障。 */
  private logError(context: string, err: unknown, extra?: string): void {
    const stamp = new Date().toISOString();
    const suffix = extra ? ` (${extra})` : "";
    if (!(err instanceof Error)) {
      this.output.appendLine(`${stamp} [${context}] ${String(err)}${suffix}`);
      return;
    }
    this.output.appendLine(`${stamp} [${context}] ${err.name}: ${err.message}${suffix}`);
    const cause = (err as { cause?: unknown }).cause;
    if (cause) {
      const c = cause as { name?: unknown; code?: unknown; message?: unknown };
      const code = typeof c?.code === "string" && c.code ? ` [${c.code}]` : "";
      const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
      this.output.appendLine(`  cause: ${detail}${code}`);
    }
    if (err.stack) {
      for (const line of err.stack.split("\n").slice(1)) {
        this.output.appendLine(`  ${line.trim()}`);
      }
    }
  }

  /** 清掉所有会话相关的内存状态（项目/智能体/会话选择、消息记录、流）。 */
  private resetConversationState(keepSelection = false): void {
    this.closeStream();
    this.projects = [];
    this.agents = [];
    this.sessions = [];
    if (!keepSelection) {
      this.selectedProjectId = "";
      this.selectedAgentId = "";
      this.selectedSessionId = "";
    }
    this.transcript.reset();
    this.loadedOnce = false;
  }

  private async clearLogin(message?: string): Promise<void> {
    this.resetConversationState();
    this.client = null;
    this.authMode = null;
    this.user = null;
    this.loginError = message ?? "";
    await this.context.secrets.delete(COOKIE_KEY);
    await this.context.secrets.delete(TOKEN_KEY);
    await this.context.globalState.update(STATE_USER, undefined);
    await this.context.globalState.update(STATE_SERVER, undefined);
    this.serverUrl = this.explicitServerUrl() || DEFAULT_SERVER_URL;
    this.schedulePost(true);
  }

  /** 用户在 settings.json 里显式写过的 `adelieChat.serverUrl`（不是默认值）；没写返回空串。 */
  private explicitServerUrl(): string {
    const inspected = vscode.workspace
      .getConfiguration("adelieChat")
      .inspect<string>("serverUrl");
    const value =
      inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
    return typeof value === "string" && value.trim() !== "" ? normalizeBaseUrl(value) : "";
  }

  /** `adelieChat.tokenFile` 设置值与默认数据根一起交给发现逻辑。 */
  private localTokenOptions(): { tokenFile?: string; env: NodeJS.ProcessEnv; homedir: string } {
    const tokenFile = vscode.workspace.getConfiguration("adelieChat").get<string>("tokenFile", "");
    return {
      ...(tokenFile && tokenFile.trim() ? { tokenFile } : {}),
      env: process.env,
      homedir: os.homedir(),
    };
  }

  /** 用本机 API 令牌连接指定服务端；成功则记住令牌并设为当前会话。 */
  private async connectWithToken(baseUrl: string, token: string, load: boolean): Promise<boolean> {
    const base = normalizeBaseUrl(baseUrl);
    const probe = await AdelieClient.probeToken(base, token);
    if (!probe) {
      this.output.appendLine(`[connect] ${new Date().toISOString()} 探测 ${base} 失败：连不上，或返回非 200（令牌不对，或 127.0.0.1 被桌面端当作预览地址拒绝）`);
      return false;
    }
    this.output.appendLine(`[connect] ${new Date().toISOString()} 已连上 ${probe.baseUrl}（${probe.user.userId}）`);
    this.loginError = "";
    this.serverUrl = probe.baseUrl;
    this.user = probe.user;
    this.authMode = "token";
    await this.context.secrets.store(TOKEN_KEY, token);
    await this.context.secrets.delete(COOKIE_KEY);
    await this.context.globalState.update(STATE_SERVER, probe.baseUrl);
    await this.context.globalState.update(STATE_USER, probe.user);
    this.client = new AdelieClient({
      baseUrl: probe.baseUrl,
      token,
      userId: probe.user.userId,
    });
    this.resetConversationState(!load);
    if (load) {
      this.loadedOnce = true;
      await this.loadAll();
      this.schedulePost(true);
    }
    return true;
  }

  /**
   * 免密连接本机 Adelie 桌面端/服务端：读数据根里的 `api-token`，用 `server.lock`
   * 里记的端口（没有锁时退回当前配置的服务端地址）试 `/api/me`，成功后即以该令牌工作。
   */
  private async discoverAndConnect(load: boolean): Promise<boolean> {
    const sources = discoverLocalTokens(this.localTokenOptions());
    this.discoverNote = "";
    if (sources.length === 0) {
      const looked = tokenFileCandidates(this.localTokenOptions())
        .map((c) => c.tokenFile)
        .join("、");
      this.discoverNote = `没找到 api-token，查过 ${looked}`;
      this.output.appendLine(`[connect] ${new Date().toISOString()} 没找到本机 api-token（查过 ${looked}）`);
    }
    for (const source of sources) {
      this.output.appendLine(
        `[connect] ${new Date().toISOString()} 读到本机令牌 ${source.tokenFile}，server.lock 端口 ${source.port ?? "无"}`,
      );
    }
    const tried = new Set<string>();
    for (const source of sources) {
      const bases: string[] = [];
      if (source.port !== null) {
        // 桌面端把 localhost 当作应用入口、127.0.0.1 当作预览隔离地址（/api 返回 401），
        // 所以 localhost 必须原样试，不能改成 127.0.0.1；[::1] 兜底。
        bases.push(
          `http://localhost:${source.port}`,
          `http://127.0.0.1:${source.port}`,
          `http://[::1]:${source.port}`,
        );
      }
      bases.push(this.serverUrl);
      for (const base of bases) {
        const key = normalizeBaseUrl(base);
        if (!key || tried.has(key)) continue;
        tried.add(key);
        if (await this.connectWithToken(key, source.token, load)) return true;
      }
      const ports = source.port !== null ? `端口 ${source.port}` : "没有 server.lock 端口";
      this.discoverNote = `读到令牌 ${source.tokenFile}（${ports}）但连不上，请确认桌面端已启动`;
    }
    if (sources.length > 0 && !this.discoverNote) {
      this.discoverNote = "本机令牌探测失败，请确认桌面端已启动";
    }
    return false;
  }

  /** 手动粘贴的令牌：先试表单里的服务端地址，再试本机数据根锁里的端口。 */
  private async connectWithPastedToken(serverUrl: string, token: string): Promise<boolean> {
    const bases: string[] = [serverUrl];
    for (const source of discoverLocalTokens(this.localTokenOptions())) {
      if (source.port !== null) {
        bases.push(
          `http://localhost:${source.port}`,
          `http://127.0.0.1:${source.port}`,
          `http://[::1]:${source.port}`,
        );
      }
    }
    const tried = new Set<string>();
    for (const base of bases) {
      const key = normalizeBaseUrl(base);
      if (!key || tried.has(key)) continue;
      tried.add(key);
      if (await this.connectWithToken(key, token, true)) return true;
    }
    return false;
  }

  private async onWebviewMessage(msg: Record<string, any>): Promise<void> {
    await this.ensureInit();
    switch (msg?.type) {
      case "ready": {
        if (this.client && !this.loadedOnce) {
          this.loadedOnce = true;
          await this.loadAll();
        }
        this.schedulePost(true);
        return;
      }
      case "login": {
        const serverUrl = typeof msg.serverUrl === "string" ? msg.serverUrl : this.serverUrl;
        const userId = typeof msg.userId === "string" ? msg.userId.trim() : "";
        const password = typeof msg.password === "string" ? msg.password : "";
        if (!serverUrl.trim() || !userId || !password) {
          this.loginError = "请填写服务端地址、账号和密码。";
          this.schedulePost(true);
          return;
        }
        await this.doLogin(serverUrl, userId, password);
        return;
      }
      case "tokenLogin": {
        const token = typeof msg.token === "string" ? msg.token.trim() : "";
        const serverUrl =
          typeof msg.serverUrl === "string" && msg.serverUrl.trim()
            ? msg.serverUrl.trim()
            : this.serverUrl;
        const ok = token
          ? await this.connectWithPastedToken(serverUrl, token)
          : await this.discoverAndConnect(true);
        if (!ok) {
          this.loginError = token
            ? "这个令牌连不上 Adelie 服务端，请检查服务端地址和令牌。"
            : "没找到本机 Adelie 桌面端的令牌（默认在 ~/.adelie/data/api-token），也可能桌面端没在运行。可以在 Adelie 设置里查看或复制本机令牌，或改用账号密码。";
          this.schedulePost(true);
        }
        return;
      }
      case "logout":
        await this.clearLogin();
        return;
      case "selectProject":
        await this.selectProject(String(msg.projectId ?? ""));
        return;
      case "selectAgent":
        await this.selectAgent(String(msg.agentId ?? ""));
        return;
      case "selectSession":
        await this.selectSession(String(msg.sessionId ?? ""));
        return;
      case "newSession":
        await this.newSession();
        return;
      case "refresh":
        await this.refresh();
        return;
      case "send":
        await this.sendMessage(String(msg.text ?? ""));
        return;
      case "abort":
        await this.abortCurrent();
        return;
      case "approve":
        await this.approve(String(msg.toolCallId ?? ""), msg.decision === "allow" ? "allow" : "deny");
        return;
      case "copy":
        if (typeof msg.text === "string") await vscode.env.clipboard.writeText(msg.text);
        return;
      default:
        return;
    }
  }

  private async doLogin(serverUrl: string, userId: string, password: string): Promise<void> {
    this.loginError = "";
    try {
      const result = await AdelieClient.login(serverUrl, userId, password);
      this.serverUrl = result.baseUrl;
      this.user = result.user;
      this.authMode = "cookie";
      await this.context.secrets.store(COOKIE_KEY, result.cookie);
      await this.context.secrets.delete(TOKEN_KEY);
      await this.context.globalState.update(STATE_SERVER, result.baseUrl);
      await this.context.globalState.update(STATE_USER, result.user);
      this.client = new AdelieClient({
        baseUrl: result.baseUrl,
        cookie: result.cookie,
        userId: result.user.userId,
      });
      this.resetConversationState();
      this.loadedOnce = true;
      await this.loadAll();
      this.schedulePost(true);
    } catch (err) {
      this.logError("login", err, normalizeBaseUrl(serverUrl));
      this.loginError = describeAdelieError(err);
      this.schedulePost(true);
    }
  }

  private async loadAll(): Promise<void> {
    if (!this.client) return;
    try {
      this.projects = await this.client.listProjects();
      if (
        !this.selectedProjectId ||
        !this.projects.some((p) => p.projectId === this.selectedProjectId)
      ) {
        this.selectedProjectId = this.projects[0]?.projectId ?? "";
      }
      await this.context.globalState.update(STATE_PROJECT, this.selectedProjectId);
      await this.loadAgents();
    } catch (err) {
      await this.handleError(err);
    }
  }

  private async loadAgents(): Promise<void> {
    if (!this.client) return;
    if (!this.selectedProjectId) {
      this.agents = [];
      this.selectedAgentId = "";
      this.sessions = [];
      this.selectedSessionId = "";
      return;
    }
    try {
      this.agents = await this.client.listAgents(this.selectedProjectId);
      if (
        !this.selectedAgentId ||
        !this.agents.some((a) => a.agentId === this.selectedAgentId)
      ) {
        this.selectedAgentId = this.agents[0]?.agentId ?? "";
      }
      await this.context.globalState.update(STATE_AGENT, this.selectedAgentId);
      await this.loadSessions();
    } catch (err) {
      await this.handleError(err);
    }
  }

  private async loadSessions(): Promise<void> {
    if (!this.client) return;
    if (!this.selectedProjectId || !this.selectedAgentId) {
      this.sessions = [];
      this.selectedSessionId = "";
      this.transcript.reset();
      return;
    }
    try {
      this.sessions = await this.client.listSessions(
        this.selectedProjectId,
        this.selectedAgentId,
      );
      if (
        this.selectedSessionId &&
        !this.sessions.some((s) => s.sessionId === this.selectedSessionId)
      ) {
        this.selectedSessionId = "";
      }
      if (!this.selectedSessionId && this.sessions.length > 0) {
        this.selectedSessionId = this.sessions[0]!.sessionId;
      }
      await this.context.globalState.update(STATE_SESSION, this.selectedSessionId);
      if (this.selectedSessionId && this.streamSessionId !== this.selectedSessionId) {
        await this.openSession(this.selectedSessionId);
      }
      this.schedulePost(true);
    } catch (err) {
      await this.handleError(err);
    }
  }

  private async selectProject(projectId: string): Promise<void> {
    if (!projectId || projectId === this.selectedProjectId) return;
    this.selectedProjectId = projectId;
    this.selectedAgentId = "";
    this.selectedSessionId = "";
    this.closeStream();
    this.transcript.reset();
    await this.context.globalState.update(STATE_PROJECT, projectId);
    await this.loadAgents();
    this.schedulePost(true);
  }

  private async selectAgent(agentId: string): Promise<void> {
    if (!agentId || agentId === this.selectedAgentId) return;
    this.selectedAgentId = agentId;
    this.selectedSessionId = "";
    this.closeStream();
    this.transcript.reset();
    await this.context.globalState.update(STATE_AGENT, agentId);
    await this.loadSessions();
    this.schedulePost(true);
  }

  private async selectSession(sessionId: string): Promise<void> {
    if (!sessionId) {
      this.selectedSessionId = "";
      this.closeStream();
      this.transcript.reset();
      await this.context.globalState.update(STATE_SESSION, "");
      this.schedulePost(true);
      return;
    }
    if (sessionId === this.selectedSessionId && this.streamSessionId === sessionId) return;
    await this.openSession(sessionId);
  }

  private async newSession(): Promise<boolean> {
    if (!this.client) return false;
    if (!this.selectedProjectId || !this.selectedAgentId) {
      this.setError("请先选择项目和智能体。");
      this.schedulePost(true);
      return false;
    }
    try {
      const workspace = this.currentWorkspacePath();
      let session: SessionInfo;
      try {
        session = await this.client.createSession(
          this.selectedProjectId,
          this.selectedAgentId,
          workspace,
        );
      } catch (err) {
        // 服务端看不到这个工作区目录（扩展与 Adelie 不在同一台机器）时退回临时工作区。
        if (workspace && err instanceof AdelieHttpError && err.status === 400) {
          session = await this.client.createSession(
            this.selectedProjectId,
            this.selectedAgentId,
          );
        } else {
          throw err;
        }
      }
      this.sessions = [session, ...this.sessions.filter((s) => s.sessionId !== session.sessionId)];
      this.selectedSessionId = session.sessionId;
      this.error = "";
      await this.context.globalState.update(STATE_SESSION, session.sessionId);
      await this.openSession(session.sessionId);
      return true;
    } catch (err) {
      await this.handleError(err);
      return false;
    }
  }

  private currentWorkspacePath(): string | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const fsPath = folder?.uri?.fsPath;
    return folder?.uri?.scheme === "file" && fsPath ? fsPath : undefined;
  }

  private closeStream(): void {
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.streamGen += 1;
    this.streamSessionId = "";
  }

  private async openSession(sessionId: string): Promise<void> {
    if (!this.client) return;
    this.closeStream();
    const gen = this.streamGen;
    const client = this.client;
    this.selectedSessionId = sessionId;
    this.streamSessionId = sessionId;
    this.error = "";
    await this.context.globalState.update(STATE_SESSION, sessionId);
    this.transcript.reset();
    const row = this.sessions.find((s) => s.sessionId === sessionId);
    this.transcript.setTitle(row?.title);
    this.schedulePost(true);

    const ac = new AbortController();
    this.streamAbort = ac;

    let historyReady = false;
    let buffering = true;
    let resyncing = false;
    const buffered: SseFrame[] = [];

    const process = (frame: SseFrame): void => {
      if (gen !== this.streamGen) return;
      if (frame.event === "ping") return;
      try {
        if (frame.event === "server_event" || frame.event === "server-event") {
          const ev = JSON.parse(frame.data) as ServerEvent;
          if (ev.type === "resync_required") {
            void resync();
            return;
          }
          this.transcript.applyServerEvent(ev);
          if (ev.type === "session_title" && typeof ev.title === "string") {
            const s = this.sessions.find((x) => x.sessionId === sessionId);
            if (s) s.title = ev.title;
          } else if (ev.type === "task_state" && typeof ev.state === "string") {
            const s = this.sessions.find((x) => x.sessionId === sessionId);
            if (s) s.status = ev.state;
          }
          this.schedulePost();
        } else {
          const omni = JSON.parse(frame.data) as OmniMessage;
          this.transcript.applyMessage(omni);
          this.schedulePost();
        }
      } catch {
        // 忽略解析不了的帧
      }
    };

    const resync = async (): Promise<void> => {
      if (resyncing || gen !== this.streamGen) return;
      resyncing = true;
      buffering = true;
      try {
        const data = await client.getMessages(sessionId);
        if (gen !== this.streamGen) return;
        this.transcript.applyHistory(data.messages);
        if (data.live?.fragments) {
          for (const frag of data.live.fragments) this.transcript.applyMessage(frag);
        }
        const replay = buffered.splice(0);
        buffering = false;
        for (const f of replay) {
          if (buffering) buffered.push(f);
          else process(f);
        }
        this.schedulePost(true);
      } catch (err) {
        buffering = false;
        if (gen === this.streamGen) await this.handleError(err);
      } finally {
        resyncing = false;
      }
    };

    const onFrame = (frame: SseFrame): void => {
      if (gen !== this.streamGen) return;
      if (!historyReady || buffering) {
        buffered.push(frame);
        return;
      }
      process(frame);
    };

    // 先连 SSE，历史到达前的帧先缓冲，再回放（与 Web 端的 connect-first 流程一致）。
    void this.streamLoop(client, sessionId, gen, ac.signal, onFrame);

    try {
      const data = await client.getMessages(sessionId);
      if (gen !== this.streamGen) return;
      this.transcript.applyHistory(data.messages);
      if (data.live?.fragments) {
        for (const frag of data.live.fragments) this.transcript.applyMessage(frag);
      }
    } catch (err) {
      if (gen === this.streamGen) await this.handleError(err);
    }
    if (gen !== this.streamGen) return;
    historyReady = true;
    buffering = false;
    const replay = buffered.splice(0);
    for (const f of replay) {
      if (buffering) buffered.push(f);
      else process(f);
    }
    this.schedulePost(true);
  }

  private async streamLoop(
    client: AdelieClient,
    sessionId: string,
    gen: number,
    signal: AbortSignal,
    onFrame: (frame: SseFrame) => void,
  ): Promise<void> {
    let lastEventId = "";
    let backoff = 300;
    while (!signal.aborted && gen === this.streamGen) {
      try {
        await client.streamSession(sessionId, {
          signal,
          ...(lastEventId ? { lastEventId } : {}),
          onOpen: () => {
            backoff = 300;
          },
          onFrame: (frame) => {
            if (frame.id) lastEventId = frame.id;
            onFrame(frame);
          },
        });
        backoff = 300;
      } catch (err) {
        if (gen !== this.streamGen || signal.aborted) return;
        if (err instanceof StreamAbortedError) return;
        if (err instanceof AdelieHttpError) {
          if (err.status === 401) {
            await this.clearLogin("登录已过期，请重新登录。");
            return;
          }
          if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
            if (gen === this.streamGen) {
              this.setError(
                err.status === 404
                  ? "会话不存在，可能已在 Adelie 里被删除。"
                  : describeAdelieError(err),
              );
              this.schedulePost(true);
            }
            return;
          }
        }
      }
      // 连接断开或长时间无数据：等一会儿带上 Last-Event-ID 重连。
      await sleep(backoff, signal);
      backoff = Math.min(backoff * 2, 5000);
    }
  }

  private async sendMessage(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed || !this.client) return;
    try {
      if (!this.selectedSessionId) {
        const ok = await this.newSession();
        if (!ok || !this.selectedSessionId) {
          await this.webviewView?.webview.postMessage({ type: "sendFailed" });
          return;
        }
      }
      if (this.streamSessionId !== this.selectedSessionId) {
        await this.openSession(this.selectedSessionId);
      }
      await this.client.postTask(this.selectedSessionId, trimmed);
      this.error = "";
      await this.webviewView?.webview.postMessage({ type: "sent" });
      this.schedulePost(true);
    } catch (err) {
      await this.handleError(err);
      await this.webviewView?.webview.postMessage({ type: "sendFailed" });
    }
  }

  private async abortCurrent(): Promise<void> {
    if (!this.client || !this.selectedSessionId) return;
    try {
      await this.client.abortSession(this.selectedSessionId);
    } catch (err) {
      await this.handleError(err);
    }
  }

  private async approve(toolCallId: string, decision: "allow" | "deny"): Promise<void> {
    if (!this.client || !this.selectedSessionId || !toolCallId) return;
    try {
      await this.client.approve(this.selectedSessionId, toolCallId, decision);
      this.transcript.resolveApproval(toolCallId);
      this.schedulePost(true);
    } catch (err) {
      await this.handleError(err);
    }
  }

  private async refresh(): Promise<void> {
    if (!this.client) return;
    try {
      const [projects, agents] = await Promise.all([
        this.client.listProjects(),
        this.selectedProjectId ? this.client.listAgents(this.selectedProjectId) : [],
      ]);
      this.projects = projects;
      if (!projects.some((p) => p.projectId === this.selectedProjectId)) {
        this.selectedProjectId = projects[0]?.projectId ?? "";
      }
      this.agents = agents;
      if (!agents.some((a) => a.agentId === this.selectedAgentId)) {
        this.selectedAgentId = agents[0]?.agentId ?? "";
      }
      await this.loadSessions();
      if (this.selectedSessionId && this.streamSessionId === this.selectedSessionId) {
        // 手动刷新时顺便拉一次历史（流保持不动）
        const data = await this.client.getMessages(this.selectedSessionId);
        if (this.selectedSessionId && this.streamSessionId === this.selectedSessionId) {
          this.transcript.applyHistory(data.messages);
          if (data.live?.fragments) {
            for (const frag of data.live.fragments) this.transcript.applyMessage(frag);
          }
        }
      }
      this.error = "";
      this.schedulePost(true);
    } catch (err) {
      await this.handleError(err);
    }
  }

  private buildState(): ViewState {
    return {
      serverUrl: this.serverUrl,
      loggedIn: this.client !== null,
      user: this.user,
      loginError: this.loginError,
      error: this.error,
      projects: this.projects.map((p) => ({ projectId: p.projectId, ...(p.name ? { name: p.name } : {}) })),
      agents: this.agents.map((a) => ({
        agentId: a.agentId,
        ...(a.name ? { name: a.name } : {}),
        ...(a.description ? { description: a.description } : {}),
      })),
      sessions: this.sessions.map((s) => ({
        sessionId: s.sessionId,
        ...(s.title ? { title: s.title } : {}),
        ...(s.status ? { status: s.status } : {}),
        ...(s.lastActiveAt ? { lastActiveAt: s.lastActiveAt } : {}),
      })),
      selectedProjectId: this.selectedProjectId,
      selectedAgentId: this.selectedAgentId,
      selectedSessionId: this.selectedSessionId,
      transcript: this.transcript.snapshot(),
    };
  }

  private schedulePost(immediate = false): void {
    if (!this.webviewView) return;
    if (immediate) {
      if (this.postTimer) {
        clearTimeout(this.postTimer);
        this.postTimer = undefined;
      }
      void this.postState();
      return;
    }
    if (this.postTimer) return;
    this.postTimer = setTimeout(() => {
      this.postTimer = undefined;
      void this.postState();
    }, 70);
  }

  private async postState(): Promise<void> {
    if (!this.webviewView) return;
    try {
      await this.webviewView.webview.postMessage({ type: "state", state: this.buildState() });
    } catch {
      // webview 已销毁
    }
  }

  /** 供命令与内联补全拿「已登录客户端 + 当前项目」；未登录时弹出提示并聚焦侧栏。 */
  async completionBackend(): Promise<{ client: AdelieClient; projectId: string } | null> {
    await this.ensureInit();
    if (!this.client) {
      const choice = await vscode.window.showInformationMessage(
        "尚未连接 Adelie，请先在侧栏连接桌面端或登录服务端。",
        "打开侧栏",
      );
      if (choice) await vscode.commands.executeCommand("workbench.view.extension.adelieChat");
      return null;
    }
    if (!this.projects.length) {
      try {
        this.projects = await this.client.listProjects();
        if (!this.selectedProjectId || !this.projects.some((p) => p.projectId === this.selectedProjectId)) {
          this.selectedProjectId = this.projects[0]?.projectId ?? "";
        }
      } catch (err) {
        void vscode.window.showErrorMessage(`Adelie：${describeAdelieError(err)}`);
        return null;
      }
    }
    const projectId = this.selectedProjectId || this.projects[0]?.projectId || "";
    if (!projectId) {
      void vscode.window.showErrorMessage("Adelie 里没有可用的项目，请先创建项目。");
      return null;
    }
    return { client: this.client, projectId };
  }

  /** 在命令面板触发「登录」时，把焦点带到侧栏并让输入框准备好。 */
  async focusForLogin(): Promise<void> {
    await vscode.commands.executeCommand("workbench.view.extension.adelieChat");
    await this.webviewView?.show?.(true);
  }

  /** 启动时静默读取已保存的登录状态，不触发界面弹窗。 */
  async initialize(): Promise<void> {
    await this.ensureInit();
  }

  async refreshFromCommand(): Promise<void> {
    await this.ensureInit();
    await this.refresh();
  }

  async logoutFromCommand(): Promise<void> {
    await this.ensureInit();
    await this.clearLogin();
  }

  async newSessionFromCommand(): Promise<void> {
    await this.ensureInit();
    await vscode.commands.executeCommand("workbench.view.extension.adelieChat");
    await this.newSession();
  }

  /** 触发一次补全，带简单的同位置缓存，避免 VS Code 重复询问同一位置。 */
  async completeOnce(
    projectId: string,
    prompt: string,
    maxTokens: number,
    cacheKey: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (cacheKey && cacheKey === this.lastCacheKey) return this.lastCacheValue;
    const backend = this.client;
    if (!backend) return "";
    try {
      const result = await backend.complete(projectId, prompt, maxTokens, signal);
      if (!result.ok || typeof result.text !== "string") {
        this.output.appendLine(
          `[complete] 模型没有给出结果：${result.cause ?? "failed"} ${result.error ?? ""}`,
        );
        return "";
      }
      if (cacheKey) {
        this.lastCacheKey = cacheKey;
        this.lastCacheValue = result.text;
      }
      return result.text;
    } catch (err) {
      if (!(err instanceof StreamAbortedError)) {
        this.output.appendLine(`[complete] 请求失败：${describeAdelieError(err)}`);
      }
      throw err;
    }
  }

  outputLine(line: string): void {
    this.output.appendLine(line);
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("base64");
    const pkg = this.context.extension?.packageJSON as { version?: string } | undefined;
    const version = pkg?.version ?? "";
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} https: data:`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
:root {
  --bg: var(--vscode-sideBar-background, var(--vscode-editor-background));
  --fg: var(--vscode-foreground);
  --muted: var(--vscode-descriptionForeground);
  --border: var(--vscode-panel-border, rgba(128,128,128,.28));
  --hairline: var(--vscode-widget-border, rgba(128,128,128,.18));
  --input-bg: var(--vscode-input-background);
  --input-fg: var(--vscode-input-foreground);
  --btn: var(--vscode-button-background);
  --btn-fg: var(--vscode-button-foreground);
  --btn-hover: var(--vscode-button-hoverBackground);
  --danger: var(--vscode-errorForeground, #e5534b);
  --code-bg: var(--vscode-textCodeBlock-background, rgba(128,128,128,.14));
  --bubble-user: var(--vscode-textBlockQuote-background, rgba(0,122,204,.14));
  --surface: rgba(128,128,128,.08);
  --surface-hover: rgba(128,128,128,.16);
  --focus: var(--vscode-focusBorder);
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); height: 100%; }
body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size, 13px);
  line-height: 1.5;
  display: flex; flex-direction: column; height: 100vh; overflow: hidden;
}
.hidden { display: none !important; }
.muted { color: var(--muted); }
button {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.18));
  color: var(--vscode-button-secondaryForeground, var(--fg));
  border: 1px solid transparent; border-radius: 6px; padding: 4px 10px; cursor: pointer;
  font: inherit; line-height: 1.35; min-height: 26px; white-space: nowrap;
  transition: background .12s ease, border-color .12s ease;
}
button:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.28)); }
button.primary { background: var(--btn); color: var(--btn-fg); }
button.primary:hover { background: var(--btn-hover); }
button.danger { color: var(--danger); }
button:disabled { opacity: .5; cursor: default; }
button.icon-btn {
  width: 26px; height: 26px; padding: 0; min-height: 26px; border: 0; border-radius: 6px;
  background: transparent; color: var(--muted);
}
button.icon-btn:hover { background: var(--surface-hover); color: var(--fg); }
button.soft-btn {
  background: transparent; color: var(--fg);
  border: 1px solid var(--border); border-radius: 5px;
  padding: 2px 8px; min-height: 26px; font-size: 12px;
}
button.soft-btn:hover { background: var(--surface-hover); border-color: var(--vscode-focusBorder); }
input, select, textarea {
  background: var(--input-bg); color: var(--input-fg);
  border: 1px solid var(--vscode-input-border, var(--border)); border-radius: 5px;
  padding: 4px 7px; font: inherit; width: 100%;
}
select { padding-right: 4px; }
input:focus, select:focus, textarea:focus { outline: 1px solid var(--focus); outline-offset: -1px; }
#login-view { padding: 20px 16px; display: flex; flex-direction: column; gap: 12px; overflow-y: auto; }
#login-view h2 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: .2px; }
#login-view label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
#login-view input { color: var(--input-fg); padding: 6px 8px; }
#login-view button { min-height: 30px; }
#main-view { display: flex; flex-direction: column; height: 100vh; min-height: 0; }
.topbar {
  flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between;
  padding: 9px 12px; border-bottom: 1px solid var(--hairline); gap: 8px;
}
.brand { display: flex; align-items: center; gap: 6px; min-width: 0; }
.brand-name { font-weight: 600; font-size: 13px; letter-spacing: .2px; }
.version-chip {
  font-size: 10px; line-height: 1.5; color: var(--muted);
  background: var(--surface); border: 1px solid var(--hairline);
  border-radius: 999px; padding: 0 6px;
}
.conn-dot {
  width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto;
  background: var(--vscode-testing-iconPassed, #3fb950);
}
.conn-dot.warn { background: var(--vscode-charts-yellow, #d7a01a); }
.top-actions { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
.selectors {
  flex: 0 0 auto; display: flex; flex-direction: column; gap: 7px;
  padding: 9px 12px 10px; border-bottom: 1px solid var(--hairline);
}
.field-row { display: flex; gap: 7px; align-items: flex-end; min-width: 0; }
.field { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; font-size: 11px; color: var(--muted); }
.field > span { padding-left: 1px; letter-spacing: .02em; }
.field select { font-size: 12px; min-height: 26px; }
.session-field { flex: 1; }
.error { color: var(--danger); padding: 6px 12px; font-size: 12px; white-space: pre-wrap; }
#error-bar { flex: 0 0 auto; border-bottom: 1px solid var(--hairline); }
#chat { flex: 1; min-height: 0; padding: 12px; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; overflow-x: hidden; }
.empty { color: var(--muted); padding: 18px 8px; text-align: center; margin: auto 0; line-height: 1.7; }
.empty p { margin: 4px 0; }
.empty p:first-child { font-weight: 600; color: var(--fg); font-size: 14px; margin-bottom: 2px; }
.msg { max-width: 100%; content-visibility: auto; contain-intrinsic-size: auto 48px; }
.msg.user { align-self: flex-end; max-width: 92%; }
.msg.user .bubble {
  background: var(--bubble-user); padding: 7px 10px; border-radius: 10px 10px 4px 10px;
  white-space: pre-wrap; word-break: break-word; line-height: 1.55;
}
.msg.assistant { align-self: stretch; }
.msg.assistant .bubble { padding: 0 1px; word-break: break-word; line-height: 1.55; }
.msg.assistant p { margin: 0 0 6px; }
.msg.assistant p:last-child { margin-bottom: 0; }
.msg.thinking {
  border: 1px solid var(--hairline); border-radius: 6px; padding: 5px 9px;
  color: var(--muted); font-size: 12px; background: var(--surface);
}
.msg.thinking summary { cursor: pointer; user-select: none; }
.msg.thinking pre { white-space: pre-wrap; word-break: break-word; margin: 6px 0 2px; font-size: 11px; max-height: 220px; overflow: auto; }
.msg.error { color: var(--danger); font-size: 12px; }
.tool {
  content-visibility: auto; contain-intrinsic-size: auto 24px; display: flex; gap: 6px;
  align-items: baseline; font-size: 11px; color: var(--muted);
  padding: 2px 4px; min-width: 0; border-radius: 4px;
}
.tool-name { white-space: nowrap; font-weight: 500; }
.tool-args { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--vscode-editor-font-family, monospace); opacity: .85; flex: 1; min-width: 0; }
.tool.done .tool-name { opacity: .75; }
.codeblock { border: 1px solid var(--hairline); border-radius: 6px; margin: 6px 0; overflow: hidden; background: var(--code-bg); }
.codehead { display: flex; justify-content: space-between; align-items: center; padding: 2px 8px; font-size: 11px; color: var(--muted); border-bottom: 1px solid var(--hairline); }
.codehead button { padding: 0 6px; font-size: 11px; min-height: 20px; background: transparent; }
.codeblock pre { margin: 0; padding: 8px 9px; overflow-x: auto; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; line-height: 1.45; }
code { font-family: var(--vscode-editor-font-family, monospace); font-size: .95em; background: var(--code-bg); padding: 0 3px; border-radius: 3px; }
.codeblock code { background: none; padding: 0; font-size: inherit; }
.blink { animation: blink 1s steps(2) infinite; opacity: .8; }
@keyframes blink { 50% { opacity: 0; } }
.approval {
  border: 1px solid var(--border); border-left: 3px solid var(--vscode-charts-yellow, #d7a01a);
  border-radius: 7px; padding: 9px 10px; background: var(--surface);
}
.approval-head { font-size: 12px; margin-bottom: 5px; }
.approval-args { margin: 0 0 7px; font-size: 11px; white-space: pre-wrap; word-break: break-word; max-height: 140px; overflow: auto; font-family: var(--vscode-editor-font-family, monospace); }
.approval-actions { display: flex; gap: 6px; }
#composer { flex: 0 0 auto; background: var(--bg); border-top: 1px solid var(--hairline); padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 7px; }
#input { resize: vertical; min-height: 64px; max-height: 200px; padding: 8px 10px; border-radius: 8px; line-height: 1.5; }
.composer-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.composer-actions #status { margin-right: auto; font-size: 11px; }
.dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #3fb950; margin-left: 4px; vertical-align: middle; }
</style>
</head>
<body>
<div id="login-view" class="hidden">
  <h2>Adelie</h2>
  <p class="muted" style="margin:0;font-size:12px;">Adelie 桌面端就在这台电脑上运行时不需要账号密码——扩展会读取本机数据根的 api-token 自动免密连接。连不上时可以点「免密连接桌面端」，或用账号密码登录服务端。</p>
  <label>服务端地址<input id="login-server" type="text" placeholder="http://localhost:4000" spellcheck="false"></label>
  <label>本机 API 令牌（留空自动读取 ~/.adelie/data/api-token）<input id="login-token" type="password" placeholder="留空自动读取" autocomplete="off" spellcheck="false"></label>
  <button id="token-btn" class="primary">免密连接桌面端</button>
  <div class="muted" style="margin:0;font-size:11px;text-align:center;">— 或者用账号密码 —</div>
  <label>账号<input id="login-user" type="text" autocomplete="username" spellcheck="false"></label>
  <label>密码<input id="login-pass" type="password" autocomplete="current-password"></label>
  <button id="login-btn">登录</button>
  <div id="login-error" class="error"></div>
</div>
<div id="main-view" class="hidden">
  <div class="topbar">
    <div class="brand">
      <span id="conn-dot" class="conn-dot" title="已连接" aria-hidden="true"></span>
      <span class="brand-name">Adelie</span>
      <span class="version-chip">v${version}</span>
    </div>
    <div class="top-actions">
      <button id="refresh-btn" class="icon-btn" title="刷新项目和会话" aria-label="刷新项目和会话">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
      </button>
      <button id="logout-btn" class="icon-btn" title="退出登录" aria-label="退出登录">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>
      </button>
    </div>
  </div>
  <div class="selectors">
    <div class="field-row">
      <label class="field"><span>项目</span><select id="project-select"></select></label>
      <label class="field"><span>智能体</span><select id="agent-select"></select></label>
    </div>
    <div class="field-row">
      <label class="field session-field"><span>会话</span><select id="session-select" title="与 Adelie 桌面版共享的会话"></select></label>
      <button id="new-session-btn" class="soft-btn" title="在当前 VS Code 工作区新建对话">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        <span>新对话</span>
      </button>
    </div>
  </div>
  <div id="error-bar" class="error hidden"></div>
  <div id="chat"></div>
  <div id="composer">
    <textarea id="input" rows="3" placeholder="发送消息给 Adelie…（Enter 发送，Shift+Enter 换行）"></textarea>
    <div class="composer-actions">
      <span id="status" class="muted"></span>
      <button id="stop-btn" class="hidden danger">停止</button>
      <button id="send-btn" class="primary">发送</button>
    </div>
  </div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let state = null;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"
    ));
  }

  function renderPlain(s) {
    return "<p>" + esc(s).replace(/\\n/g, "<br>") + "</p>";
  }

  function renderInline(s) {
    let h = esc(s);
    h = h.replace(/\`([^\`\\n]+)\`/g, "<code>$1</code>");
    h = h.replace(/\\*\\*([^*\\n]+)\\*\\*/g, "<strong>$1</strong>");
    return h;
  }

  function renderMessage(text) {
    const out = [];
    const src = String(text == null ? "" : text);
    let i = 0;
    while (i < src.length) {
      const start = src.indexOf("\`\`\`", i);
      if (start === -1) {
        out.push(renderPlainWithInline(src.slice(i)));
        break;
      }
      if (start > i) out.push(renderPlainWithInline(src.slice(i, start)));
      const lineEnd = src.indexOf("\\n", start + 3);
      const lang = lineEnd === -1 ? src.slice(start + 3).trim() : src.slice(start + 3, lineEnd).trim();
      const bodyStart = lineEnd === -1 ? src.length : lineEnd + 1;
      const close = src.indexOf("\`\`\`", bodyStart);
      const code = close === -1 ? src.slice(bodyStart) : src.slice(bodyStart, close);
      out.push('<div class="codeblock"><div class="codehead"><span>' + esc(lang || "code") +
        '</span><button class="copy-btn" title="复制代码">复制</button></div><pre><code>' +
        esc(code) + "</code></pre></div>");
      i = close === -1 ? src.length : close + 3;
    }
    return out.join("");
  }

  function renderPlainWithInline(s) {
    if (!s) return "";
    return "<p>" + renderInline(s).replace(/\\n/g, "<br>") + "</p>";
  }

  function fillSelect(select, options, value) {
    const sig = JSON.stringify([options, value]);
    if (select.dataset.sig === sig) return;
    select.dataset.sig = sig;
    select.innerHTML = options.map((o) =>
      '<option value="' + esc(o.value) + '"' + (o.value === value ? " selected" : "") + ">" + esc(o.label) + "</option>"
    ).join("");
    select.value = value || "";
  }

  let chatEntries = [];
  let chatGeneration = null;
  let chatEmptyNode = null;
  let chatEmptyKey = "";
  let chatApprovalsEl = null;
  let chatApprovalsHtml = "";

  function createNode(html) {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    return tpl.content.firstElementChild;
  }

  function itemHtml(it) {
    if (it.kind === "user") {
      return '<div class="msg user"><div class="bubble">' + esc(it.text).replace(/\\n/g, "<br>") + "</div></div>";
    }
    if (it.kind === "assistant") {
      return '<div class="msg assistant"><div class="bubble">' + renderMessage(it.text) +
        (it.streaming ? '<span class="blink">▍</span>' : "") + "</div></div>";
    }
    if (it.kind === "thinking") {
      return '<details class="msg thinking"' + (it.streaming ? " open" : "") + "><summary>思考过程</summary><pre>" +
        esc(it.text) + "</pre></details>";
    }
    if (it.kind === "tool") {
      return '<div class="tool' + (it.done ? " done" : "") + '"><span class="tool-name">' +
        (it.done ? "✓" : "⚙") + " " + esc(it.name || "tool") + '</span><span class="tool-args">' +
        esc(it.text || "") + "</span></div>";
    }
    return '<div class="msg error">' + esc(it.text) + "</div>";
  }

  function clearChat() {
    for (const entry of chatEntries) entry.node.remove();
    chatEntries = [];
    if (chatEmptyNode) { chatEmptyNode.remove(); chatEmptyNode = null; }
    chatEmptyKey = "";
    if (chatApprovalsEl) chatApprovalsEl.innerHTML = "";
    chatApprovalsHtml = "";
  }

  function renderChat(t) {
    const chat = $("chat");
    if (!chatApprovalsEl) {
      chatApprovalsEl = document.createElement("div");
      chatApprovalsEl.id = "chat-approvals";
      chatApprovalsEl.style.display = "contents";
      chat.appendChild(chatApprovalsEl);
    }
    const generation = t.generation == null ? 0 : t.generation;
    if (chatGeneration !== generation) {
      chatGeneration = generation;
      clearChat();
    }
    const nearBottom = (chat.scrollHeight - chat.scrollTop - chat.clientHeight) < 90;
    const items = t.items || [];
    const approvals = t.pendingApprovals || [];
    const approvalsHtml = approvals.map((a) =>
      '<div class="approval"><div class="approval-head">等待审批：<b>' + esc(a.name) +
      '</b></div><pre class="approval-args">' + esc(a.arguments) +
      '</pre><div class="approval-actions"><button class="primary" data-approve="allow" data-id="' +
      esc(a.toolCallId) + '">允许</button><button class="danger" data-approve="deny" data-id="' +
      esc(a.toolCallId) + '">拒绝</button></div></div>'
    ).join("");

    if (!items.length && !approvals.length) {
      const key = t.running ? "running" : "idle";
      if (chatEmptyKey !== key) {
        const html = '<div class="empty"><p>Adelie</p><p>选择历史会话继续聊天，或点「新对话」开始。<br>项目、智能体和会话与 Adelie 桌面版同步。</p>' +
          (t.running ? "<p>Adelie 正在运行…</p>" : "") + "</div>";
        const node = createNode(html);
        if (chatEmptyNode) chatEmptyNode.replaceWith(node);
        else chat.insertBefore(node, chatApprovalsEl);
        chatEmptyNode = node;
        chatEmptyKey = key;
      }
    } else if (chatEmptyNode) {
      chatEmptyNode.remove();
      chatEmptyNode = null;
      chatEmptyKey = "";
    }

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const key = it.id + ":" + (it.rev == null ? 0 : it.rev);
      if (i < chatEntries.length && chatEntries[i].key === key) continue;
      const node = createNode(itemHtml(it));
      if (i < chatEntries.length) {
        chatEntries[i].node.replaceWith(node);
        chatEntries[i] = { key: key, node: node };
      } else {
        chat.insertBefore(node, chatApprovalsEl);
        chatEntries.push({ key: key, node: node });
      }
    }
    while (chatEntries.length > items.length) {
      const last = chatEntries.pop();
      last.node.remove();
    }

    if (approvalsHtml !== chatApprovalsHtml) {
      chatApprovalsHtml = approvalsHtml;
      chatApprovalsEl.innerHTML = approvalsHtml;
    }
    if (nearBottom) chat.scrollTop = chat.scrollHeight;
  }

  function render() {
    if (!state) return;
    const loggedIn = !!state.loggedIn;
    $("login-view").classList.toggle("hidden", loggedIn);
    $("main-view").classList.toggle("hidden", !loggedIn);
    if (!loggedIn) {
      const serverInput = $("login-server");
      if (document.activeElement !== serverInput) serverInput.value = state.serverUrl || "";
      $("login-error").textContent = state.loginError || "";
      return;
    }
    fillSelect($("project-select"), (state.projects || []).map((p) => ({
      value: p.projectId,
      label: p.name ? p.name + " (" + p.projectId + ")" : p.projectId,
    })), state.selectedProjectId);
    fillSelect($("agent-select"), (state.agents || []).map((a) => ({
      value: a.agentId,
      label: a.name ? a.name + " (" + a.agentId + ")" : a.agentId,
    })), state.selectedAgentId);
    const sessionOptions = [{ value: "", label: (state.sessions || []).length ? "— 选择会话 —" : "（暂无会话）" }]
      .concat((state.sessions || []).map((s) => ({
        value: s.sessionId,
        label: (s.title || "新对话") + (s.status === "running" ? " ●" : ""),
      })));
    fillSelect($("session-select"), sessionOptions, state.selectedSessionId);
    const err = state.error || "";
    $("error-bar").textContent = err;
    $("error-bar").classList.toggle("hidden", !err);
    const dot = $("conn-dot");
    if (dot) {
      dot.classList.toggle("warn", !!err);
      dot.title = err ? "连接异常" : "已连接";
    }
    const t = state.transcript || { items: [], running: false, status: "idle", pendingApprovals: [] };
    $("status").textContent = t.running ? (t.status === "compacting" ? "整理上下文中…" : "Adelie 正在运行…") : "";
    $("stop-btn").classList.toggle("hidden", !t.running);
    renderChat(t);
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === "state") {
      state = msg.state;
      render();
    } else if (msg.type === "sent") {
      $("input").value = "";
      $("send-btn").disabled = false;
    } else if (msg.type === "sendFailed") {
      $("send-btn").disabled = false;
    }
  });

  function post(msg) { vscode.postMessage(msg); }
  function send() {
    const el = $("input");
    const text = el.value.trim();
    if (!text) return;
    $("send-btn").disabled = true;
    post({ type: "send", text: text });
    setTimeout(() => { $("send-btn").disabled = false; }, 4000);
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => post({ type: "copy", text: text }));
        return;
      }
    } catch (e) {}
    post({ type: "copy", text: text });
  }

  $("login-btn").addEventListener("click", () => post({
    type: "login",
    serverUrl: $("login-server").value,
    userId: $("login-user").value,
    password: $("login-pass").value,
  }));
  ["login-server", "login-user", "login-pass"].forEach((id) => {
    $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") $("login-btn").click(); });
  });
  $("token-btn").addEventListener("click", () => post({
    type: "tokenLogin",
    serverUrl: $("login-server").value,
    token: $("login-token").value,
  }));
  ["login-server", "login-token"].forEach((id) => {
    $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") $("token-btn").click(); });
  });
  $("logout-btn").addEventListener("click", () => post({ type: "logout" }));
  $("refresh-btn").addEventListener("click", () => post({ type: "refresh" }));
  $("new-session-btn").addEventListener("click", () => post({ type: "newSession" }));
  $("project-select").addEventListener("change", (e) => post({ type: "selectProject", projectId: e.target.value }));
  $("agent-select").addEventListener("change", (e) => post({ type: "selectAgent", agentId: e.target.value }));
  $("session-select").addEventListener("change", (e) => post({ type: "selectSession", sessionId: e.target.value }));
  $("send-btn").addEventListener("click", send);
  $("input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  $("stop-btn").addEventListener("click", () => post({ type: "abort" }));
  $("chat").addEventListener("click", (e) => {
    const copy = e.target.closest && e.target.closest(".copy-btn");
    if (copy) {
      const block = copy.closest(".codeblock");
      const code = block ? block.querySelector("code") : null;
      copyText(code ? code.textContent : "");
      copy.textContent = "已复制";
      setTimeout(() => { copy.textContent = "复制"; }, 1200);
      return;
    }
    const approve = e.target.closest && e.target.closest("[data-approve]");
    if (approve) {
      post({
        type: "approve",
        toolCallId: approve.getAttribute("data-id"),
        decision: approve.getAttribute("data-approve"),
      });
    }
  });

  // 侧栏首次加载完成：宿主收到后把当前状态（登录页或会话）推过来。
  post({ type: "ready" });
})();
</script>
</body>
</html>`;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
