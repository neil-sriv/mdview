---
title: MCP endpoint for specs and comments
type: spec
project: mdview
status: active
spec_status: draft
audience: both
updated: 2026-12-04
tags: [mdview, spec]
repo: neil-sriv/mdview
owners: [neil]
author: mdview MCP endpoint spec (Cursor Project)
agreed_rev:
code_rev:
links:
  origin: []
  github: []
  notes: ["[[projects/mdview/decisions]]"]
---

# MCP endpoint for specs and comments

## Approved

- [ ] Approved for implementation

Implementer: Not assigned

NOTE(as-of:2026-12-04) Desired state. Code refs are mdview `121c4fe`. Process: [[meta/sdd]].

## Summary

Any agent can list specs, edit one, and answer comments by calling one URL. The protocol is MCP. No key is required. Each write carries a name, so a later login can be added without renaming a tool or changing its fields.

```mermaid
flowchart LR
  Agent[Agent] -->|POST /mcp| Worker[Worker]
  Worker --> Specs[Specs]
  Worker --> Comments[Comments]
```

**How it works.** The Worker answers Streamable HTTP at one path, and it keeps no session. A tool does the same job as the specs or comments command. A write records the name from the call, on the revision or the comment.

**Setup.** The host is `https://specs.neilsriv.tech`. Point the client at `https://specs.neilsriv.tech/mcp`. Send no token and no author header.

**Behavior and edge cases.** A save must send the version it read, and a stale version writes nothing. Agents may reply, and they may suggest that a thread is done. They cannot resolve or reopen a thread. A page on another site cannot call this URL. A call with no login is not filed under Neil's email.

**Testing.** List the tools and save a spec under the name you pass in. A stale save must return the current text and leave the file unchanged. A reply must show that name. A resolve tool must be absent, and a foreign page origin must be refused.

**Out of scope.** Login is a later spec, likely genesis as an OAuth resource server. This spec does not let an agent resolve or reopen a thread. Delete, old revisions, the long wait, and the admin import are not tools here.

**Open.** A write stores no conversation id, even though each comment can keep one. Whether the edge must bypass this path when Access sits in front is unsettled. TODO(investigate:access-bypass)

**Decisions you may want to change**

- Is 60 calls a minute, with at most 10 writes, the right cap for one client IP?
- Should this path also offer delete, old revisions, and the short wait the command already has?
- Should the Worker accept only `2025-11-25` with no session, or also the July 2026 sessionless revision?

## Full spec

### Who can call
This path lets an agent read and write specs and comments with no key. Today a call with no login becomes the first human email, and a human write must come from the page. This path does not do that.

The fetch handler in `worker/index.js` answers this path before `identify`. The route is `POST /mcp`. The write is not stored as that email, and an empty human list still serves the path. A present Origin must be the public host, the same host `pageOrigin` allows. A missing Origin is allowed, because an agent is not a browser page. Any other Origin is HTTP 403, so another site cannot call this path from a browser.

### How a call is carried
The transport is Streamable HTTP, protocol `2025-11-25`, and the server keeps no session. The client posts one JSON-RPC message to `/mcp`. The response is one JSON object, not a held stream. GET and DELETE return 405. The server never sends a session id, and it ignores one if the client sends it.

The client must send Accept with `application/json` and `text/event-stream`. The server still answers with JSON only. A missing protocol header is treated as `2025-11-25`. Any other version is HTTP 400. A notification returns 202 and no body. The server implements initialize, tools/list, tools/call, and ping. Initialize names the server `mdview` and offers tools only. Any other method returns a method-not-found error.

### What you can call
These ten tools match the specs and comments commands an agent can run today. The four reads are the two lists, get, and show. The other six write. Names and fields stay fixed when a later spec requires a token on this POST. That later spec must not add, drop, or rename a field.

| Tool | Input | Output |
| --- | --- | --- |
| specs_list | project, prefix, since | specs |
| specs_get | key | content, sha256 |
| specs_new | key, content, author, requestId | key, sha256 |
| specs_put | key, content, sha256, author, requestId | sha256 |
| specs_move | key, to, sha256, author, requestId | key, sha256 |
| comments_list | scopes, all, waitingOn | threads |
| comments_show | id | document, revision, thread |
| comments_reply | id, message, author, requestId | document, revision, thread |
| comments_suggest_resolve | id, message, author, requestId | document, revision, thread |
| comments_add | path, message, line or quote, author, requestId | id, document, revision, thread |

There is no resolve tool and no reopen tool. A human still does both, in the page or with the human flag on the command.

