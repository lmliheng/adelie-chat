/**
 * 本机 Adelie 数据根里的免密凭据：`<root>/api-token` 与 `<root>/server.lock`。
 *
 * Adelie 桌面端是单用户模式，没有「账号密码」这回事：外壳在数据根里写入会话、内嵌服务把
 * 每次启动新铸的本机 API 令牌写进 `api-token`，CLI 和工具子进程也用这个令牌走
 * `Authorization: Bearer`。扩展在装着桌面端的那台机器上运行时，直接读同一个文件就能
 * 免密连上桌面端的服务端（端口从 `server.lock` 里读，桌面端默认不是 7777）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface LocalTokenOptions {
  /** 显式配置的令牌文件路径（`adelieChat.tokenFile`）；空则只看默认数据根。 */
  tokenFile?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

export interface TokenFileCandidate {
  root: string;
  tokenFile: string;
}

export interface LocalTokenSource {
  root: string;
  tokenFile: string;
  token: string;
  /** `server.lock` 里记的端口；没有锁或锁坏了是 null。 */
  port: number | null;
}

/** 按优先级列出要尝试的令牌文件：显式路径 → 环境变量数据根 → ~/.adelie/data → 旧版 ~/.penguin/data。 */
export function tokenFileCandidates(opts: LocalTokenOptions = {}): TokenFileCandidate[] {
  const out: TokenFileCandidate[] = [];
  const seen = new Set<string>();
  const addFile = (file: string, root: string): void => {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    out.push({ root, tokenFile: resolved });
  };
  const explicit = opts.tokenFile?.trim();
  if (explicit) addFile(explicit, path.dirname(path.resolve(explicit)));

  const env = opts.env ?? process.env;
  const home = opts.homedir ?? os.homedir();
  const roots: string[] = [];
  for (const value of [env.ADELIE_HOME, env.PENGUIN_HOME]) {
    if (value && value.trim() !== "") roots.push(path.resolve(value.trim()));
  }
  roots.push(path.join(home, ".adelie", "data"), path.join(home, ".penguin", "data"));
  for (const root of roots) addFile(path.join(root, "api-token"), root);
  return out;
}

/** 读一个令牌文件，去掉换行；不存在/读不了/为空时返回 null。 */
export function readTokenFile(file: string): string | null {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

/** 读 `<root>/server.lock` 里的端口（服务端/桌面端把它正在监听的端口写在锁里）。 */
export function readLockPort(root: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, "server.lock"), "utf8")) as {
      port?: unknown;
    };
    const port = parsed.port;
    return typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536
      ? port
      : null;
  } catch {
    return null;
  }
}

/** 把磁盘上找得到的本机令牌连同它所属数据根的端口一起列出来。 */
export function discoverLocalTokens(opts: LocalTokenOptions = {}): LocalTokenSource[] {
  const out: LocalTokenSource[] = [];
  for (const candidate of tokenFileCandidates(opts)) {
    const token = readTokenFile(candidate.tokenFile);
    if (!token) continue;
    out.push({
      root: candidate.root,
      tokenFile: candidate.tokenFile,
      token,
      port: readLockPort(candidate.root),
    });
  }
  return out;
}
