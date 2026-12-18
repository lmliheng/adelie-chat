import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  AdelieAuthError,
  AdelieClient,
  AdelieHttpError,
  SseParser,
  StreamAbortedError,
  StreamTimeoutError,
  describeAdelieError,
  fetchAdelie,
  normalizeBaseUrl,
} from "../src/client";

interface SeenRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function startServer(
  handler: (req: SeenRequest, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; requests: SeenRequest[]; close: () => Promise<void> }> {
  const requests: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const seen: SeenRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(seen);
      handler(seen, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test("SseParser handles split chunks, multi-line data, comments and ids", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push("data: {\"a\":1}\n\n"), [{ event: "message", data: '{"a":1}', id: null }]);
  // split across chunks
  assert.deepEqual(parser.push(": comment\nevent: server_e"), []);
  const frames = parser.push("vent\nid: 7-2\ndata: {\"type\":\"task_state\"}\n\n");
  assert.deepEqual(frames, [{ event: "server_event", data: '{"type":"task_state"}', id: "7-2" }]);
  const frames2 = parser.push("data: line1\ndata: line2\r\n\r\n");
  assert.deepEqual(frames2, [{ event: "message", data: "line1\nline2", id: null }]);
  assert.deepEqual(parser.finish(), []);
});

test("login captures the penguin_session cookie and reports user", async () => {
  const srv = await startServer((req, res) => {
    if (req.url === "/api/auth/login" && req.method === "POST") {
      const body = JSON.parse(req.body) as { userId: string; password: string };
      if (body.userId === "admin" && body.password === "pw") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "penguin_session=abc123; Path=/; HttpOnly; SameSite=Lax",
        });
        res.end(JSON.stringify({ user: { userId: "admin", isAdmin: true } }));
      } else {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "账号或密码不对" } }));
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
  });
  try {
    const ok = await AdelieClient.login(srv.baseUrl + "/", "admin", "pw");
    assert.equal(ok.cookie, "penguin_session=abc123");
    assert.equal(ok.user.userId, "admin");
    assert.equal(ok.baseUrl, srv.baseUrl);
    const sent = JSON.parse(srv.requests[0]!.body) as Record<string, string>;
    assert.deepEqual(sent, { userId: "admin", password: "pw" });

    await assert.rejects(
      () => AdelieClient.login(srv.baseUrl, "admin", "wrong"),
      (err: unknown) => err instanceof AdelieHttpError && err.status === 401 && err.message === "账号或密码不对",
    );
  } finally {
    await srv.close();
  }
});

test("client calls the desktop REST routes with the cookie and expected bodies", async () => {
  const srv = await startServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/projects") return json(200, { projects: [{ projectId: "p1", name: "P1" }] });
    if (req.url === "/api/projects/p1/agents") return json(200, { agents: [{ agentId: "a1" }] });
    if (req.url?.startsWith("/api/projects/p1/agents/a1/sessions?")) {
      return json(200, { sessions: [{ sessionId: "s1", projectId: "p1", agentId: "a1", title: "T", status: "idle" }] });
    }
    if (req.url === "/api/projects/p1/agents/a1/sessions" && req.method === "POST") {
      return json(201, { session: { sessionId: "s2", projectId: "p1", agentId: "a1", workspace: "/work" } });
    }
    if (req.url === "/api/sessions/s1/messages") return json(200, { messages: [] });
    if (req.url === "/api/sessions/s1/tasks" && req.method === "POST") return json(202, { sessionId: "s1" });
    if (req.url === "/api/sessions/s1/approvals/tc1" && req.method === "POST") return json(204, null);
    if (req.url === "/api/sessions/s1/abort" && req.method === "POST") return json(204, null);
    if (req.url === "/api/projects/p1/complete" && req.method === "POST") {
      return json(200, { ok: true, text: "const x = 1;" });
    }
    json(404, { error: { code: "not_found", message: "no route" } });
  });
  try {
    const client = new AdelieClient({ baseUrl: srv.baseUrl, cookie: "penguin_session=abc" });
    assert.equal((await client.listProjects()).length, 1);
    assert.equal((await client.listAgents("p1")).length, 1);
    assert.equal((await client.listSessions("p1", "a1"))[0]!.title, "T");
    const session = await client.createSession("p1", "a1", "/work");
    assert.equal(session.sessionId, "s2");
    assert.deepEqual(await client.getMessages("s1"), { messages: [] });
    assert.deepEqual(await client.postTask("s1", "hello"), { sessionId: "s1" });
    await client.approve("s1", "tc1", "allow");
    await client.abortSession("s1");
    assert.deepEqual(await client.complete("p1", "write code", 128), { ok: true, text: "const x = 1;" });

    const byUrl = (pred: (r: SeenRequest) => boolean) => srv.requests.find(pred)!;
    for (const r of srv.requests) {
      assert.equal(r.headers.cookie, "penguin_session=abc");
    }
    assert.equal(byUrl((r) => r.url.endsWith("/sessions?order=activity&limit=100")).method, "GET");
    assert.deepEqual(JSON.parse(byUrl((r) => r.method === "POST" && r.url.endsWith("/agents/a1/sessions")).body), {
      client: "web",
      workspace: "/work",
    });
    assert.deepEqual(JSON.parse(byUrl((r) => r.url === "/api/sessions/s1/tasks").body), {
      input: [{ type: "text", text: "hello" }],
      queueIfBusy: true,
    });
    assert.deepEqual(JSON.parse(byUrl((r) => r.url === "/api/sessions/s1/approvals/tc1").body), { decision: "allow" });
    assert.deepEqual(JSON.parse(byUrl((r) => r.url === "/api/projects/p1/complete").body), {
      prompt: "write code",
      maxTokens: 128,
    });
    // Writes carry JSON content-type (server CSRF rule).
    assert.equal(byUrl((r) => r.method === "POST" && r.url.endsWith("/tasks")).headers["content-type"], "application/json");
  } finally {
    await srv.close();
  }
});