### Fields on each tool
Every write requires a caller name and a retry id. The name is `author`. It is 1 to 40 characters of lowercase letters, digits, spaces, `_`, or `-`. A name such as `bot (cursor)` is refused. The check is `agentAuthor`. The retry id is `requestId`, a non-empty string. The same id returns the first result and does not write again. Specs use `store.once` for that. Comments pass the same id into the store write.

A spec key matches `validSpecKey`. It looks like `project/file.md`, including one `archive` segment. The version is the 64 character hex sha256 from get. Put and move send that hex back, and the handler quotes it as the If-Match header.

| Field | Type | Required |
| --- | --- | --- |
| author | string, 1 to 40, charset above | On writes |
| requestId | non-empty string | On writes |
| key, to, path | spec key | When the tool lists it |
| content | string, at most 512 KiB | On new and put |
| message | non-empty string, at most 64 KiB | On reply, suggest, and add |
| sha256 | 64 hex characters | On put and move |
| project, prefix | string, optional filters | No |
| since | ISO time, optional | No |
| scopes | one or more keys or folder prefixes | On comments list |
| all | boolean, default false | No |
| waitingOn | agent or human, optional | No |
| id | integer | On show, reply, and suggest |
| line | integer, at least 1 | On add, unless quote is set |
| quote | string | On add, unless line is set |

`all` defaults to false and hides resolved threads. `waitingOn` is agent or human. Scopes are the strings `docs.scope` already takes. Add needs a line or a quote. Show, reply, and suggest-resolve take one thread id. A listed spec has its key, sha256, size, updated time, and updated-by name. A thread result is the object `present` builds, with its messages.

### How a save stays safe
Get returns the text and its sha256 together, because the HTTP get hides the version in a header. Put passes that sha256 into `putSync` as If-Match. Move passes it into `moveSpec` the same way.

If the spec changed, the tool writes nothing. The error includes the current sha256 and the current text, the same 412 body `specFail` builds. A put that still holds the sha256 from before a phone edit returns that text and does not save. A missing sha256 is an error, the same 428 the HTTP put returns. Creating a key that exists is an error, and the old text stays.

The recorded editor is the tool's `author`, with kind `agent`. `putSync` stores that name as who updated the spec. A comment stores it as the message author. The kind stays agent, so this path still cannot resolve a thread.

### What the Worker reuses
Reads call the functions the HTTP routes already use, and they record no author. Spec reads call `listSpecs` and `readSpec`. Both live on `R2DocSource`. Comment reads call `listThreads` and `present`.

Writes call `handle` as an agent, using the tool's author. Spec writes go through `specs`. Create and replace call `createSync` and `putSync`. They live in `worker/docs.js`. Move also calls `moveSpec`, which calls `renameDocument`, so threads keep their ids. Comment writes go through `agentWrite`. Reply calls `reply`. Suggest-resolve calls `setStatus` with status `suggested`. Add calls `createThread`. `agentAuthor` checks the name first. This path does not call `pageOrigin`. That check stays on human writes.

### Limits and errors
Spec text is at most 512 KiB, the existing spec body cap. A comment message is at most 64 KiB, the existing comment body cap. The whole POST is at most 544 KiB, so a spec plus its envelope still fits. A larger body is HTTP 413 and writes nothing.

One client IP may make 60 calls a minute, and at most 10 of those may be writes. The next call is HTTP 429 and writes nothing. The Worker has no rate counter today, so this cap is new, and a public URL with no key needs one.

A failed tool is HTTP 200 with the result marked as an error. The object is the JSON body `handle` already returns. A body that is not JSON-RPC is HTTP 400. A down comment store returns the existing 503 and writes nothing. An unknown spec or thread, a blank message, and a bad line are tool errors too, and they write nothing.

### What to verify
- `tools/list` returns these ten names and does not offer resolve or reopen.
- A put that sends the sha256 from get stores `author` as who updated the spec.
- A put that sends an older sha256 returns the current text and does not change the spec.
- The same `requestId` a second time does not add a revision or a message.
- Reply and suggest-resolve record `author`, and the suggested thread waits on the human.
- Add works with a line, and add works with a quote.
- The name `bot (cursor)` is refused, and a foreign Origin returns 403.
- A body of 544 KiB plus one byte returns 413, and the 11th write in a minute returns 429.
- An empty human email list still serves this path.

### Invariants
- A tool name and its fields do not change when login is added.
- A write records the tool's author, never the open-mode human email.
- A stale put or move does not change the spec.
- This path cannot resolve or reopen a thread, and a repeated `requestId` does not write twice.
