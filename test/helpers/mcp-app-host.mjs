/**
 * A stand-in MCP App host for show_spec's App, modeled on Grok Bot's: it
 * frames the App in a sandboxed iframe and answers the App's requests. It
 * passes tools/call on to a real MCP client, refusing tools that aren't
 * visible to apps and, without a click in the frame, tools that aren't
 * read-only. With `resourcesRead: false` it answers resources/read the way
 * Grok Bot does, "Unsupported method: resources/read".
 */
import http from "node:http";

const hostPage = ({ shell, serverTools }) => `<!doctype html><html><head><meta charset="utf-8"><title>Host</title>
<style>body{margin:0;font:13px system-ui}iframe{width:100%;height:600px;border:0;display:block}</style></head><body>
<iframe id="app" sandbox="allow-scripts" srcdoc="${shell.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></iframe>
<script>(() => {
  const frame = document.getElementById("app");
  window.chatMessages = [];
  const post = (msg) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...msg }, "*");
  const api = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body) }).then((res) => res.json());
  window.addEventListener("message", async (event) => {
    if (event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0" || !msg.method) return;
    const activated = navigator.userActivation.isActive;
    const answer = await api("/bridge", { method: msg.method, params: msg.params, activated });
    if (msg.method === "ui/message" && !answer.error) window.chatMessages.push(msg.params);
    if (msg.method === "ui/notifications/size-changed") frame.style.height = Math.max(200, msg.params.height) + "px";
    if (msg.method === "ui/notifications/initialized") {
      const { input, result } = await api("/tool-result", {});
      post({ method: "ui/notifications/tool-input", params: { arguments: input } });
      post({ method: "ui/notifications/tool-result", params: result });
    }
    if (!("id" in msg)) return;
    post(answer.error ? { id: msg.id, error: answer.error } : { id: msg.id, result: answer.result });
  });
})();</script></body></html>`;

/**
 * Serves the host page for one show_spec call. `log` lists every request the
 * App made, with whether a click was active and how the host answered.
 */
export async function startAppHost({ client, shell, input, result, resourcesRead = false, serverTools = true }) {
  const log = [];
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));

  async function bridge({ method, params, activated }) {
    switch (method) {
      case "ui/initialize":
        return { result: { protocolVersion: "2026-01-26", hostInfo: { name: "test host", version: "0" }, hostCapabilities: serverTools ? { openLinks: {}, serverTools: {} } : { openLinks: {} }, hostContext: {} } };
      case "ping":
        return { result: {} };
      case "ui/request-display-mode":
        return { result: { mode: "inline" } };
      case "ui/message":
        return activated ? { result: {} } : { error: { code: -32000, message: "ui/message needs a click in the App" } };
      case "tools/call": {
        if (!serverTools) break;
        const tool = tools.get(params?.name);
        if (!tool) return { error: { code: -32602, message: `No tool ${params?.name}` } };
        if (!(tool._meta?.ui?.visibility ?? ["model", "app"]).includes("app")) return { error: { code: -32000, message: `"${tool.name}" is not available to apps.` } };
        if (!tool.annotations?.readOnlyHint && !activated) return { error: { code: -32000, message: `"${tool.name}" needs a click in the App.` } };
        return { result: await client.callTool({ name: tool.name, arguments: params.arguments ?? {} }) };
      }
      case "resources/read":
        if (!resourcesRead) break;
        try {
          return { result: await client.readResource({ uri: params.uri }) };
        } catch (error) {
          return { error: { code: -32603, message: error.message } };
        }
      default:
        if (method.startsWith("ui/notifications/")) return {};
    }
    return { error: { code: -32601, message: `Unsupported method: ${method}` } };
  }

  const server = http.createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => resolve(data ? JSON.parse(data) : {}));
    });
    const json = (value) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(hostPage({ shell, serverTools }));
    if (req.url === "/tool-result") return json({ input, result });
    if (req.url === "/bridge") {
      const answer = await bridge(body);
      if (!body.method.startsWith("ui/notifications/size")) {
        log.push({ method: body.method, ...(body.params?.name ? { tool: body.params.name } : {}), activated: body.activated, ...(answer.error ? { error: answer.error.message } : {}) });
      }
      return json(answer);
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    return closed;
  };
  return { url: `http://127.0.0.1:${server.address().port}/`, log, close };
}

/**
 * Drives the App inside the host page through a browser.mjs page: evaluates
 * in the App's frame, and clicks its elements with real mouse events, so the
 * click counts as user activation for the host.
 */
export async function appFrame(page) {
  const { frameTree } = await page.send("Page.getFrameTree");
  const frameId = frameTree.childFrames?.[0]?.frame.id;
  if (!frameId) throw new Error("The host page has no App frame");
  const { executionContextId } = await page.send("Page.createIsolatedWorld", { frameId, worldName: "test" });
  const evalIn = async (fn, ...args) => {
    const { result, exceptionDetails } = await page.send("Runtime.evaluate", {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      contextId: executionContextId,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const frame = {
    eval: evalIn,
    async waitFor(fn, { timeout = 5000, what = String(fn) } = {}, ...args) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const value = await evalIn(fn, ...args);
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    /** Clicks the first element matching `selector` whose text includes `text`, if given. */
    async click(selector, text = "") {
      const inFrame = await evalIn(
        (selector, text) => {
          const el = [...document.querySelectorAll(selector)].find((e) => e.textContent.includes(text));
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        },
        selector,
        text,
      );
      if (!inFrame) throw new Error(`No ${selector} with ${JSON.stringify(text)} in the App`);
      const offset = await page.eval(() => {
        const r = document.getElementById("app").getBoundingClientRect();
        return { x: r.left, y: r.top };
      });
      const at = { x: offset.x + inFrame.x, y: offset.y + inFrame.y, button: "left", clickCount: 1 };
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
    },
    /** Types `text` into the focused element, or the one matching `selector` after focusing it. */
    async type(selector, text) {
      await evalIn((selector) => document.querySelector(selector).focus(), selector);
      await page.send("Input.insertText", { text });
    },
    /** Selects the first occurrence of `text` in the spec, as a mouse drag would. */
    async select(text) {
      const found = await evalIn((needle) => {
        const walker = document.createTreeWalker(document.querySelector("article"), NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const at = node.data.indexOf(needle);
          if (at === -1) continue;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + needle.length);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          return true;
        }
        return false;
      }, text);
      if (!found) throw new Error(`No text in the spec contains ${JSON.stringify(text)}`);
    },
  };
  return frame;
}