test("401 throws AdelieAuthError; 404 throws AdelieHttpError with code", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(req.url === "/api/projects" ? 401 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: req.url === "/api/projects" ? "unauthorized" : "not_found", message: "nope" } }));
  });
  try {
    const client = new AdelieClient({ baseUrl: srv.baseUrl, cookie: "penguin_session=x" });
    await assert.rejects(() => client.listProjects(), (e: unknown) => e instanceof AdelieAuthError && e.status === 401);
    await assert.rejects(() => client.complete("p1", "hi"), (e: unknown) => e instanceof AdelieHttpError && e.status === 404 && e.code === "not_found" && !(e instanceof AdelieAuthError));
  } finally {
    await srv.close();
  }
});

test("streamSession parses frames, sends Last-Event-ID, and surfaces server errors", async () => {
  const srv = await startServer((req, res) => {
    if (req.url?.startsWith("/api/sessions/good/stream")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"type":"model_msg","payload":{"type":"partial_text","event_type":"delta","text":"hi"}}\n\n');
      const frameId = req.headers["last-event-id"] ? "2-2" : "2-1";
      res.write(`event: server_event\nid: ${frameId}\ndata: {"type":"task_state","state":"running"}\n\n`);
      res.write("event: ping\ndata: {}\n\n");
      res.end();
      return;
    }
    if (req.url?.startsWith("/api/sessions/bad/stream")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unauthorized", message: "expired" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const client = new AdelieClient({ baseUrl: srv.baseUrl, cookie: "penguin_session=abc" });
    const frames: Array<{ event: string; data: string; id: string | null }> = [];
    await client.streamSession("good", {
      onFrame: (f) => frames.push(f),
    });
    assert.equal(frames.length, 3);
    assert.equal(frames[0]!.event, "message");
    assert.match(frames[0]!.data, /partial_text/);
    assert.equal(frames[1]!.event, "server_event");
    assert.equal(frames[1]!.id, "2-1");
    assert.equal(srv.requests[0]!.headers.cookie, "penguin_session=abc");

    // reconnect with Last-Event-ID
    await client.streamSession("good", {
      lastEventId: "2-1",
      onFrame: () => undefined,
    });
    assert.equal(srv.requests[1]!.headers["last-event-id"], "2-1");

    await assert.rejects(
      () => client.streamSession("bad", { onFrame: () => undefined }),
      (e: unknown) => e instanceof AdelieAuthError,
    );
  } finally {
    await srv.close();
  }
});

test("client with a local API token sends Bearer instead of a cookie; probeToken tells good from bad", async () => {
  const srv = await startServer((req, res) => {
    if (req.headers.authorization !== "Bearer tok-123") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unauthorized", message: "Invalid API token." } }));
      return;
    }
    if (req.url === "/api/me") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ user: { userId: "admin", isAdmin: true, displayName: "liheng" } }));
      return;
    }
    if (req.url === "/api/projects") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: [{ projectId: "default_project" }] }));
      return;
    }
    if (req.url === "/api/sessions/s1/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: ping\ndata: {}\n\n");
      res.end();
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "no route" } }));
  });
  try {
    const probe = await AdelieClient.probeToken(srv.baseUrl, "tok-123");
    assert.equal(probe?.user.userId, "admin");
    assert.equal(probe?.user.displayName, "liheng");
    assert.equal(await AdelieClient.probeToken(srv.baseUrl, "wrong"), null);

    const client = new AdelieClient({ baseUrl: srv.baseUrl, token: "tok-123" });
    assert.equal((await client.listProjects())[0]!.projectId, "default_project");
    await client.streamSession("s1", { onFrame: () => undefined });
    const goodRequests = srv.requests.filter((r) => r.headers.authorization !== "Bearer wrong");
    assert.equal(goodRequests.length, 3);
    for (const r of goodRequests) {
      assert.equal(r.headers.authorization, "Bearer tok-123");
      assert.equal(r.headers.cookie, undefined);
    }
    assert.throws(() => new AdelieClient({ baseUrl: srv.baseUrl }));
  } finally {
    await srv.close();
  }
});

