/**
 * `mdview mcp --http`: the same MCP server over Streamable HTTP, for a client
 * that dials it, such as a backend reaching this machine over a tailnet.
 * Each client session gets its own server on the shared store. Every request
 * must carry the bearer token; nothing else is checked, so bind it to an
 * address only trusted callers reach.
 */
import crypto from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

export const MCP_PATH = "/mcp";
// Tools refuse a message over 100 KB, so a bigger body is never a call worth reading.
const MAX_BODY = 1024 * 1024;
// A session no request has touched for this long is closed; its client starts a new one.
const SESSION_IDLE_MS = 30 * 60 * 1000;
const SWEEP_MS = 60 * 1000;

/** `host:port`, `[v6]:port`, `:port` or a bare port, with 127.0.0.1 as the default host. */
export function parseAddress(text) {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]*)):(\d+)$/.exec(text) ?? /^()()(\d+)$/.exec(text);
  const port = match && Number(match[3]);
  if (!match || port > 65535) throw new Error(`not an address: ${text} (use host:port, :port or a port)`);
  return { host: match[1] || match[2] || "127.0.0.1", port };
}

const digest = (text) => crypto.createHash("sha256").update(text).digest();

/** Whether an Authorization header carries `token`, compared in constant time. */
export function bearerMatches(header, token) {
  const given = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "")?.[1];
  // Equal-length digests let timingSafeEqual compare without giving away the token's length.
  const same = crypto.timingSafeEqual(digest(given ?? ""), digest(token));
  return given !== undefined && same;
}

function jsonError(res, status, code, message, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

/** The request's JSON body, or undefined after answering a body that's too big or isn't JSON. */
async function readJson(req, res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      jsonError(res, 413, -32600, `The request is over ${MAX_BODY} bytes`, { connection: "close" });
      return undefined;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    jsonError(res, 400, -32700, "Parse error: the body isn't JSON");
    return undefined;
  }
}

/**
 * Listens on `host:port` and serves MCP at /mcp. `createSession()` returns
 * `{ server, close }` for each new client session, where `server` is an
 * McpServer. Resolves once listening, with the URL and a `close()` that ends
 * every session and stops listening.
 */
export async function serveHttp({ host, port, token, createSession, onError = () => {} }) {
  const sessions = new Map();

  async function startSession(req, res, body) {
    const session = createSession();
    const entry = { session, busy: 0, seen: Date.now() };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => sessions.set(id, entry),
    });
    entry.transport = transport;
    // Set before connect, which chains its own handler after this one.
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
      session.close();
    };
    await session.server.connect(transport);
    await transport.handleRequest(req, res, body);
    if (!transport.sessionId) await transport.close();
  }

  async function handle(req, res) {
    if (!bearerMatches(req.headers.authorization, token)) {
      return jsonError(res, 401, -32001, "Unauthorized: send Authorization: Bearer <token>", { "www-authenticate": 'Bearer realm="mdview"' });
    }
    if (new URL(req.url, "http://localhost").pathname !== MCP_PATH) return jsonError(res, 404, -32000, `Not found: MCP is served at ${MCP_PATH}`);
    const body = req.method === "POST" ? await readJson(req, res) : undefined;
    if (req.method === "POST" && body === undefined) return;
    const id = req.headers["mcp-session-id"];
    if (id === undefined) {
      const initializes = Array.isArray(body) ? body.some(isInitializeRequest) : isInitializeRequest(body);
      if (req.method !== "POST" || !initializes) return jsonError(res, 400, -32000, "Bad Request: no session; start one with an initialize request");
      return startSession(req, res, body);
    }
    const entry = sessions.get(id);
    if (!entry) return jsonError(res, 404, -32001, "Session not found; start a new one with an initialize request");
    entry.busy++;
    entry.seen = Date.now();
    res.once("close", () => {
      entry.busy--;
      entry.seen = Date.now();
    });
    await entry.transport.handleRequest(req, res, body);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      onError(error);
      if (!res.headersSent) jsonError(res, 500, -32603, "Internal error");
      else res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const sweep = setInterval(() => {
    for (const entry of sessions.values()) if (!entry.busy && Date.now() - entry.seen > SESSION_IDLE_MS) entry.transport.close();
  }, SWEEP_MS);
  sweep.unref();

  const address = server.address();
  const shown = address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    url: `http://${shown}:${address.port}${MCP_PATH}`,
    sessions: () => sessions.size,
    async close() {
      clearInterval(sweep);
      await Promise.all([...sessions.values()].map((entry) => entry.transport.close()));
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}