test("streamSession abort throws StreamAbortedError and silence throws StreamTimeoutError", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("event: ping\ndata: {}\n\n");
    // keep open, never ends
  });
  try {
    const client = new AdelieClient({ baseUrl: srv.baseUrl, cookie: "penguin_session=abc" });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    await assert.rejects(
      () => client.streamSession("slow", { signal: ac.signal, silenceMs: 5000, onFrame: () => undefined }),
      (e: unknown) => e instanceof StreamAbortedError,
    );

    const ac2 = new AbortController();
    await assert.rejects(
      () => client.streamSession("slow", { signal: ac2.signal, silenceMs: 150, onFrame: () => undefined }),
      (e: unknown) => e instanceof StreamTimeoutError,
    );
  } finally {
    await srv.close();
  }
});

test("normalizeBaseUrl strips whitespace and trailing slashes without rewriting localhost", () => {
  assert.equal(normalizeBaseUrl(" http://localhost:7777/ "), "http://localhost:7777");
  assert.equal(normalizeBaseUrl("https://LOCALHOST"), "https://LOCALHOST");
  assert.equal(normalizeBaseUrl("http://localhost.example.com:4000"), "http://localhost.example.com:4000");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:4000/"), "http://127.0.0.1:4000");
  const client = new AdelieClient({ baseUrl: "http://localhost:7777/", token: "t" });
  assert.equal(client.baseUrl, "http://localhost:7777");
});

test("probeToken keeps localhost and succeeds where 127.0.0.1 is rejected as the preview host", async () => {
  // 桌面端绑定本机回环时：Host 为 localhost 才是应用入口，127.0.0.1 是预览隔离地址，/api 返回 401。
  const server = http.createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    if (host === "127.0.0.1") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unauthorized", message: "The API is not served on the preview host." } }));
      return;
    }
    if (req.url === "/api/me") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ user: { userId: "admin", displayName: "liheng" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const probe = await AdelieClient.probeToken(`http://localhost:${port}`, "tok");
    assert.equal(probe?.user.userId, "admin");
    assert.equal(probe?.baseUrl, `http://localhost:${port}`);
    assert.equal(await AdelieClient.probeToken(`http://127.0.0.1:${port}`, "tok"), null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchAdelie prefers the host's original fetch and only falls back to the patched one", async () => {
  const g = globalThis as unknown as {
    fetch: typeof fetch;
    __vscodeOriginalFetch?: typeof fetch;
  };
  const origFetch = g.fetch;
  const origVscode = g.__vscodeOriginalFetch;
  try {
    const calls: string[] = [];
    const ok = () => new Response("ok");

    g.fetch = async () => {
      calls.push("patched");
      throw new TypeError("fetch failed");
    };
    g.__vscodeOriginalFetch = async () => {
      calls.push("original");
      return ok();
    };
    assert.equal(await (await fetchAdelie("http://127.0.0.1:1/x")).text(), "ok");
    assert.deepEqual(calls, ["original"]);

    calls.length = 0;
    g.__vscodeOriginalFetch = async () => {
      calls.push("original");
      throw new TypeError("original failed");
    };
    g.fetch = async () => {
      calls.push("patched");
      return ok();
    };
    assert.equal(await (await fetchAdelie("http://x")).text(), "ok");
    assert.deepEqual(calls, ["original", "patched"]);

    // 调用方主动中止时不再兜底重试
    calls.length = 0;
    const ac = new AbortController();
    ac.abort();
    g.__vscodeOriginalFetch = async () => {
      calls.push("original");
      throw new Error("aborted");
    };
    g.fetch = async () => {
      calls.push("patched");
      return ok();
    };
    await assert.rejects(() => fetchAdelie("http://x", { signal: ac.signal }));
    assert.deepEqual(calls, ["original"]);
  } finally {
    g.fetch = origFetch;
    if (origVscode === undefined) delete g.__vscodeOriginalFetch;
    else g.__vscodeOriginalFetch = origVscode;
  }
});

test("describeAdelieError shows the cause underlying a fetch failure", () => {
  const refused = new TypeError("fetch failed");
  (refused as unknown as { cause: unknown }).cause = Object.assign(
    new Error("connect ECONNREFUSED 127.0.0.1:7890"),
    { code: "ECONNREFUSED" },
  );
  assert.equal(describeAdelieError(refused), "fetch failed（connect ECONNREFUSED 127.0.0.1:7890）");

  const other = new TypeError("fetch failed");
  (other as unknown as { cause: unknown }).cause = new Error("socket hang up");
  assert.equal(describeAdelieError(other), "fetch failed（socket hang up）");

  assert.equal(describeAdelieError(new TypeError("fetch failed")), "fetch failed");
  assert.equal(describeAdelieError(new Error("plain")), "plain");
});

after(() => {
  setTimeout(() => process.exit(0), 50).unref();
});

test("client exposes model picker, chat defaults, session patch and model switch routes", async () => {
  const srv = await startServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/projects/p1/models") {
      return json(200, { defaultModel: { provider: "deepseek", modelId: "m1" }, models: [{ provider: "deepseek", modelId: "m1", pricing: { cacheRead: 0.07, cacheWrite: 0.27, output: 1.1 } }] });
    }
    if (req.url === "/api/projects/p1/chat-defaults") return json(200, { approvalMode: "allow-all", thinkingLevel: "medium" });
    if (req.url === "/api/sessions/s1" && req.method === "PATCH") {
      return json(200, { session: { sessionId: "s1", projectId: "p1", agentId: "a1", thinkingLevel: "high", approvalMode: "read-only" } });
    }
    if (req.url === "/api/sessions/s1") {
      return json(200, { session: { sessionId: "s1", projectId: "p1", agentId: "a1", provider: "anthropic", modelId: "m2" } });
    }
    if (req.url === "/api/sessions/s1/switch-model" && req.method === "POST") {
      return json(200, { session: { sessionId: "s1", projectId: "p1", agentId: "a1", provider: "anthropic", modelId: "m2" } });
    }
    if (req.url === "/api/projects/p1/agents/a1/sessions" && req.method === "POST") {
      return json(201, { session: { sessionId: "s2", projectId: "p1", agentId: "a1" } });
    }
    json(404, { error: { code: "not_found", message: "no route" } });
  });
  try {
    const client = new AdelieClient({ baseUrl: srv.baseUrl, token: "tok" });
    const models = await client.listModels("p1");
    assert.equal(models.models.length, 1);
    assert.equal(models.defaultModel?.modelId, "m1");
    assert.equal((await client.getChatDefaults("p1")).thinkingLevel, "medium");
    assert.equal((await client.updateSession("s1", { thinkingLevel: "high" })).thinkingLevel, "high");
    assert.equal((await client.getSession("s1")).modelId, "m2");
    assert.equal((await client.switchModel("s1", "anthropic", "m2")).session?.provider, "anthropic");
    await client.createSession("p1", "a1", "/work", { provider: "deepseek", modelId: "m1", approvalMode: "read-only" });
    const create = srv.requests.find((r) => r.method === "POST" && r.url.endsWith("/agents/a1/sessions"))!;
    assert.deepEqual(JSON.parse(create.body), {
      client: "web",
      workspace: "/work",
      provider: "deepseek",
      modelId: "m1",
      approvalMode: "read-only",
    });
    const patch = srv.requests.find((r) => r.method === "PATCH" && r.url === "/api/sessions/s1")!;
    assert.deepEqual(JSON.parse(patch.body), { thinkingLevel: "high" });
    const sw = srv.requests.find((r) => r.url === "/api/sessions/s1/switch-model")!;
    assert.deepEqual(JSON.parse(sw.body), { provider: "anthropic", modelId: "m2" });
  } finally {
    await srv.close();
  }
});
