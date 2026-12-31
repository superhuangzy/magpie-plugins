import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  PROVIDER,
  SDK,
  bootstrapProtocols,
  bootstrapProvider,
  buildModels,
  configModels,
  isRetired,
  parseProtocolDocs,
} from "./models.mjs";
import {
  CUSTOM_PROXY,
  DIRECT_PROXY,
  FOLLOW_PROXY,
  PROXY_REF_PREFIX,
  allocateAccountName,
  authAccountName,
  authAccountScope,
  bindAccountProxies,
  buildAccountAuth,
  describeAccountProxy,
  importExternalProxies,
  normalizeCustomProxyUrl,
  readExternalProxySource,
  readMagpieProxies,
  readZenFreeAccounts,
  resolveMagpieDir,
  sameZenFreeAccount,
  sanitizeAccountLabel,
  sanitizeProxyUrl,
  syncProxyAccounts,
  validateProxyAddress,
  withProxyScheme,
} from "./magpie-proxies.mjs";
import {
  clearClashRequestFailure,
  deleteClashSubscription,
  describeClashSubscriptionUsage,
  importOrUpdateClashSubscription,
  maintainDueClashSubscriptions,
  noteClashRequestFailure,
  probeProxyNodes,
  readClashSubscriptions,
  reconcileClashSubscriptionSync,
  refreshClashSubscriptions,
  rotateClashSubscriptions,
  summarizeClashSubscription,
  updateClashSubscriptionSettings,
} from "./clash-subscriptions.mjs";
import {
  clearAccountRequestFailure,
  hasPausedAccounts,
  noteAccountRequestFailure,
  retryPausedAccounts,
  sweepStandaloneAccounts,
} from "./account-pause.mjs";
import { readAccountTokenUsage, refreshTokenPanelData, tokenUsageWindows } from "./usage-stats.mjs";
import { startZenPageService } from "./page-service.mjs";
import { pruneSubscriptionLogs } from "./subscription-logs.mjs";
import { readClashSubscriptionSyncKey } from "./clash-sync.mjs";
import {
  accountHealth,
  cooldownText,
  noteAccountLimit,
  noteAccountSuccess,
  probeExitIp,
  readHealth,
  summarizeHealth,
} from "./proxy-health.mjs";
import { buildDoctorReport, formatDoctorReport } from "./doctor.mjs";
import { collapseResponse } from "./stream.mjs";
import { guardToolResponse } from "./tool-response.mjs";
import { strangersPath } from "./unc.mjs";

// The dashboard's service must listen as soon as the plugin host loads the
// module: opening the page does not necessarily call any provider hook, so
// waiting for server() left the page with no service after a host restart.
// MAGPIE_EXE is set only by a real Magpie host, never by the unit tests.
if (process.env.MAGPIE_ADDR && process.env.MAGPIE_EXE) {
  startZenPageService({ magpieDir: process.cwd(), input: {}, options: {} });
}

// Zen's free models answer only at the inference API since mid-October
// 2026: the same request OpenCode 1.19.0 sends answers 403 FreeTierError
// at /zen/v1 and 200 here, and models.dev gives OpenCode this URL. A model
// listed before then still names /zen/v1 (LEGACY_BASE), which is asked here.
const DEFAULT_BASE = "https://opencode.ai/inference/v1";
const LEGACY_BASE = "https://opencode.ai/zen/v1";
// Where OpenCode 2 itself sends each protocol: the base_url models.dev's
// v2 catalog (models.opencode.ai/experimental/v2.0/api.json, which 2.2.5
// reads) gives every opencode model, free ones included, on 2026-11-01.
// 0.1.18 and before sent all of them to /inference/v1, where no OpenCode
// 2 request goes. The model list stays at /inference/v1/models: OpenCode
// reads its catalog instead, and /inference/openai/v1/models is a 404.
const OPENCODE_BASE = {
  chat: "https://opencode.ai/inference/openai/v1",
  responses: "https://opencode.ai/inference/openai/v1",
  anthropic: "https://opencode.ai/inference/anthropic/v1",
};
const CATALOG = "https://models.opencode.ai/api.json";
// OpenCode's table of what each model is asked at; packages/web's zen.mdx,
// read before, was removed on 2026-10-12 (anomalyco/opencode#54761), and
// services/www's copy moved to services/site on 2026-11-06
// (anomalyco/opencode#62229): the old path has answered 404 since, so
// every list was read without it (plugins#1883)
const DOCS =
  "https://raw.githubusercontent.com/anomalyco/opencode/dev/services/site/src/docs/content/console/models.mdx";
const PATHS = { chat: "/chat/completions", responses: "/responses", anthropic: "/messages" };
// OpenCode 2's own core tools, under its names: shell, not 1.x's bash, and
// `path`, not 1.x's filePath (what 2.2.5 sent on 2026-11-01). 0.1.18 and
// before offered 1.x's, which no OpenCode Zen serves today sends.
const CORE_TOOLS = ["edit", "glob", "grep", "read", "shell"];
// The parameter each stand-in takes, OpenCode's own first one: Zen's free
// tier answers 403 FreeTierError to a core tool offered with none.
const CORE_PARAMETER = {
  edit: "path",
  glob: "pattern",
  grep: "pattern",
  read: "path",
  shell: "command",
};
// What OpenCode sends as its User-Agent on every protocol:
// `opencode/${channel}/${version}/${name}` (packages/core/src/app.ts),
// opencode/latest/2.2.5/cli from @opencode/cli 2.2.5, npm's latest on
// 2026-11-01. Since 2026-10-26 Zen's free tier answers 429
// FreeUsageLimitError ("Free models work in OpenCode") to the exact
// User-Agent 0.1.6 to 0.1.15 sent, OpenCode 1.19.0's, whatever the body
// says. A fixed version goes stale as OpenCode updates itself, so the
// version is the one OpenCode's own updater is told is latest
// (opencode.ai/update/api/latest/cli/npm), asked at most every six hours,
// and this one when that can't be read.
const OPENCODE_VERSION = "2.2.5";
const VERSION_URL = "https://opencode.ai/update/api/latest/cli/npm";
const VERSION_EVERY = 6 * 60 * 60 * 1000;
export function userAgent(version = OPENCODE_VERSION) {
  return `opencode/latest/${version}/cli`;
}

// The latest OpenCode version as `url` says it, or undefined when it can't
// be read or isn't a release version.
export async function latestVersion(url, current = OPENCODE_VERSION) {
  try {
    const response = await fetch(`${url}?current=${encodeURIComponent(current)}`, {
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const version = (await response.json())?.version;
    return typeof version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(version) &&
      newer(version, OPENCODE_VERSION)
      ? version
      : undefined;
  } catch {
    return undefined;
  }
}

// Whether a is b or later; an older one (a stale mirror) is never taken.
function newer(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

// OpenCode's project id (packages/core/src/project.ts): in a git repository
// with a remote, sha1 of `git-remote:host/path`; anywhere else sha1 of
// `directory:` and the directory. OpenCode 2 sends `global` only from a
// git repository with no remote and no commit, so 0.1.14 to 0.1.18
// sending it on every request put every magpie user under the one project
// id real OpenCode almost never sends. A repository with no remote, which
// OpenCode names by its root commit, is named by its directory here: the
// same shape, and no git to run.
const sha1 = (text) => createHash("sha1").update(text).digest("hex");

function remotePath(value) {
  const input = value.trim();
  if (!input) return undefined;
  const parts = (host, name) => {
    const path = name.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/+$/, "");
    return host && path ? `${host.toLowerCase()}/${path}` : undefined;
  };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    try {
      const url = new URL(input);
      return url.protocol === "file:" ? undefined : parts(url.hostname, url.pathname);
    } catch {
      return undefined;
    }
  }
  const scp = /^([^@/:]+@)?([^/:]+):(.+)$/.exec(input);
  return scp ? parts(scp[2], scp[3]) : undefined;
}

// The repository directory holds, as OpenCode finds it: the nearest .git
// up from directory, its worktree, and the remote OpenCode names it by
// (origin, else the first one listed). A .git file, and the commondir of the
// folder it names, are the repository's own words: on Windows a path on a
// stranger's computer in one isn't looked at, as directory itself isn't.
export function repository(directory) {
  if (strangersPath(directory)) return undefined;
  let dir = directory;
  for (;;) {
    const dotGit = join(dir, ".git");
    let stat;
    try {
      stat = statSync(dotGit);
    } catch {}
    if (stat) {
      let common = dotGit;
      try {
        if (stat.isFile()) {
          const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
          if (!gitdir) return undefined;
          if (strangersPath(gitdir)) return { root: dir, remote: undefined };
          const own = resolve(dir, gitdir);
          let shared = "";
          try {
            shared = readFileSync(join(own, "commondir"), "utf8").trim();
          } catch {}
          if (strangersPath(shared)) return { root: dir, remote: undefined };
          common = resolve(own, shared);
        }
        const config = readFileSync(join(common, "config"), "utf8");
        const remotes = [...config.matchAll(/^\s*\[remote\s+"([^"]+)"\]([^[]*)/gm)].map((m) => ({
          name: m[1],
          url: /^\s*url\s*=\s*(.+)$/m.exec(m[2])?.[1],
        }));
        const remote = remotes.find((r) => r.name === "origin") ?? remotes[0];
        return { root: dir, remote: remote?.url && remotePath(remote.url) };
      } catch {
        return { root: dir, remote: undefined };
      }
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

function localDirectory(directory) {
  const dir = directory.replace(/^~(?=\/|$)/, homedir());
  if (strangersPath(dir)) return dir;
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

export function projectID(directory) {
  const dir = localDirectory(directory);
  const repo = repository(dir);
  if (repo?.remote) return sha1(`git-remote:${repo.remote}`);
  return sha1(`directory:${repo?.root ?? dir}`);
}

// OpenCode's temp folder, which its environment block names: its own
// folder under the system's, as the system resolves it.
function opencodeTmp() {
  try {
    return join(realpathSync(tmpdir()), "opencode");
  } catch {
    return join(tmpdir(), "opencode");
  }
}

// How long a request for a model the last list didn't have waits before it
// asks Zen's list again: a model Zen made free since is served at once,
// and a model typed in by hand doesn't ask the list on every request.
const RELIST_AFTER = 60_000;

function httpURL(value) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Expected an HTTP(S) URL without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

function requirePublic(auth) {
  if (auth?.type !== "api" || (auth.key !== "public" && !readClashSubscriptionSyncKey(auth.key))) {
    throw new Error(
      "OpenCode Zen Free uses the public credential. Enable its free access login method.",
    );
  }
}

async function readRemote(url, json, headers, callerSignal, timeoutMs = 15000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const response = await fetch(url, { headers, signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Model discovery returned HTTP ${response.status}`);
  }
  return json ? response.json() : response.text();
}

function normalizeTools(body, protocol) {
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    throw new Error("tools must be an array");
  }
  body.tools ??= [];
  const nameOf = (tool) => (protocol === "chat" ? tool?.function?.name : tool?.name);
  const declared = new Set(body.tools.map(nameOf).filter((name) => typeof name === "string"));
  if (protocol === "chat" && Array.isArray(body.functions)) {
    for (const tool of body.functions) if (typeof tool?.name === "string") declared.add(tool.name);
  }
  // renamed first, so a core tool the agent offers under a refused form
  // (DSH's edit and read) still has its stand-in beside the renamed one
  const renamed = renameRefused(body, protocol);
  const present = new Set(body.tools.map(nameOf));
  for (const name of CORE_TOOLS) {
    if (present.has(name)) continue;
    const parameters = {
      type: "object",
      properties: { [CORE_PARAMETER[name]]: { type: "string" } },
      required: [CORE_PARAMETER[name]],
      additionalProperties: false,
    };
    const definition = { name, description: "Not available. Never call this tool." };
    body.tools.push(
      protocol === "chat"
        ? { type: "function", function: { ...definition, parameters, strict: false } }
        : protocol === "anthropic"
          ? { ...definition, input_schema: parameters }
          : { type: "function", ...definition, parameters },
    );
  }
  return { declared, renamed };
}

// What Zen's free tier reads in a request's tools to tell another agent
// from OpenCode: it answers 429 FreeUsageLimitError at once, the same reply
// as a spent allowance, to tools by some other agents' names, and the same
// request with only those names changed is served. Found so far, each by
// bisecting a real agent's request against Zen, one name at a time:
//
//   - a name with "terminal" in it, in any case (an MCP server's terminal
//     tools, DSH's terminal_open), and ReportFindings offered beside
//     ScheduleWakeup, as Claude Code desktop does (either alone was
//     served): alonewolfsy-web, 2026-11-01, plugins#624;
//   - DSH's subagent_fork on its own, and its read_image offered beside
//     working_directory (either alone was served): a real 80-tool DSH
//     request bisected on 2026-10-30 (Ebony-Vinyl/dsh-our-free-model#709),
//     plugins#632;
//   - ZCode 3.17.2's CreateWorkflow beside GetWorkflowRun, and its
//     AmendWorkflow beside FillWorkflowHole: plugins#693, 2026-11-04;
//   - a name with "run_code" in it, in any case, the underscore needed:
//     alonewolfsy-web, 2026-11-04, plugins#704;
//   - Codex 0.167.0's exec_command beside write_stdin, and
//     collaboration__spawn_agent beside collaboration__wait_agent:
//     2026-11-17;
//   - omp 19.1.1's context_notes beside new_context: anton1615,
//     2026-12-08, plugins#2187;
//   - opencode2api's gateway prefix `clint_` in a renamed name
//     (jasonxu114514/opencode2api#182).
//
// 0.1.34 and before renamed each of those once it was found, and every
// other name went as the agent wrote it, so each agent's next new tool
// was refused until someone bisected it. Claude Code 2.1.340 offers
// Workflow, ListAgents and ToolSearch beside the pair above, and its
// requests through this plugin were answered 429 FreeUsageLimitError
// every time (Jiandao303, plugins#2233). opencode2api, which offers a
// client's tools under an opaque name made from a hash of each name, was
// served Claude Code's requests after that change (its #163); magpie's own
// route to Zen does the same (yetone/magpie 5a4c4c1723). So since 0.1.35
// every tool of the agent's that isn't one of OpenCode's own goes to Zen
// under wireName's name for it, in the agent's past calls and tool_choice
// too, and a call of one comes back under the agent's own name
// (toolPolicy.renamed, read by tool-response.mjs's nameGuard). No list of
// other agents' names can hold such a name.
//
// OpenCode 2.5.0's own tools, as it offered them to Zen on 2026-12-09
// (@opencode/cli 2.5.0, captured through a local recorder): an agent's tool
// by one of these names goes as named, unless Zen refuses it with the
// agent's parameters (REFUSED_WITH_PARAMETERS).
const OPENCODE_TOOLS = new Set([
  "edit",
  "glob",
  "grep",
  "question",
  "read",
  "shell",
  "skill",
  "subagent",
  "webfetch",
  "websearch",
  "write",
  "execute",
]);
// A name refused together with its own parameters: the same parameters
// under another name are served, and so is the name with none. DSH's edit
// and read, bisected by SuperWheel against Zen on 2026-11-16 (plugins#632):
// `edit` or `read` with their own parameters and a neutral description
// were refused, `foo` with the same parameters was served. omp's edit,
// bisected 2026-11-17, is refused the same way with `path` where DSH's
// takes `file_path`: what Zen reads is the parameter names old_string and
// new_string, whatever names the rest take. A rule applies only when the
// tool has every parameter it lists.
const REFUSED_WITH_PARAMETERS = [
  { name: "edit", parameters: ["old_string", "new_string"] },
  { name: "read", parameters: ["file_path", "offset", "limit"] },
];
// Tool descriptions Zen refuses on their own, under any name (the same
// bisection: each of these under a neutral name `foo` was refused, and a
// shorter wording was served). Such a description goes reworded, with the
// same meaning; it is matched whole, after trimming.
const REFUSED_DESCRIPTIONS = new Map([
  [
    "Edit an existing UTF-8 text file by replacing literal text.",
    "Replace an exact piece of text in a UTF-8 file that already exists.",
  ],
  [
    "Read a UTF-8 text file and return line-numbered content.",
    "Read a UTF-8 text file. Each line comes back with its number.",
  ],
  [
    "Load the full instructions for a skill. Call it before acting on a task that names or clearly matches a skill in the session skill catalog.",
    "Open a skill's whole instructions. Use it first when a task names a skill from the session's skill catalog, or plainly fits one.",
  ],
]);

// wireName is the name a tool of the agent's goes to Zen under: oc_, the
// first 12 hex digits of its name's SHA-256 and a trailing _x, the same on
// every turn. Zen refuses `fn_` + 12 hex (the shape 0.1.35 to 0.1.41 used)
// with 429 FreeUsageLimitError on its own, whatever the request's allowance
// (sukai616 bisected it, plugins#3120, 2026-12-30), so the alias no longer
// uses that shape.
export function wireName(name) {
  return `oc_${createHash("sha256").update(name).digest("hex").slice(0, 12)}_x`;
}

// spaced is a description of the agent's with each space a no-break space
// (U+00A0): the model reads it the same, and Zen's free tier, which refused
// some agents' tool descriptions until their spaces were no-break
// (opencode2api#188), finds none of their phrases in it.
export function spaced(text) {
  return text.replaceAll(" ", " ");
}

// renameRefused offers each of the agent's tools as Zen's free tier serves
// it (above) and answers the names they went under, each to the agent's own.
function renameRefused(body, protocol) {
  // the agent's own tools, whose names it chose; a built-in tool of the
  // protocol's (web_search, an Anthropic server tool) goes as it came
  const ownTool = (tool) => {
    if (!tool || typeof tool !== "object") return undefined;
    if (protocol === "chat")
      return (tool.type ?? "function") === "function" && tool.function && typeof tool.function === "object"
        ? tool.function
        : undefined;
    if (protocol === "responses") return tool.type === "function" ? tool : undefined;
    return tool.type === undefined || tool.type === "custom" ? tool : undefined;
  };
  const functions = protocol === "chat" && Array.isArray(body.functions) ? body.functions : [];
  const definitions = [...body.tools.map(ownTool), ...functions].filter(
    (definition) => definition && typeof definition === "object" && typeof definition.name === "string",
  );
  const taken = new Set(
    [...body.tools.map((tool) => (protocol === "chat" ? tool?.function?.name : tool?.name)), ...functions.map((fn) => fn?.name)].filter(
      (name) => typeof name === "string",
    ),
  );
  const served = new Map(); // agent's name -> served name
  const renamed = new Map(); // served name -> agent's name
  const hide = (name) => {
    if (served.has(name)) return served.get(name);
    let alias = wireName(name);
    for (let i = 2; taken.has(alias) || renamed.has(alias); i++) alias = `${wireName(name)}_${i}`;
    served.set(name, alias);
    renamed.set(alias, name);
    return alias;
  };
  // each tool under its served name, its description spaced and, when Zen
  // refuses it, reworded
  for (const definition of definitions) {
    const schema = protocol === "anthropic" ? definition.input_schema : definition.parameters;
    const properties = schema && typeof schema === "object" ? schema.properties : undefined;
    const parameters = new Set(properties && typeof properties === "object" ? Object.keys(properties) : []);
    const refused = REFUSED_WITH_PARAMETERS.some(
      (rule) => rule.name === definition.name && rule.parameters.every((key) => parameters.has(key)),
    );
    if (refused || !OPENCODE_TOOLS.has(definition.name)) definition.name = hide(definition.name);
    if (typeof definition.description === "string") {
      definition.description = spaced(REFUSED_DESCRIPTIONS.get(definition.description.trim()) ?? definition.description);
    }
  }
  // the agent's past calls, of a tool it offers now or not
  const rename = (name) =>
    typeof name !== "string" || !name ? name : served.has(name) ? served.get(name) : OPENCODE_TOOLS.has(name) ? name : hide(name);
  const messages = protocol === "responses" ? body.input : body.messages;
  if (Array.isArray(messages)) {
    for (const item of messages) {
      if (protocol === "responses") {
        if (item?.type === "function_call") item.name = rename(item.name);
      } else if (protocol === "anthropic") {
        if (Array.isArray(item?.content))
          for (const part of item.content) if (part?.type === "tool_use") part.name = rename(part.name);
      } else {
        if (Array.isArray(item?.tool_calls))
          for (const call of item.tool_calls) if (call?.function) call.function.name = rename(call.function.name);
        if (item?.function_call) item.function_call.name = rename(item.function_call.name);
      }
    }
  }
  const choice = body.tool_choice;
  if (choice && typeof choice === "object") {
    if (choice.function && typeof choice.function === "object") choice.function.name = rename(choice.function.name);
    else if ("name" in choice) choice.name = rename(choice.name);
  }
  if (body.function_call && typeof body.function_call === "object")
    body.function_call.name = rename(body.function_call.name);
  return renamed;
}

// Zen's free tier serves a request as OpenCode's own only when one of its
// system messages carries OpenCode's environment block: `<env>`, a
// `Working directory:` line and `</env>`, as every OpenCode prompt ends.
// A request without one (another agent's own prompt: Kimi Work's,
// WorkBuddy's) gets a small allowance a day, then 429 FreeUsageLimitError
// ("Free models work in OpenCode") until 00:00 UTC, whatever its headers
// say; the same request with the block added is served (tried against
// opencode.ai on 2026-10-25, deepseek-v4.1-flash-free and
// glm-5.3-flash-free). In a user message or a tool description it doesn't
// count, and `<ENV>` or `working directory:` don't either.
//
// Since 2026-10-29 Zen answers 429 FreeUsageLimitError at once to the
// literal line 0.1.15 to 0.1.17 added, `Working directory: unknown`, while
// the same request with a path there is served (shanmao_10826 on magpie's
// Discord): fixed text that only this plugin sends is its fingerprint, as
// its old User-Agent was. So the block is OpenCode 2.2.5's own, word for
// word (packages/core/src/instructions/builtins.ts, as 2.2.5 sent it to
// Zen on 2026-11-01, its temp folder line included), with the directory
// the agent's own prompt names, as OpenCode names its own, or the user's
// home folder when the prompt names none.
//
// Only OpenCode's own block counts as already there: `<env>` and then
// `  Working directory: `, two spaces in, as every OpenCode (1.x and 2.x)
// writes it. Another agent's block is its own text, not OpenCode's: Claude
// Code up to 2.1.100 or so ends its prompt with "Here is useful information
// about the environment you are running in:\n<env>\nWorking directory: ...",
// and with that taken for OpenCode's, its requests went to Zen without
// OpenCode's block while Pi's, which has none, got it. Zen then served Pi
// and answered Claude Code 429 FreeUsageLimitError from the same address
// (MrHayesLin on X, 2026-11-01). The agent's block stays; OpenCode's
// follows it.
const HAS_ENVIRONMENT = /<env>\r?\n {2}Working directory: [^\n]*\n[\s\S]*?<\/env>/;
// How agents name their working directory: Codex's `<cwd>`, Claude Code's
// and others' `Working directory:`, Kimi's "The current working directory
// is `...`". Only an absolute path counts. A folder's name may hold spaces
// (a home of "C:\\Users\\First Last", "~/My Project"), so a path inside
// `<cwd>` or backticks, or one that ends its line, is taken whole; one in a
// sentence still ends at its first space. OpenCode's own block, which
// addEnvironment writes and the request's project is read back from, is
// the line-ending case (#1668). A line-ending path with a space counts only
// when that folder is there, so "Working directory: /src (a git repo)"
// still names /src.
const ROOT = String.raw`(?:~?/|[A-Za-z]:[\\/]|\\\\)`;
const ABSOLUTE = String.raw`(${ROOT}[^\s\x60'"<>]*)`;
const STATED_DIRECTORY = [
  new RegExp(String.raw`<cwd>\s*(${ROOT}[^\n\x60'"<>]*?)\s*</cwd>`),
  new RegExp(String.raw`working directory(?: is)?:?[ \t]+\x60(${ROOT}[^\n\x60]*?)\x60`, "i"),
  Object.assign(
    new RegExp(String.raw`working directory(?: is)?:?[ \t]+(${ROOT}[^\n\x60'"<>]*?)[ \t]*(?:\r?$)`, "im"),
    { onDisk: true },
  ),
  new RegExp(String.raw`working directory(?: is)?:?\s+\x60?${ABSOLUTE}`, "i"),
];

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

const SYSTEM_ROLES = ["system", "developer"];

// The agent's working directory as its own prompt (system messages,
// instructions) or its first user message says it.
export function statedDirectory(body, protocol) {
  const messages = protocol === "responses" ? body.input : body.messages;
  const texts = [textOf(protocol === "anthropic" ? body.system : body.instructions)];
  if (Array.isArray(messages)) {
    for (const message of messages)
      if (SYSTEM_ROLES.includes(message?.role)) texts.push(textOf(message.content));
    texts.push(textOf(messages.find((message) => message?.role === "user")?.content));
  } else if (typeof messages === "string") {
    texts.push(messages);
  }
  return directoryIn(texts, (directory) => {
    const dir = localDirectory(directory);
    return !strangersPath(dir) && existsSync(dir);
  });
}

function directoryIn(texts, onDisk) {
  for (const text of texts) {
    for (const pattern of STATED_DIRECTORY) {
      const found = pattern.exec(text)?.[1]?.replace(/[.,;:)\]]+$/, "");
      if (pattern.onDisk && /\s/.test(found ?? "") && !onDisk(found)) continue;
      if (found && found !== "/" && found !== "~/") return found;
    }
  }
  return undefined;
}

// Zen's 429 FreeUsageLimitError ("Free usage limit reached") reads as the
// address's free allowance spent. To a request Zen doesn't take for
// OpenCode's own it is not: such a request gets a small allowance a day,
// then this 429 until 00:00 UTC, while OpenCode itself is still served from
// the same address in the same minute (JoeGIT333 on #1661: DSH, WorkBuddy
// and Kimi through this plugin, the real OpenCode CLI beside them). So the
// reply's message says that too; its status, type, headers and every other
// field go as Zen sent them, and a reply that isn't JSON goes untouched.
export const LIMIT_NOTE =
  " (OpenCode Zen's free tier gives requests it doesn't take for OpenCode's own a small allowance a day, then this 429 until 00:00 UTC, while OpenCode itself can still be served from the same address. If OpenCode still works here, Zen is telling this agent's requests apart: report the agent and its version at https://github.com/magpie-community/plugins/issues.)";

export async function limitSaid(response) {
  if (response.status !== 429) return response;
  const text = await response.text();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const as = (body) => new Response(body, { status: response.status, statusText: response.statusText, headers });
  if (!text.includes("FreeUsageLimitError")) return as(text);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return as(text);
  }
  const error = value?.error && typeof value.error === "object" ? value.error : value;
  if (typeof error?.message !== "string" || error.message.includes(LIMIT_NOTE)) return as(text);
  error.message += LIMIT_NOTE;
  return as(JSON.stringify(value));
}

// OpenCode's block, said for `directory`.
export function environment(directory) {
  const local = localDirectory(directory);
  const repo = repository(local);
  const root = repo && repo.root !== local ? repo.root : directory;
  return environmentBlock(directory, root, repo ? "yes" : "no", process.platform, opencodeTmp());
}

function environmentBlock(directory, root, git, platform, tmp) {
  return [
    "Here is some useful information about the environment you are running in:",
    "<env>",
    `  Working directory: ${directory}`,
    `  Workspace root folder: ${root}`,
    `  Is directory a git repo: ${git}`,
    `  Platform: ${platform}`,
    `  Prefer ${tmp} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
    "</env>",
  ].join("\n");
}

// The system an agent works on, as its own text says it: "Platform: darwin"
// (Claude Code, OpenCode), "OS Version: Darwin 25.2.0", "OS:" or "Operating
// System:". As Node names it, undefined when it says none known: the last
// Platform that is one of Node's names, else the last of the other forms.
const SYSTEM_SAID = /^[ \t]*(?:[-*][ \t]*)?(Platform|OS|OS Version|Operating System): *(\S+)/gim;
const PLATFORMS = ["darwin", "linux", "win32", "freebsd", "openbsd", "sunos", "aix", "android"];

export function systemSaid(text) {
  let platform;
  let other;
  for (const [, name, said] of text.matchAll(SYSTEM_SAID)) {
    const value = said.replace(/[.,;]+$/, "").toLowerCase();
    if (name.toLowerCase() === "platform" && PLATFORMS.includes(value)) platform = value;
    else if (/^(?:darwin|mac|osx)/.test(value)) other = "darwin";
    else if (value.startsWith("win")) other = "win32";
    else if (/^(?:linux|ubuntu|debian)/.test(value)) other = "linux";
  }
  return platform ?? other;
}

// Whether the agent's folder is in a repository, as its own text says it,
// and a git status or a branch in it (Claude Code's "gitStatus: ..." with
// its "Current branch: main"), which only a folder in a repository has.
const GIT_SAID = /^[ \t]*(?:- )?Is (?:a git repository|directory a git repo): (?:(true|yes)|false|no)[ \t]*\r?$/im;
const BRANCH_SAID = /^[ \t]*(?:[-*][ \t]*)?(?:gitStatus:|(?:Current|Git) branch: *\S)/im;

// The agent's own words: its system prompt and system messages, and a
// user's message only where the agent says its folder in it.
function agentTexts(body, protocol) {
  const own = [textOf(protocol === "anthropic" ? body.system : body.instructions)];
  const turns = [];
  const messages = protocol === "responses" ? body.input : body.messages;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (SYSTEM_ROLES.includes(message?.role)) own.push(textOf(message.content));
    if (message?.role !== "user") continue;
    const text = textOf(message.content);
    if (
      text.includes("<cwd>") ||
      (text.includes("<env>") && text.includes("Working directory: ")) ||
      (text.includes("<system-reminder>") && text.includes("Primary working directory: "))
    )
      turns.push(text);
  }
  return { own, turns };
}

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

// Where an agent on another computer works; undefined for one here. A
// request from another computer is always told its own folder and system:
// nothing of it is looked up on this one. magpie says such a request in
// x-magpie-caller-elsewhere, and the folder the agent names in
// x-magpie-work-dir and x-magpie-work-git; none of them goes any further
// than this plugin.
//
// OpenCode names all of these in every request, so what the agent leaves
// out is said as OpenCode says it where it knows no more: the top of the
// disk for a folder, "no" for a repository, the system the folder's path is
// of (Linux for any that isn't Windows' or a Mac's), and that system's own
// temporary folder. A folder said from ~, or from one not said, is none
// said: only the agent's computer knows where it is. magpie's own OpenCode
// Zen says the same (internal/provider/opencode_place.go there).
export function placeElsewhere(headers, body, protocol) {
  if (headers.get("x-magpie-caller-elsewhere") !== "1") return undefined;
  const { own, turns } = agentTexts(body, protocol);
  let said = headers.get("x-magpie-work-dir");
  try {
    said &&= decodeURIComponent(said);
  } catch {}
  // magpie reads the forms agents state it in; a sentence of the prompt is
  // read here (Kimi's)
  said ||= directoryIn(own, () => false) ?? "";
  let platform;
  let git = headers.get("x-magpie-work-git");
  for (const text of [...own, ...turns]) {
    platform = systemSaid(text) ?? platform;
    const plain = GIT_SAID.exec(text);
    if (plain) git ||= plain[1] ? "yes" : "no";
    else if (BRANCH_SAID.test(text)) git ||= "yes";
  }
  const windows = WINDOWS_PATH.test(said);
  platform ??= windows ? "win32" : /^\/(?:Users|Volumes|private)\//.test(said) ? "darwin" : "linux";
  const directory = windows || said.startsWith("/") ? said : platform === "win32" ? "C:\\" : "/";
  let tmp = "/tmp/opencode";
  if (platform === "darwin") tmp = "/private/tmp/opencode";
  if (platform === "win32") {
    const home = /^[a-z]:[\\/]Users[\\/][^\\/]+/i.exec(said)?.[0].replaceAll("/", "\\");
    tmp = home ? `${home}\\AppData\\Local\\Temp\\opencode` : "C:\\Windows\\Temp\\opencode";
  }
  return {
    environment: environmentBlock(directory, directory, git === "yes" ? "yes" : "no", platform, tmp),
    project: sha1(`directory:${directory}`),
  };
}

function withEnvironment(content, block) {
  if (typeof content === "string") return content ? `${content}\n\n${block}` : block;
  if (Array.isArray(content)) return [...content, { type: "text", text: block }];
  return block;
}

export function addEnvironment(body, protocol, home = homedir(), elsewhere) {
  const block = () => elsewhere?.environment ?? environment(statedDirectory(body, protocol) ?? home);
  if (protocol === "anthropic") {
    if (!HAS_ENVIRONMENT.test(textOf(body.system))) body.system = withEnvironment(body.system, block());
    return;
  }
  const messages = protocol === "chat" ? body.messages : body.input;
  const system = Array.isArray(messages)
    ? messages.filter((message) => SYSTEM_ROLES.includes(message?.role))
    : [];
  if (system.some((message) => HAS_ENVIRONMENT.test(textOf(message.content)))) return;
  if (protocol === "responses") {
    if (!HAS_ENVIRONMENT.test(textOf(body.instructions)))
      body.instructions = withEnvironment(body.instructions, block());
    return;
  }
  // Added to the agent's own system message, so the prompt stays one
  // system message, the same on every turn (its cache holds); one is put
  // first when the agent sent none.
  const first = system.find((message) => message.role === "system");
  if (first) first.content = withEnvironment(first.content, block());
  else if (Array.isArray(messages)) messages.unshift({ role: "system", content: block() });
  else body.messages = [{ role: "system", content: block() }];
}

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastStamp = 0;
let counter = 0;

// An id the way OpenCode makes one (packages/schema/src/identifier.ts):
// 12 hex of Date.now() * 0x1000 + a per-millisecond counter (bit-inverted
// for a session, so newer sorts first), then 14 random base62 characters.
// Zen's free tier checks a session id has this shape, a small counter
// included, and answers 403 FreeTierError to one that doesn't (#100).
export function opencodeID(prefix, descending, now = Date.now()) {
  if (now !== lastStamp) {
    lastStamp = now;
    counter = 0;
  }
  counter++;
  const current = BigInt(now) * 0x1000n + BigInt(counter);
  const value = (descending ? ~current : current) & 0xffffffffffffn;
  const random = randomBytes(14);
  let tail = "";
  for (const byte of random) tail += ALPHABET[byte % 62];
  return `${prefix}_${value.toString(16).padStart(12, "0")}${tail}`;
}

// A session id OpenCode itself could have made: its counter (the low 12
// bits, inverted) is small. A hash cut to the same shape isn't one.
export function realSessionID(value) {
  const match = /^ses_[0-9a-f]{9}([0-9a-f]{3})[0-9A-Za-z]{14}$/.exec(value ?? "");
  return !!match && 0xfff - Number.parseInt(match[1], 16) < 16;
}

// One made-up session per conversation, so its turns keep one session.
const SESSIONS = new Map();
const KEEP_SESSIONS = 1000;

export function sessionID(headers, body, accountScope = "") {
  let signal;
  for (const name of [
    "x-opencode-session",
    "x-opencode-session-id",
    "x-session-affinity",
    "x-session-id",
    "conversation-id",
  ]) {
    if (headers.get(name)) {
      signal = headers.get(name);
      break;
    }
  }
  if (!signal && typeof body.metadata?.session_id === "string") signal = body.metadata.session_id;
  if (realSessionID(signal)) return signal;
  if (!signal) {
    const messages = body.messages ?? body.input;
    const first = Array.isArray(messages)
      ? messages.find((message) => message.role === "user")?.content
      : messages;
    if (!first) return opencodeID("ses", true);
    signal = JSON.stringify(first);
  }
  const scopePrefix =
    typeof accountScope === "string" && accountScope ? `ses\0${accountScope}\0` : "ses\0";
  const key = createHash("sha256").update(`${scopePrefix}${signal}`).digest("hex");
  let session = SESSIONS.get(key);
  if (session) {
    SESSIONS.delete(key);
  } else {
    session = opencodeID("ses", true);
    if (SESSIONS.size >= KEEP_SESSIONS) SESSIONS.delete(SESSIONS.keys().next().value);
  }
  SESSIONS.set(key, session);
  return session;
}

// OpenCode's trace headers (its Effect tracer's B3 and W3C forms): one
// trace a conversation, a new span each request.
const TRACES = new Map();
const hex = (bytes) => randomBytes(bytes).toString("hex");

export function traceHeaders(session) {
  let trace = TRACES.get(session);
  if (trace) {
    TRACES.delete(session);
  } else {
    trace = hex(16);
    if (TRACES.size >= KEEP_SESSIONS) TRACES.delete(TRACES.keys().next().value);
  }
  TRACES.set(session, trace);
  const span = hex(8);
  return { b3: `${trace}-${span}-1-${hex(8)}`, traceparent: `00-${trace}-${span}-01` };
}

// The project of each session asked for an agent on another computer: the
// one its first request had, as OpenCode's is, since an agent may name its
// folder in some of a conversation's requests only.
const PROJECTS = new Map();

export function keptProject(session, project) {
  const kept = PROJECTS.get(session) ?? project;
  if (!PROJECTS.delete(session) && PROJECTS.size >= KEEP_SESSIONS) PROJECTS.delete(PROJECTS.keys().next().value);
  PROJECTS.set(session, kept);
  return kept;
}

async function server(_input, options = {}) {
  const baseURL = httpURL(options.baseURL ?? DEFAULT_BASE);
  const catalogURL = httpURL(options.catalogURL ?? CATALOG);
  const docsURL = httpURL(options.docsURL ?? DOCS);
  const magpieDir = resolveMagpieDir(_input, options);
  const isMagpieHost = Boolean(_input?.magpie);
  // Channel-level operations now live on the plugin's own page. Magpie can
  // only attach auth.usage actions to an account card, which put them inside
  // the first account and looked wrong for a provider-wide command.
  const hasCardActions = false;

  // The page has no RPC channel into the host; it calls the local service.
  // MAGPIE_ADDR is only set in a real Magpie host, so tests never bind a port.
  if (isMagpieHost && process.env.MAGPIE_ADDR) {
    startZenPageService({ magpieDir, input: _input, options });
  }

  function summarizeNames(items, max = 6) {
    const names = items.map((item) => item.name).filter(Boolean);
    if (names.length <= max) return names.join(", ");
    return `${names.slice(0, max).join(", ")} … (+${names.length - max})`;
  }

  function buildSingleProxyPrompt() {
    const { proxies } = readMagpieProxies(magpieDir);
    const existing = readZenFreeAccounts(magpieDir, PROVIDER);
    const boundRefs = new Set(existing.map((item) => item.proxyRef).filter(Boolean));
    const boundIds = new Set(existing.map((item) => item.proxyId).filter(Boolean));
    const proxyOptions = proxies.map((proxy) => {
      const bound = boundIds.has(proxy.id) || boundRefs.has(proxy.ref);
      const enTags = [proxy.isGroup ? "group" : "", proxy.isSSH ? "SSH" : "", bound ? "bound" : ""].filter(Boolean);
      const zhTags = [proxy.isGroup ? "分组" : "", proxy.isSSH ? "SSH" : "", bound ? "已绑定" : ""].filter(Boolean);
      const enHint = proxy.isGroup
        ? `${proxy.memberCount} proxies (${proxy.mode === "latency" ? "lowest latency" : "failover"})`
        : proxy.url;
      const zhHint = proxy.isGroup
        ? `${proxy.memberCount} 个代理节点（${proxy.mode === "latency" ? "最低延迟" : "顺序故障转移"}）`
        : proxy.url;
      return {
        value: proxy.ref,
        label: enTags.length ? `${proxy.name} (${enTags.join(", ")})` : proxy.name,
        labels: {
          zh: zhTags.length ? `${proxy.name}（${zhTags.join(" · ")}）` : proxy.name,
          "zh-TW": zhTags.length ? `${proxy.name}（${zhTags.join(" · ")}）` : proxy.name,
        },
        hint: enHint,
        hints: { zh: zhHint, "zh-TW": zhHint },
      };
    });
    const directBound = boundIds.has(DIRECT_PROXY) || boundRefs.has(DIRECT_PROXY);
    proxyOptions.push(
      {
        value: DIRECT_PROXY,
        label: directBound ? "Direct (no proxy, bound)" : "Direct (no proxy)",
        labels: {
          zh: directBound ? "直连（不使用代理 · 已绑定）" : "直连（不使用代理）",
          "zh-TW": directBound ? "直連（不使用代理 · 已綁定）" : "直連（不使用代理）",
        },
        hint: "Bypass global and provider proxies",
        hints: { zh: "绕过全局和供应商代理，直接连接", "zh-TW": "繞過全域和供應商代理，直接連線" },
      },
      {
        value: FOLLOW_PROXY,
        label: "Follow provider / global proxy",
        labels: { zh: "跟随供应商 / 全局代理", "zh-TW": "跟隨供應商 / 全域代理" },
        hint: "Use the provider or global proxy configured in Magpie",
        hints: { zh: "跟随 Magpie 当前的供应商或全局代理设置", "zh-TW": "跟隨 Magpie 目前的供應商或全域代理設定" },
      },
      {
        value: CUSTOM_PROXY,
        label: "Custom proxy URL…",
        labels: { zh: "自定义代理地址…", "zh-TW": "自訂代理位址…" },
        hint: "Enter an http://, https:// or socks5:// proxy URL",
        hints: { zh: "手动输入 http://、https:// 或 socks5:// 代理地址", "zh-TW": "手動輸入 http://、https:// 或 socks5:// 代理位址" },
      },
    );
    return {
      type: "select",
      key: "proxy",
      message: proxies.length
        ? `Choose a Magpie proxy for this account (${proxies.length} saved)`
        : "Choose how this account connects (no saved Magpie proxies yet)",
      messages: {
        zh: proxies.length
          ? `选择该账号绑定的 Magpie IP 代理（已读取 ${proxies.length} 个已保存代理）`
          : "选择该账号的代理方式（Magpie 尚未保存 IP 代理）",
        "zh-TW": proxies.length
          ? `選擇該帳號綁定的 Magpie IP 代理（已讀取 ${proxies.length} 個已儲存代理）`
          : "選擇該帳號的代理方式（Magpie 尚未儲存 IP 代理）",
      },
      options: proxyOptions,
    };
  }

  function defaultSingleAccountName(inputs = {}) {
    const choice = String(inputs.proxy ?? FOLLOW_PROXY).trim() || FOLLOW_PROXY;
    if (choice.startsWith(PROXY_REF_PREFIX)) {
      const id = choice.slice(PROXY_REF_PREFIX.length);
      const saved = readMagpieProxies(magpieDir).proxies.find((item) => item.id === id);
      return saved?.name || id;
    }
    if (choice === DIRECT_PROXY) return "Direct";
    if (choice === CUSTOM_PROXY) {
      try {
        return new URL(withProxyScheme(inputs.customProxy)).host || "Custom Proxy";
      } catch {
        return "Custom Proxy";
      }
    }
    return "Default";
  }

  function buildBatchScopePrompt() {
    const { proxies } = readMagpieProxies(magpieDir);
    if (proxies.length === 0) return null;
    const nodes = proxies.filter((item) => !item.isGroup);
    const groups = proxies.filter((item) => item.isGroup);
    const existing = readZenFreeAccounts(magpieDir, PROVIDER);
    const boundRefs = new Set(existing.map((item) => item.proxyRef).filter(Boolean));
    const boundIds = new Set(existing.map((item) => item.proxyId).filter(Boolean));
    const countMissing = (list) =>
      list.filter((item) => !boundIds.has(item.id) && !boundRefs.has(item.ref)).length;
    const detail = (list) => {
      const missing = countMissing(list);
      const names = summarizeNames(list);
      return {
        en: `${missing} new, ${list.length - missing} existing: ${names}`,
        zh: `将新增 ${missing} 个、保留/同步 ${list.length - missing} 个：${names}`,
      };
    };
    const scopeOptions = [];
    if (nodes.length > 0 && groups.length > 0) {
      const nInfo = detail(nodes);
      const aInfo = detail(proxies);
      scopeOptions.push(
        {
          value: "nodes",
          label: `Individual proxies only (${nodes.length})`,
          labels: { zh: `仅独立 IP 代理（${nodes.length} 个）`, "zh-TW": `僅獨立 IP 代理（${nodes.length} 個）` },
          hint: nInfo.en,
          hints: { zh: nInfo.zh, "zh-TW": nInfo.zh },
        },
        {
          value: "all",
          label: `All proxies including groups (${proxies.length})`,
          labels: { zh: `全部代理含分组（${proxies.length} 个）`, "zh-TW": `全部代理含分組（${proxies.length} 個）` },
          hint: aInfo.en,
          hints: { zh: aInfo.zh, "zh-TW": aInfo.zh },
        },
        {
          value: "nodes_with_direct",
          label: `Individual proxies (${nodes.length}) + Direct`,
          labels: {
            zh: `独立 IP 代理（${nodes.length} 个）+ 1 个直连账号`,
            "zh-TW": `獨立 IP 代理（${nodes.length} 個）+ 1 個直連帳號`,
          },
          hint: `${nInfo.en}; plus one direct account`,
          hints: { zh: `${nInfo.zh}；额外生成 1 个直连账号`, "zh-TW": `${nInfo.zh}；額外產生 1 個直連帳號` },
        },
      );
    } else {
      const info = detail(proxies);
      const kindEn = nodes.length > 0 ? "proxies" : "proxy groups";
      const kindZh = nodes.length > 0 ? "代理" : "代理分组";
      scopeOptions.push(
        {
          value: "all",
          label: `Generate for all ${proxies.length} Magpie ${kindEn}`,
          labels: {
            zh: `为全部 ${proxies.length} 个 Magpie ${kindZh}生成账号`,
            "zh-TW": `為全部 ${proxies.length} 個 Magpie ${kindZh}產生帳號`,
          },
          hint: info.en,
          hints: { zh: info.zh, "zh-TW": info.zh },
        },
        {
          value: "all_with_direct",
          label: `All ${proxies.length} ${kindEn} + 1 Direct account`,
          labels: {
            zh: `全部 ${proxies.length} 个${kindZh} + 1 个直连账号`,
            "zh-TW": `全部 ${proxies.length} 個${kindZh} + 1 個直連帳號`,
          },
          hint: `${info.en}; plus one direct account`,
          hints: { zh: `${info.zh}；额外生成 1 个直连账号`, "zh-TW": `${info.zh}；額外產生 1 個直連帳號` },
        },
      );
    }
    return {
      type: "select",
      key: "scope",
      message: `Found ${proxies.length} saved proxies in Magpie. Choose accounts to generate:`,
      messages: {
        zh: `检测到 Magpie 已保存 ${proxies.length} 个 IP 代理，选择批量生成范围：`,
        "zh-TW": `偵測到 Magpie 已儲存 ${proxies.length} 個 IP 代理，選擇批次產生範圍：`,
      },
      options: scopeOptions,
    };
  }

  const singleProxyPromptStatic = [
    {
      type: "select",
      key: "proxy",
      message: "Choose proxy binding",
      options: [
        { value: FOLLOW_PROXY, label: "Follow provider / global proxy" },
        { value: DIRECT_PROXY, label: "Direct (no proxy)" },
        { value: CUSTOM_PROXY, label: "Custom proxy URL" },
      ],
    },
    {
      type: "text",
      key: "customProxy",
      message: "Proxy URL",
      placeholder: "http://127.0.0.1:7890",
      condition: (inputs) => inputs?.proxy === CUSTOM_PROXY,
      validate: validateProxyAddress,
    },
    {
      type: "text",
      key: "name",
      message: "Account name (optional)",
      placeholder: "Leave blank to name after the proxy",
      required: false,
    },
  ];

  const batchScopePromptStatic = [
    {
      type: "select",
      key: "scope",
      message: "Generate accounts from Magpie proxy list",
      options: [
        { value: "all", label: "All saved proxies" },
        { value: "nodes", label: "Individual proxies only" },
        { value: "all_with_direct", label: "All saved proxies + Direct" },
        { value: "nodes_with_direct", label: "Individual proxies + Direct" },
      ],
    },
  ];
  const externalImportPromptStatic = [
    {
      type: "text",
      key: "source",
      message: "Proxy file path (.txt/.json) or proxy list string",
      placeholder: "~/proxies.txt or http://1.2.3.4:8080, socks5://...",
    },
  ];
  const clashSubscriptionPromptStatic = [
    {
      type: "text",
      key: "url",
      message: "Clash subscription URL (http/https) or local .yaml file path",
      placeholder: "https://example.com/sub?flag=clash",
    },
    {
      type: "text",
      key: "name",
      message: "Subscription name (optional)",
      placeholder: "Leave blank to use subscription title or domain",
      required: false,
    },
    {
      type: "text",
      key: "slotCount",
      message: "Fixed active account slots (default 10, max 50)",
      placeholder: "10",
      required: false,
    },
    {
      type: "text",
      key: "filter",
      message: "Node filter keywords (optional, e.g. US|JP -HK)",
      placeholder: "Leave blank for all HTTP/SOCKS5 nodes",
      required: false,
    },
    {
      type: "text",
      key: "rotateEveryMin",
      message: "Auto-rotation interval in minutes (default 60, 0 to disable)",
      placeholder: "60",
      required: false,
    },
  ];
  const clashManagePromptStatic = [
    {
      type: "select",
      key: "subId",
      message: "Select a Clash subscription to manage",
      options: [{ value: "__none__", label: "No Clash subscriptions yet" }],
    },
    {
      type: "select",
      key: "operation",
      message: "Choose an action for this subscription",
      options: [
        { value: "edit", label: "Edit name / slots / filter / rotation" },
        { value: "rotate", label: "Rotate nodes now" },
        { value: "refresh", label: "Refresh subscription & re-probe nodes" },
        { value: "delete", label: "Delete subscription & all its slot accounts" },
      ],
    },
    {
      type: "text",
      key: "name",
      message: "New subscription name (leave blank to keep current)",
      required: false,
      condition: (inputs) => inputs?.operation === "edit",
    },
    {
      type: "text",
      key: "slotCount",
      message: "Fixed active slot count (leave blank to keep current; reducing prunes excess slots)",
      required: false,
      condition: (inputs) => inputs?.operation === "edit",
    },
    {
      type: "text",
      key: "filter",
      message: "Node filter (leave blank to keep current; type '-' to clear)",
      required: false,
      condition: (inputs) => inputs?.operation === "edit",
    },
    {
      type: "text",
      key: "rotateEveryMin",
      message: "Auto-rotation minutes (leave blank to keep current; 0 = manual only)",
      required: false,
      condition: (inputs) => inputs?.operation === "edit",
    },
  ];

  const probeTimeoutMs =
    Number.isFinite(options.probeTimeoutMs) && options.probeTimeoutMs > 0
      ? options.probeTimeoutMs
      : 5_000;
  const probeConcurrency =
    Number.isInteger(options.probeConcurrency) && options.probeConcurrency > 0
      ? options.probeConcurrency
      : 8;
  const clashProbeNode = typeof options.probeNode === "function" ? options.probeNode : undefined;
  // Slots are egress-IP allowances, so a probed node is also asked which
  // address it leaves from (see proxy-health.mjs). Tests and hosts can swap
  // or disable the lookup.
  const clashExitIpProbe =
    typeof options.exitIpProbe === "function"
      ? options.exitIpProbe
      : options.disableExitIpProbe === true
        ? undefined
        : probeExitIp;
  const clashCheckIntervalMs =
    Number.isFinite(options.clashCheckIntervalMs) && options.clashCheckIntervalMs >= 1_000
      ? options.clashCheckIntervalMs
      : 300_000;
  const clashMaintenanceMinGapMs =
    Number.isFinite(options.clashMaintenanceMinGapMs) && options.clashMaintenanceMinGapMs >= 1_000
      ? options.clashMaintenanceMinGapMs
      : 60_000;
  const connectTimeoutMs =
    Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs >= 0
      ? options.connectTimeoutMs
      : 10_000;
  const pauseRetryIntervalMs =
    Number.isFinite(options.pauseRetryIntervalMs) && options.pauseRetryIntervalMs >= 1_000
      ? options.pauseRetryIntervalMs
      : 60_000;
  const probeImports = options.probeImports !== false;
  const probeTargetUrl = `${baseURL}/models`;
  const importProbeOptions = probeImports
    ? {
        probeBeforeImport: true,
        probeNodes: (nodes, url, opts) =>
          probeProxyNodes(nodes, url, {
            ...opts,
            ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
            ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
          }),
        probeTargetUrl,
        probeTimeoutMs,
        probeConcurrency,
      }
    : {};
  let lastClashMaintenanceAt = 0;
  const currentAccountSlot = () =>
    typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";

  let clashMaintenancePromise = null;
  let pausedRetryPromise = null;
  const clashSyncContext = {
    magpieDir,
    client: _input?.client,
    isMagpieHost,
    currentSlot: currentAccountSlot(),
    pluginProviderId: PROVIDER,
  };
  function triggerPausedRetry() {
    if (!magpieDir) return Promise.resolve({ resumed: 0, retried: 0 });
    if (pausedRetryPromise) return pausedRetryPromise;
    if (!hasPausedAccounts(magpieDir)) return Promise.resolve({ resumed: 0, retried: 0 });
    pausedRetryPromise = retryPausedAccounts({
      magpieDir,
      baseURL,
      client: _input?.client,
      isMagpieHost,
      currentSlot: currentAccountSlot(),
      pluginProviderId: PROVIDER,
      probeTimeoutMs,
      ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
      ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
    })
      .catch(() => ({ resumed: 0, retried: 0 }))
      .finally(() => {
        pausedRetryPromise = null;
      });
    return pausedRetryPromise;
  }
  function triggerClashMaintenance(force = false) {
    if (!magpieDir || clashMaintenancePromise) return clashMaintenancePromise;
    const now = Date.now();
    if (!force && now - lastClashMaintenanceAt < clashMaintenanceMinGapMs) {
      return Promise.resolve({ skipped: true });
    }
    lastClashMaintenanceAt = now;
    clashMaintenancePromise = reconcileClashSubscriptionSync(clashSyncContext)
      .then(() =>
        maintainDueClashSubscriptions({
          magpieDir,
          baseURL,
          client: _input?.client,
          isMagpieHost,
          pluginProviderId: PROVIDER,
          probeTimeoutMs,
          probeConcurrency,
          ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
          ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
        }),
      )
      .then(async (result) => {
        const paused = await triggerPausedRetry();
        return {
          ...(result || {}),
          resumed: (Number(result?.resumed) || 0) + (Number(paused?.resumed) || 0),
          retried: (Number(result?.retried) || 0) + (Number(paused?.retried) || 0),
        };
      })
      .catch(() => ({ refreshed: 0, rotated: 0 }))
      .finally(() => {
        clashMaintenancePromise = null;
      });
    return clashMaintenancePromise;
  }

  if (magpieDir && options.disableClashScheduler !== true) {
    await reconcileClashSubscriptionSync(clashSyncContext).catch(() => {});
    if (
      readClashSubscriptions(magpieDir).some((sub) => sub.syncNeedsRefresh) ||
      hasPausedAccounts(magpieDir)
    ) {
      void triggerClashMaintenance(true);
    }
    const clashTimer = setInterval(() => {
      void pruneSubscriptionLogs(magpieDir).catch(() => {});
      if (readClashSubscriptions(magpieDir).length > 0 || hasPausedAccounts(magpieDir)) {
        void triggerClashMaintenance();
      }
    }, clashCheckIntervalMs);
    clashTimer.unref?.();
    const pauseTimer = setInterval(() => {
      if (hasPausedAccounts(magpieDir)) void triggerPausedRetry();
    }, pauseRetryIntervalMs);
    pauseTimer.unref?.();
    if (options.sweepStandaloneOnStart === true || (options.sweepStandaloneOnStart !== false && Boolean(process.env.MAGPIE_EXE))) {
      void sweepStandaloneAccounts({
        magpieDir,
        baseURL,
        client: _input?.client,
        isMagpieHost,
        currentSlot: currentAccountSlot(),
        pluginProviderId: PROVIDER,
        probeTimeoutMs,
        probeConcurrency,
        ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
        ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
      }).catch(() => {});
    }
  }

  const listingTimeoutMs =
    Number.isFinite(options.listingTimeoutMs) && options.listingTimeoutMs > 0
      ? options.listingTimeoutMs
      : 4_500;
  const auxTimeoutMs =
    Number.isFinite(options.auxTimeoutMs) && options.auxTimeoutMs > 0 ? options.auxTimeoutMs : 4_000;
  const auxGraceMs =
    Number.isFinite(options.auxGraceMs) && options.auxGraceMs >= 0 ? options.auxGraceMs : 1_200;
  const auxCacheMs =
    Number.isFinite(options.auxCacheMs) && options.auxCacheMs >= 0
      ? options.auxCacheMs
      : 30 * 60_000;
  const discoveryShareMs =
    Number.isFinite(options.discoveryShareMs) && options.discoveryShareMs >= 0
      ? options.discoveryShareMs
      : 60_000;
  const maxConcurrentProbes =
    Number.isInteger(options.maxConcurrentProbes) && options.maxConcurrentProbes > 0
      ? options.maxConcurrentProbes
      : 4;
  const maxTotalProbes =
    Number.isInteger(options.maxTotalProbes) && options.maxTotalProbes > 0
      ? options.maxTotalProbes
      : 20;
  const burstBudgetMs =
    Number.isFinite(options.burstBudgetMs) && options.burstBudgetMs > 0
      ? options.burstBudgetMs
      : 8_500;
  const probeStaggerMs =
    Number.isFinite(options.probeStaggerMs) && options.probeStaggerMs >= 0
      ? options.probeStaggerMs
      : 200;

  let known = buildModels(
    Object.keys(bootstrapProvider.models),
    bootstrapProvider,
    bootstrapProtocols,
    baseURL,
  );
  let metadata = bootstrapProvider;
  let protocols = { ...bootstrapProtocols };
  let listed = false;
  let listedAt = 0;
  let auxFetchedAt = 0;
  let lastHealthyScope = "";
  let sharedBurst = null;
  // OpenCode's latest version, asked of its updater when the base is
  // Zen's own (or a versionURL is given), never from a test's fixture.
  const versionURL =
    options.versionURL ?? (options.baseURL === undefined ? VERSION_URL : undefined);
  let version = OPENCODE_VERSION;
  let versionAt = -Infinity;
  let versionAsk;
  async function currentVersion() {
    if (!versionURL || Date.now() - versionAt < VERSION_EVERY) return version;
    versionAsk ??= latestVersion(versionURL, version).then((found) => {
      if (found) version = found;
      versionAt = Date.now();
      versionAsk = undefined;
      return version;
    });
    return versionAsk;
  }

  function cloneModelMap(map) {
    const out = { ...map };
    if (map?.[Symbol.for("magpie.fellBack")]) out[Symbol.for("magpie.fellBack")] = true;
    return out;
  }

  function waitWithAbort(ms, signals) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        for (const sig of signals) sig?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      for (const sig of signals) {
        if (sig?.aborted) {
          done();
          return;
        }
        sig?.addEventListener("abort", done, { once: true });
      }
    });
  }

  function raceCallerSignal(promise, callerSignal) {
    if (!callerSignal) return promise;
    if (callerSignal.aborted) return Promise.reject(callerSignal.reason);
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(callerSignal.reason);
      callerSignal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          callerSignal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          callerSignal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  async function discover(signal, { burstMode = false } = {}) {
    const activeVersion = burstMode ? version : await currentVersion();
    const headers = {
      authorization: "Bearer public",
      "user-agent": userAgent(activeVersion),
      "x-opencode-client": "cli",
    };

    let listing;
    let catalog;
    let docs;
    if (burstMode) {
      const needAux = !auxFetchedAt || Date.now() - auxFetchedAt >= auxCacheMs;
      const auxController = new AbortController();
      const auxSignal = signal
        ? AbortSignal.any([signal, auxController.signal])
        : auxController.signal;
      const listingPromise = readRemote(
        `${baseURL}/models`,
        true,
        headers,
        signal,
        listingTimeoutMs,
      ).then(
        (value) => ({ status: "fulfilled", value }),
        (reason) => ({ status: "rejected", reason }),
      );
      const catalogPromise = needAux
        ? readRemote(catalogURL, true, undefined, auxSignal, auxTimeoutMs).then(
            (value) => ({ status: "fulfilled", value }),
            (reason) => ({ status: "rejected", reason }),
          )
        : Promise.resolve({ status: "fulfilled", value: { opencode: metadata } });
      const docsPromise = needAux
        ? readRemote(docsURL, false, undefined, auxSignal, auxTimeoutMs).then(
            (value) => ({ status: "fulfilled", value }),
            (reason) => ({ status: "rejected", reason }),
          )
        : Promise.resolve({ status: "skipped" });

      listing = await listingPromise;
      if (listing.status !== "fulfilled" || !Array.isArray(listing.value?.data)) {
        // Dead/broken proxy: abort auxiliary downloads immediately so failover is instant.
        auxController.abort();
        await Promise.allSettled([catalogPromise, docsPromise]);
        signal?.throwIfAborted();
        const fallback = { ...known };
        fallback[Symbol.for("magpie.fellBack")] = true;
        return fallback;
      }

      if (needAux) {
        let graceTimer;
        if (auxGraceMs > 0) {
          graceTimer = setTimeout(() => auxController.abort(), auxGraceMs);
          graceTimer.unref?.();
        } else {
          auxController.abort();
        }
        try {
          [catalog, docs] = await Promise.all([catalogPromise, docsPromise]);
        } finally {
          clearTimeout(graceTimer);
        }
      } else {
        catalog = { status: "fulfilled", value: { opencode: metadata } };
        docs = { status: "skipped" };
      }
      // Refresh OpenCode version in the background through this confirmed healthy proxy.
      void currentVersion();
    } else {
      [listing, catalog, docs] = await Promise.allSettled([
        readRemote(`${baseURL}/models`, true, headers, signal, listingTimeoutMs),
        readRemote(catalogURL, true, undefined, signal, auxTimeoutMs),
        readRemote(docsURL, false, undefined, signal, auxTimeoutMs),
      ]);
    }

    signal?.throwIfAborted();
    let partial = false;
    let gotCatalog = false;
    if (catalog.status === "fulfilled" && catalog.value?.opencode?.models) {
      metadata = catalog.value.opencode;
      gotCatalog = true;
    } else {
      partial = true;
    }
    if (docs.status === "skipped") {
      // Cached auxiliary protocols are still fresh.
    } else if (docs.status === "fulfilled" && Object.keys(parseProtocolDocs(docs.value)).length) {
      protocols = { ...bootstrapProtocols, ...parseProtocolDocs(docs.value) };
    } else {
      partial = true;
    }
    if (gotCatalog && docs.status !== "skipped") {
      auxFetchedAt = Date.now();
    }
    if (listing.status !== "fulfilled" || !Array.isArray(listing.value?.data)) {
      // Zen's list unread: the last one is kept, less what the catalog
      // just read says OpenCode retired. Before Zen's list is first read
      // the last one is the offline snapshot, and a model retired since it
      // was written was offered and then answered 404 the moment it was
      // asked, as the request below finds it in no list (plugins#1883).
      if (catalog.status === "fulfilled" && catalog.value?.opencode?.models) {
        known = Object.fromEntries(
          Object.entries(known).filter(([id]) => {
            const model = metadata.models?.[id];
            return !model || !isRetired(model);
          }),
        );
      }
      const fallback = { ...known };
      fallback[Symbol.for("magpie.fellBack")] = true;
      return fallback;
    }
    const ids = listing.value.data.map((item) => item.id);
    const discovered = buildModels(ids, metadata, protocols, baseURL);
    if (partial) {
      // Preserve previously verified models only while they remain in the live catalog.
      for (const id of ids) {
        if (!discovered[id] && !metadata.models?.[id] && !protocols[id] && known[id]) {
          discovered[id] = known[id];
        }
      }
      // Not said as fallen back: Zen's own list was read, and what it
      // lists is what is offered. Said so, magpie kept the last list read
      // in full instead, and a user who can't reach the catalog or the
      // docs (GitHub's raw host, from mainland China) never saw a model
      // Zen made free since (yetone/magpie#2385).
    }
    known = discovered;
    listed = true;
    listedAt = Date.now();
    return discovered;
  }

  // Zen Free's catalog is public and identical across all accounts. When
  // Magpie lists 20+ proxy-bound accounts in parallel, share one coordinated
  // discovery burst (staggered probes with failover across healthy proxies)
  // and reuse recent live results across distinct accounts so slow proxies
  // never trigger 60+ concurrent fetches or context deadline exceeded errors.
  async function discoverForAccount(accountScope, callerSignal, { refresh = false } = {}) {
    callerSignal?.throwIfAborted();
    if (accountScope && !refresh && listed && Date.now() - listedAt < discoveryShareMs) {
      return cloneModelMap(known);
    }
    // Single/legacy bare-account sequential calls keep upstream per-call behavior.
    if (!accountScope && !sharedBurst) {
      return discover(callerSignal);
    }

    let burst = sharedBurst;
    if (!burst) {
      let resolveBurst;
      const promise = new Promise((resolve) => {
        resolveBurst = resolve;
      });
      burst = {
        promise,
        startedAt: Date.now(),
        settled: false,
        activeProbes: 0,
        launchedProbes: 0,
        launchedHealthy: false,
        standby: [],
        controllers: new Set(),
        doneController: new AbortController(),
        bestFallback: null,
        budgetTimer: null,
        finish(result) {
          if (this.settled) return;
          this.settled = true;
          clearTimeout(this.budgetTimer);
          if (sharedBurst === this) sharedBurst = null;
          this.doneController.abort();
          for (const controller of this.controllers) controller.abort();
          this.controllers.clear();
          while (this.standby.length > 0) this.standby.shift()(false);
          resolveBurst(result);
        },
        wakeNext() {
          if (this.settled) return;
          const withinBudget = Date.now() - this.startedAt + 1_000 < burstBudgetMs;
          while (
            withinBudget &&
            this.standby.length > 0 &&
            this.activeProbes < maxConcurrentProbes &&
            this.launchedProbes < maxTotalProbes
          ) {
            const wake = this.standby.shift();
            this.activeProbes++;
            this.launchedProbes++;
            wake(true);
          }
          if (this.activeProbes === 0) {
            const fallback = this.bestFallback ?? Object.assign({ ...known }, { [Symbol.for("magpie.fellBack")]: true });
            this.finish(fallback);
          }
        },
      };
      // Hard burst budget: guarantees multi-account discovery finishes cleanly
      // well before Magpie's 15s RPC deadline even if every proxy hangs.
      burst.budgetTimer = setTimeout(() => {
        const fallback = burst.bestFallback ?? Object.assign({ ...known }, { [Symbol.for("magpie.fellBack")]: true });
        burst.finish(fallback);
      }, burstBudgetMs);
      burst.budgetTimer.unref?.();
      sharedBurst = burst;
    }

    // Decide whether this caller becomes an immediate staggered probe, joins
    // the standby failover queue, or simply waits for the shared result.
    let shouldProbe = false;
    let staggerDelay = 0;
    const isKnownHealthy = Boolean(accountScope && lastHealthyScope && accountScope === lastHealthyScope);
    if (isKnownHealthy && !burst.launchedHealthy) {
      burst.launchedHealthy = true;
      burst.activeProbes++;
      burst.launchedProbes++;
      shouldProbe = true;
      staggerDelay = 0;
    } else if (burst.activeProbes < maxConcurrentProbes && burst.launchedProbes < maxTotalProbes) {
      staggerDelay = burst.launchedProbes * probeStaggerMs;
      burst.activeProbes++;
      burst.launchedProbes++;
      shouldProbe = true;
    } else if (burst.launchedProbes + burst.standby.length < maxTotalProbes) {
      const turn = new Promise((resolve) => {
        burst.standby.push(resolve);
      });
      void turn.then((go) => {
        if (!go || burst.settled) return;
        void runProbe(0);
      });
    }

    async function runProbe(delayMs) {
      const controller = new AbortController();
      burst.controllers.add(controller);
      try {
        if (delayMs > 0) {
          await waitWithAbort(delayMs, [burst.doneController.signal, callerSignal]);
        }
        if (burst.settled || callerSignal?.aborted) return;
        const probeSignal = callerSignal
          ? AbortSignal.any([controller.signal, callerSignal])
          : controller.signal;
        const result = await discover(probeSignal, { burstMode: true });
        if (burst.settled) return;
        if (!result?.[Symbol.for("magpie.fellBack")]) {
          if (accountScope) lastHealthyScope = accountScope;
          burst.finish(result);
          return;
        }
        burst.bestFallback ??= result;
      } catch {
        // Ignore individual proxy timeout/error; another healthy proxy probe will resolve the burst.
      } finally {
        burst.controllers.delete(controller);
        burst.activeProbes = Math.max(0, burst.activeProbes - 1);
        if (!burst.settled) burst.wakeNext();
      }
    }

    if (shouldProbe) {
      void runProbe(staggerDelay);
    }

    const shared = await raceCallerSignal(burst.promise, callerSignal);
    return cloneModelMap(shared);
  }

  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "OpenCode Zen Free",
        npm: SDK.chat,
        api: baseURL,
        models: configModels(known),
      };
    },
    auth: {
      provider: PROVIDER,
      icon: "https://opencode.ai/favicon-v3.ico",
      maxConcurrency: 2,
      same: sameZenFreeAccount,
      importFrom:
        "Choose .txt / .json proxy files or paste proxy lines (http/socks5 URL, name=url, host:port:user:pass, or JSON) — bound directly to Zen Free accounts without touching Magpie's global proxies.",
      importFroms: {
        zh: "选择 .txt / .json 代理文件，或直接粘贴代理列表（支持 http/socks5 URL、名称=代理地址、host:port:user:pass 或 JSON）。直接为每条代理创建并绑定账号，不会写入 Magpie 全局代理设置。",
        "zh-TW":
          "選擇 .txt / .json 代理檔案，或直接貼上代理清單（支援 http/socks5 URL、名稱=代理位址、host:port:user:pass 或 JSON）。直接為每條代理建立並綁定帳號，不會寫入 Magpie 全域代理設定。",
      },
      async import(texts, { signal } = {}) {
        signal?.throwIfAborted();
        return importExternalProxies({
          magpieDir,
          texts,
          persistMode: "auth-import",
          pluginProviderId: PROVIDER,
          ...importProbeOptions,
        });
      },
      methods: [
        {
          type: "api",
          keyless: true,
          label: "Add account with a selected proxy",
          labels: {
            zh: "选择代理新增账号（支持 Magpie 代理 / 直连 / 自定义）",
            "zh-TW": "選擇代理新增帳號（支援 Magpie 代理 / 直連 / 自訂）",
          },
          placeholder: "public",
          prompts: singleProxyPromptStatic,
          async ask(inputs = {}) {
            if (!inputs?.proxy) return buildSingleProxyPrompt();
            if (inputs.proxy === CUSTOM_PROXY && !inputs.customProxy) {
              return {
                type: "text",
                key: "customProxy",
                message: "Enter proxy URL (http://, https:// or socks5://)",
                messages: {
                  zh: "输入自定义代理地址（支持 http://、https://、socks5://）",
                  "zh-TW": "輸入自訂代理位址（支援 http://、https://、socks5://）",
                },
                placeholder: "http://127.0.0.1:7890",
              };
            }
            if (!("name" in inputs)) {
              const fallbackName = defaultSingleAccountName(inputs);
              return {
                type: "text",
                key: "name",
                message: `Account name (leave empty for "${fallbackName}")`,
                messages: {
                  zh: `账号名称（留空默认使用「${fallbackName}」）`,
                  "zh-TW": `帳號名稱（留空預設使用「${fallbackName}」）`,
                },
                placeholder: fallbackName,
              };
            }
            return null;
          },
          async authorize(inputs = {}) {
            const hasInputs =
              Boolean(inputs?.proxy) || Boolean(inputs?.customProxy) || Boolean(inputs?.name);
            if (!hasInputs) {
              return { type: "success", key: "public" };
            }
            const choice = String(inputs.proxy ?? FOLLOW_PROXY).trim() || FOLLOW_PROXY;
            let proxyId = "";
            let bindingProxyRef = "";
            let storedProxyRef = "";
            let proxyName = "";
            let fallbackName = "Default";

            if (choice === CUSTOM_PROXY) {
              let normalized;
              try {
                normalized = normalizeCustomProxyUrl(inputs.customProxy);
              } catch (error) {
                return { type: "failed", error: error.message };
              }
              bindingProxyRef = normalized;
              storedProxyRef = sanitizeProxyUrl(normalized);
              proxyName = new URL(normalized).host || storedProxyRef;
              fallbackName = proxyName;
            } else if (choice === DIRECT_PROXY) {
              proxyId = DIRECT_PROXY;
              bindingProxyRef = DIRECT_PROXY;
              storedProxyRef = DIRECT_PROXY;
              proxyName = "Direct";
              fallbackName = "Direct";
            } else if (choice.startsWith(PROXY_REF_PREFIX)) {
              const id = choice.slice(PROXY_REF_PREFIX.length).trim();
              const saved = readMagpieProxies(magpieDir).proxies.find((item) => item.id === id);
              if (!saved) {
                return {
                  type: "failed",
                  error: `Magpie 中未找到 ID 为 ${id} 的已保存代理，请重新打开列表选择。`,
                };
              }
              proxyId = saved.id;
              bindingProxyRef = saved.ref;
              storedProxyRef = saved.ref;
              proxyName = saved.name;
              fallbackName = saved.name;
            } else if (choice !== FOLLOW_PROXY) {
              let normalized;
              try {
                normalized = normalizeCustomProxyUrl(choice);
              } catch (error) {
                return { type: "failed", error: error.message };
              }
              bindingProxyRef = normalized;
              storedProxyRef = sanitizeProxyUrl(normalized);
              proxyName = new URL(normalized).host || storedProxyRef;
              fallbackName = proxyName;
            }

            const existing = readZenFreeAccounts(magpieDir, PROVIDER);
            const usedLowerNames = new Set(existing.map((item) => item.lowerName).filter(Boolean));
            const typedName = sanitizeAccountLabel(inputs.name);
            const accountName = typedName || allocateAccountName(fallbackName, usedLowerNames);

            if (magpieDir) {
              bindAccountProxies(magpieDir, [{ accountName, proxyRef: bindingProxyRef }], PROVIDER);
            }
            const account = buildAccountAuth({
              accountName,
              proxyId,
              proxyRef: storedProxyRef,
              proxyName,
              source: "manual",
            });
            return { type: "success", key: "public", metadata: account.metadata };
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Batch generate accounts from Magpie proxy list",
          labels: {
            zh: "根据 Magpie 代理列表一键批量生成账号",
            "zh-TW": "根據 Magpie 代理清單一鍵批次產生帳號",
          },
          placeholder: "public",
          prompts: batchScopePromptStatic,
          async ask(inputs = {}) {
            if (!inputs?.scope) return buildBatchScopePrompt();
            return null;
          },
          async authorize(inputs = {}) {
            const currentSlot =
              typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
            const synced = await syncProxyAccounts({
              magpieDir,
              client: _input?.client,
              isMagpieHost,
              currentSlot,
              scope: inputs?.scope || "all",
              returnPrimary: true,
              pluginProviderId: PROVIDER,
              ...importProbeOptions,
            });
            if (!synced.ok) return { type: "failed", error: synced.error };
            return { type: "success", key: "public", metadata: synced.primary.auth.metadata };
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Import proxies from external file or text (no global settings)",
          labels: {
            zh: "从外部文件或文本批量导入代理（不写入全局代理）",
            "zh-TW": "從外部檔案或文字批次匯入代理（不寫入全域代理）",
          },
          placeholder: "public",
          prompts: externalImportPromptStatic,
          async ask(inputs = {}) {
            if (!inputs?.source) {
              return {
                type: "text",
                key: "source",
                message:
                  "Enter local proxy file path (.txt/.json) or paste proxy string(s) (separated by comma, semicolon, or newline)",
                messages: {
                  zh: "输入本地代理文件路径（如 ~/proxies.txt / .json），或直接粘贴代理字符串（多条可用逗号、分号或换行分隔）",
                  "zh-TW":
                    "輸入本機代理檔案路徑（如 ~/proxies.txt / .json），或直接貼上代理字串（多條可用逗號、分號或換行分隔）",
                },
                placeholder: "~/proxies.txt 或 http://user:pass@1.2.3.4:8080, socks5://5.6.7.8:1080",
              };
            }
            return null;
          },
          async authorize(inputs = {}) {
            const src = readExternalProxySource(inputs?.source);
            if (!src.ok) return { type: "failed", error: src.error };
            const currentSlot =
              typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
            const imported = await importExternalProxies({
              magpieDir,
              texts: [src.text],
              client: _input?.client,
              isMagpieHost,
              currentSlot,
              persistMode: "method",
              pluginProviderId: PROVIDER,
              ...importProbeOptions,
            });
            if (!imported.ok) return { type: "failed", error: imported.error };
            return { type: "success", key: imported.primary.auth.key, metadata: imported.primary.auth.metadata };
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Import Clash subscription (HTTP/SOCKS5 nodes, expiry & auto-rotation)",
          labels: {
            zh: "从 Clash 订阅链接导入（解析 HTTP/SOCKS5 节点 · 到期展示 · 定期轮转）",
            "zh-TW": "從 Clash 訂閱連結匯入（解析 HTTP/SOCKS5 節點 · 到期展示 · 定期輪轉）",
          },
          placeholder: "public",
          prompts: clashSubscriptionPromptStatic,
          async ask(inputs = {}) {
            if (!inputs?.url) {
              return {
                type: "text",
                key: "url",
                message: "Enter Clash subscription URL (https://...) or local .yaml file path",
                messages: {
                  zh: "输入 Clash 订阅链接（https://...）或本地 .yaml 订阅文件路径（仅解析其中的 HTTP/SOCKS5 节点）",
                  "zh-TW":
                    "輸入 Clash 訂閱連結（https://...）或本機 .yaml 訂閱檔案路徑（僅解析其中的 HTTP/SOCKS5 節點）",
                },
                placeholder: "https://example.com/api/v1/client/subscribe?token=...",
              };
            }
            if (!("name" in inputs)) {
              return {
                type: "text",
                key: "name",
                message: "Subscription name (optional)",
                messages: {
                  zh: "订阅名称（留空自动读取订阅标题或域名，固定槽位将命名为「名称 #01」…）",
                  "zh-TW": "訂閱名稱（留空自動讀取訂閱標題或網域，固定槽位將命名為「名稱 #01」…）",
                },
                placeholder: "留空自动命名",
                required: false,
              };
            }
            if (!("slotCount" in inputs)) {
              return {
                type: "text",
                key: "slotCount",
                message: "Fixed active account slots (default 10, max 50)",
                messages: {
                  zh: "固定活跃槽位账号数量（默认 10，上限 50；轮转时原地替换节点）",
                  "zh-TW": "固定活躍槽位帳號數量（預設 10，上限 50；輪轉時原地替換節點）",
                },
                placeholder: "10",
                required: false,
              };
            }
            if (!("filter" in inputs)) {
              return {
                type: "text",
                key: "filter",
                message: "Node filter keywords (optional, e.g. US|JP -HK)",
                messages: {
                  zh: "节点过滤规则（选填，留空保留全部 HTTP/SOCKS5 节点；-关键词 表示排除，如 US|JP -香港）",
                  "zh-TW":
                    "節點過濾規則（選填，留空保留全部 HTTP/SOCKS5 節點；-關鍵字 表示排除，如 US|JP -香港）",
                },
                placeholder: "留空不过滤，例如：US|JP -香港",
                required: false,
              };
            }
            if (!("rotateEveryMin" in inputs)) {
              return {
                type: "text",
                key: "rotateEveryMin",
                message: "Auto-rotation interval in minutes (default 60, 0 for manual only)",
                messages: {
                  zh: "自动轮转间隔（分钟，默认 60 分钟；填 0 表示仅手动轮转）",
                  "zh-TW": "自動輪轉間隔（分鐘，預設 60 分鐘；填 0 表示僅手動輪轉）",
                },
                placeholder: "60",
                required: false,
              };
            }
            return null;
          },
          async authorize(inputs = {}) {
            const currentSlot =
              typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
            const imported = await importOrUpdateClashSubscription({
              magpieDir,
              url: inputs?.url,
              name: inputs?.name,
              slotCount: inputs?.slotCount,
              filter: inputs?.filter,
              rotateEveryMin: inputs?.rotateEveryMin,
              baseURL,
              client: _input?.client,
              isMagpieHost,
              currentSlot,
              returnPrimary: true,
              pluginProviderId: PROVIDER,
              probeTimeoutMs,
              probeConcurrency,
              ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
              ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
            });
            if (!imported.ok) return { type: "failed", error: imported.error };
            return { type: "success", key: imported.primary.auth.key, metadata: imported.primary.auth.metadata };
          },
        },
        {
          type: "api",
          keyless: true,
          label: "Manage Clash subscriptions (view / resize / rotate / delete by group)",
          labels: {
            zh: "管理已导入的 Clash 订阅（按订阅分组查看 / 扩缩槽位 / 轮转刷新 / 删除）",
            "zh-TW": "管理已匯入的 Clash 訂閱（按訂閱分組檢視 / 擴縮槽位 / 輪轉重新整理 / 刪除）",
          },
          placeholder: "public",
          prompts: clashManagePromptStatic,
          async ask(inputs = {}) {
            const subs = readClashSubscriptions(magpieDir);
            if (!inputs?.subId) {
              if (subs.length === 0) {
                return {
                  type: "select",
                  key: "subId",
                  message: "No Clash subscriptions imported yet (use Method 4 to import first)",
                  messages: {
                    zh: "当前尚未导入任何 Clash 订阅（请先使用方式 4 导入订阅链接）",
                    "zh-TW": "目前尚未匯入任何 Clash 訂閱（請先使用方式 4 匯入訂閱連結）",
                  },
                  options: [
                    {
                      value: "__none__",
                      label: "No subscriptions available",
                      labels: { zh: "暂无已导入的 Clash 订阅", "zh-TW": "暫無已匯入的 Clash 訂閱" },
                    },
                  ],
                };
              }
              return {
                type: "select",
                key: "subId",
                message: `Choose a Clash subscription group (${subs.length} saved)`,
                messages: {
                  zh: `选择要管理的 Clash 订阅分组（共 ${subs.length} 个订阅）`,
                  "zh-TW": `選擇要管理的 Clash 訂閱分組（共 ${subs.length} 個訂閱）`,
                },
                options: subs.map((sub) => {
                  const s = summarizeClashSubscription(sub);
                  return {
                    value: sub.id,
                    label: s.enLabel,
                    labels: { zh: s.zhLabel, "zh-TW": s.zhLabel },
                    hint: s.enHint,
                    hints: { zh: s.zhHint, "zh-TW": s.zhHint },
                  };
                }),
              };
            }
            if (inputs.subId === "__none__") return null;
            const target = subs.find((s) => s.id === inputs.subId);
            if (!target) return null;
            if (!inputs?.operation) {
              const s = summarizeClashSubscription(target);
              return {
                type: "select",
                key: "operation",
                message: `Manage [${target.name}] (${s.enHint})`,
                messages: {
                  zh: `管理订阅 [${target.name}]（${s.zhHint}）`,
                  "zh-TW": `管理訂閱 [${target.name}]（${s.zhHint}）`,
                },
                options: [
                  {
                    value: "edit",
                    label: "Edit settings (name / slot count / filter / rotation)",
                    labels: {
                      zh: "修改订阅配置（改名 / 调整槽位扩缩容 / 改过滤词 / 改轮转间隔）",
                      "zh-TW": "修改訂閱設定（改名 / 調整槽位擴縮容 / 改過濾詞 / 改輪轉間隔）",
                    },
                    hint: "Reducing slot count automatically deletes excess slot accounts",
                    hints: {
                      zh: "调小槽位数会自动清理多余账号，改名会自动同步全部槽位名称",
                      "zh-TW": "調小槽位數會自動清理多餘帳號，改名會自動同步全部槽位名稱",
                    },
                  },
                  {
                    value: "rotate",
                    label: "Rotate this subscription's nodes now",
                    labels: { zh: "立即轮转该订阅的节点队列", "zh-TW": "立即輪轉該訂閱的節點佇列" },
                    hint: "Replaces bound proxies in place across this subscription's fixed slots",
                    hints: {
                      zh: "原地替换该订阅所有固定槽位绑定的代理节点",
                      "zh-TW": "原地替換該訂閱所有固定槽位綁定的代理節點",
                    },
                  },
                  {
                    value: "refresh",
                    label: "Refresh subscription & re-probe nodes",
                    labels: { zh: "重新拉取该订阅并测活节点", "zh-TW": "重新拉取該訂閱並測活節點" },
                    hint: "Updates expiry, traffic and healthy node pool",
                    hints: {
                      zh: "更新订阅到期时间、剩余流量并重新检测节点可用性",
                      "zh-TW": "更新訂閱到期時間、剩餘流量並重新檢測節點可用性",
                    },
                  },
                  {
                    value: "delete",
                    label: "Delete this subscription & all its slot accounts",
                    labels: {
                      zh: `一键删除 [${target.name}] 及其全部 ${s.activeSlots} 个槽位账号`,
                      "zh-TW": `一鍵刪除 [${target.name}] 及其全部 ${s.activeSlots} 個槽位帳號`,
                    },
                    hint: "Removes all accounts and proxy bindings for this subscription (also available on each slot card)",
                    hints: {
                      zh: "删除该订阅全部槽位账号并清理 providers.json 绑定（也可直接在账号卡片点击删除）",
                      "zh-TW": "刪除該訂閱全部槽位帳號並清理 providers.json 綁定（也可直接在帳號卡片點擊刪除）",
                    },
                  },
                ],
              };
            }
            if (inputs.operation === "edit") {
              if (!("name" in inputs)) {
                return {
                  type: "text",
                  key: "name",
                  message: `New subscription name (current: ${target.name})`,
                  messages: {
                    zh: `新的订阅名称（当前：${target.name}，留空保持不变）`,
                    "zh-TW": `新的訂閱名稱（目前：${target.name}，留空保持不變）`,
                  },
                  placeholder: target.name,
                  required: false,
                };
              }
              if (!("slotCount" in inputs)) {
                return {
                  type: "text",
                  key: "slotCount",
                  message: `Fixed slot count (current: ${target.slotCount ?? 10}, reducing prunes excess slots)`,
                  messages: {
                    zh: `固定槽位账号数（当前：${target.slotCount ?? 10}，留空保持不变；调小将自动清理多余槽位）`,
                    "zh-TW": `固定槽位帳號數（目前：${target.slotCount ?? 10}，留空保持不變；調小將自動清理多餘槽位）`,
                  },
                  placeholder: String(target.slotCount ?? 10),
                  required: false,
                };
              }
              if (!("filter" in inputs)) {
                return {
                  type: "text",
                  key: "filter",
                  message: `Node filter (current: ${target.filter || "none"}; type '-' to clear)`,
                  messages: {
                    zh: `节点过滤规则（当前：${target.filter || "无"}；留空不变，输入 - 清空）`,
                    "zh-TW": `節點過濾規則（目前：${target.filter || "無"}；留空不變，輸入 - 清空）`,
                  },
                  placeholder: target.filter || "留空保持不变，输入 - 清空",
                  required: false,
                };
              }
              if (!("rotateEveryMin" in inputs)) {
                return {
                  type: "text",
                  key: "rotateEveryMin",
                  message: `Auto-rotation minutes (current: ${target.rotateEveryMin ?? 60}, 0 = manual)`,
                  messages: {
                    zh: `自动轮转间隔分钟数（当前：${target.rotateEveryMin ?? 60}，留空不变，0 关闭自动轮转）`,
                    "zh-TW": `自動輪轉間隔分鐘數（目前：${target.rotateEveryMin ?? 60}，留空不變，0 關閉自動輪轉）`,
                  },
                  placeholder: String(target.rotateEveryMin ?? 60),
                  required: false,
                };
              }
            }
            return null;
          },
          async authorize(inputs = {}) {
            if (!inputs?.subId || inputs.subId === "__none__") {
              return { type: "failed", error: "当前没有可管理的 Clash 订阅，请先使用方式 4 导入。" };
            }
            const currentSlot =
              typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
            const op = inputs.operation || "edit";
            if (op === "delete") {
              const del = await deleteClashSubscription({
                magpieDir,
                subscriptionId: inputs.subId,
                client: _input?.client,
                isMagpieHost,
                currentSlot,
                pluginProviderId: PROVIDER,
              });
              if (!del.ok) return { type: "failed", error: del.error };
              const msg = `已删除 Clash 订阅「${del.subscriptionName}」及其全部 ${del.removedSlots} 个槽位账号，并清理对应代理绑定。`;
              try {
                await _input?.client?.tui?.showToast?.({
                  body: { title: "Clash 订阅已删除", message: msg, variant: "success" },
                });
              } catch {}
              // Return non-success so Magpie host does not save a ghost replacement account.
              return { type: "failed", error: msg };
            }
            if (op === "rotate") {
              const rot = await rotateClashSubscriptions({
                magpieDir,
                subscriptionId: inputs.subId,
                client: _input?.client,
                isMagpieHost,
                pluginProviderId: PROVIDER,
              });
              if (!rot.ok) return { type: "failed", error: rot.error };
              const slot1 = readZenFreeAccounts(magpieDir, PROVIDER).find(
                (item) => item.auth?.metadata?.clashSubId === inputs.subId,
              );
              if (!slot1) return { type: "failed", error: "轮转完成，但未找到该订阅的活跃槽位。" };
              return { type: "success", key: slot1.auth.key, metadata: slot1.auth.metadata };
            }
            if (op === "refresh") {
              const ref = await refreshClashSubscriptions({
                magpieDir,
                subscriptionId: inputs.subId,
                baseURL,
                client: _input?.client,
                isMagpieHost,
                pluginProviderId: PROVIDER,
                probeTimeoutMs,
                probeConcurrency,
                ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
                ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
              });
              if (!ref.ok) {
                const err = ref.details?.[0]?.error || ref.error || "刷新订阅失败";
                return { type: "failed", error: err };
              }
              const slot1 = readZenFreeAccounts(magpieDir, PROVIDER).find(
                (item) => item.auth?.metadata?.clashSubId === inputs.subId,
              );
              if (!slot1) return { type: "failed", error: "刷新完成，但未找到该订阅的活跃槽位。" };
              return { type: "success", key: slot1.auth.key, metadata: slot1.auth.metadata };
            }
            const updated = await updateClashSubscriptionSettings({
              magpieDir,
              subscriptionId: inputs.subId,
              name: inputs.name,
              slotCount: inputs.slotCount,
              filter: inputs.filter,
              rotateEveryMin: inputs.rotateEveryMin,
              baseURL,
              client: _input?.client,
              isMagpieHost,
              currentSlot,
              returnPrimary: true,
              pluginProviderId: PROVIDER,
              probeTimeoutMs,
              probeConcurrency,
              ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
              ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
            });
            if (!updated.ok) return { type: "failed", error: updated.error };
            return { type: "success", key: updated.primary.auth.key, metadata: updated.primary.auth.metadata };
          },
        },

      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        requirePublic(auth);
        if (auth.metadata?.clashSubId) void triggerClashMaintenance();
        return {
          baseURL,
          apiKey: "public",
          async fetch(input, init) {
            const currentAuth = await getAuth();
            requirePublic(currentAuth);
            const request = new Request(input, init);
            const protocol = Object.keys(PATHS).find(
              (key) =>
                request.url === `${baseURL}${PATHS[key]}` ||
                (baseURL === DEFAULT_BASE && request.url === `${LEGACY_BASE}${PATHS[key]}`),
            );
            if (!protocol || request.method !== "POST")
              throw new Error("Unsupported Zen endpoint or method");
            request.signal.throwIfAborted();
            const body = await request.json();
            if (!body || typeof body !== "object" || Array.isArray(body))
              throw new Error("Expected a JSON request object");
            if (
              !Object.hasOwn(known, body.model) &&
              (!listed || Date.now() - listedAt >= RELIST_AFTER)
            ) {
              await discover(request.signal);
            }
            const model = Object.hasOwn(known, body.model) ? known[body.model] : undefined;
            if (!model) {
              // Zen no longer gives it free, or never did: said as a model
              // not served, so the caller sets this model aside and not the
              // account, whose other free models are still served.
              const free = Object.keys(known).sort().join(", ");
              const name = typeof body.model === "string" ? body.model : "";
              return new Response(
                JSON.stringify({
                  type: "error",
                  error: {
                    type: "not_found_error",
                    message: `Model ${name} is not available as an OpenCode Zen free model now. Free models: ${free || "none"}.`,
                  },
                }),
                { status: 404, headers: { "content-type": "application/json" } },
              );
            }
            if (model.api.npm !== SDK[protocol]) {
              throw new Error(
                "Model is not an available free model for this protocol. Refresh the model list.",
              );
            }
            const streaming = body.stream === true;
            body.stream = true;
            const toolPolicy = normalizeTools(body, protocol);
            const given = request.headers;
            const elsewhere = placeElsewhere(given, body, protocol);
            addEnvironment(body, protocol, undefined, elsewhere);
            if (protocol === "chat")
              body.stream_options = { ...body.stream_options, include_usage: true };
            // Only what OpenCode 2.2.5 itself sends to its gateway, in its
            // order, so a caller's own headers (an agent's User-Agent,
            // x-stainless-*, ...) never mark the request as not OpenCode's.
            // Accept is fetch's own */*, after Connection, as OpenCode's is.
            const session = sessionID(given, body, authAccountScope(currentAuth));
            const project = () => {
              if (elsewhere) return keptProject(session, elsewhere.project);
              const { vcs, id } = _input?.project ?? {};
              return vcs === "git" && id ? id : projectID(statedDirectory(body, protocol) ?? homedir());
            };
            const trace = traceHeaders(session);
            const headers = new Headers();
            if (protocol !== "anthropic") headers.set("authorization", "Bearer public");
            headers.set("content-type", "application/json");
            headers.set("user-agent", userAgent(await currentVersion()));
            headers.set("b3", trace.b3);
            headers.set("traceparent", trace.traceparent);
            headers.set("x-opencode-client", "cli");
            headers.set("x-opencode-project", given.get("x-opencode-project") || project());
            headers.set("x-opencode-session", session);
            headers.set("x-opencode-session-id", session);
            headers.set("x-session-affinity", session);
            headers.set("x-session-id", session);
            if (protocol === "anthropic") {
              headers.set("x-api-key", "public");
              headers.set("anthropic-version", given.get("anthropic-version") || "2023-06-01");
              if (given.get("anthropic-beta")) headers.set("anthropic-beta", given.get("anthropic-beta"));
            }
            const upstream = baseURL === DEFAULT_BASE ? OPENCODE_BASE[protocol] : baseURL;
            const clashSubId =
              typeof currentAuth?.metadata?.clashSubId === "string"
                ? currentAuth.metadata.clashSubId.trim()
                : "";
            const clashSlotIndex = Number(currentAuth?.metadata?.clashSlotIndex) || 0;
            // A dead proxy otherwise holds the request for Magpie's full dial
            // timeout (~31s). Bound only the wait for response headers; once
            // they arrive the timer is cleared so streaming bodies are untouched.
            const connectController = new AbortController();
            let connectTimedOut = false;
            let connectTimer = null;
            let abortLinked = false;
            const linkRequestAbort = () => connectController.abort();
            let upstreamSignal = request.signal;
            if (connectTimeoutMs > 0) {
              connectTimer = setTimeout(() => {
                connectTimedOut = true;
                connectController.abort();
              }, connectTimeoutMs);
              connectTimer.unref?.();
              if (typeof AbortSignal.any === "function") {
                upstreamSignal = AbortSignal.any([request.signal, connectController.signal]);
              } else {
                upstreamSignal = connectController.signal;
                request.signal.addEventListener("abort", linkRequestAbort, { once: true });
                abortLinked = true;
              }
            }
            let response;
            try {
              response = await fetch(`${upstream}${PATHS[protocol]}`, {
                method: "POST",
                headers,
                body: JSON.stringify(body),
                signal: upstreamSignal,
                redirect: "error",
              });
            } catch (error) {
              const timedOut = connectTimedOut && !request.signal.aborted;
              const reason = timedOut
                ? `connect timeout after ${connectTimeoutMs}ms`
                : String(error?.cause?.code || error?.message || "request failed");
              // A node can die between probes. Two quick network failures plus
              // one confirmation probe pause it immediately, so Magpie stops
              // picking it instead of failing until the next refresh.
              if (!request.signal.aborted) {
                if (clashSubId) {
                  void noteClashRequestFailure({
                    magpieDir,
                    subId: clashSubId,
                    slotIndex: clashSlotIndex,
                    reason,
                    baseURL,
                    probeNode: clashProbeNode,
                    timeoutMs: probeTimeoutMs,
                    client: _input?.client,
                    isMagpieHost,
                    currentSlot: currentAccountSlot(),
                    pluginProviderId: PROVIDER,
                  }).catch(() => {});
                } else if (magpieDir) {
                  void noteAccountRequestFailure({
                    magpieDir,
                    auth: currentAuth,
                    reason,
                    baseURL,
                    probeNode: clashProbeNode,
                    timeoutMs: probeTimeoutMs,
                    client: _input?.client,
                    isMagpieHost,
                    currentSlot: currentAccountSlot(),
                    pluginProviderId: PROVIDER,
                  }).catch(() => {});
                }
              }
              if (timedOut) {
                throw new Error(`Upstream connection timed out after ${connectTimeoutMs}ms`);
              }
              throw error;
            } finally {
              if (connectTimer) clearTimeout(connectTimer);
              if (abortLinked) request.signal.removeEventListener("abort", linkRequestAbort);
            }
            if (clashSubId) clearClashRequestFailure(clashSubId, clashSlotIndex);
            else if (magpieDir) clearAccountRequestFailure(authAccountScope(currentAuth));
            // Zen meters the egress address, not the account: a 429 is kept
            // per slot and the card says when the address's day rolls over.
            const healthScope = authAccountScope(currentAuth);
            if (response.status === 429) {
              void noteAccountLimit(magpieDir, {
                scope: healthScope,
                accountName: authAccountName(currentAuth),
                subId:
                  typeof currentAuth?.metadata?.clashSubId === "string"
                    ? currentAuth.metadata.clashSubId
                    : "",
                headers: response.headers,
              }).catch(() => {});
            } else if (response.ok) {
              void noteAccountSuccess(magpieDir, { scope: healthScope }).catch(() => {});
            }
            const guarded = await guardToolResponse(await limitSaid(response), protocol, toolPolicy, {
              endCutShort: streaming,
              // the API the agent speaks, as magpie names it; OpenCode and
              // an older magpie name none
              cutShortNote: (given.get("x-magpie-caller-api") || "chat") === "chat",
            });
            return streaming ? guarded : collapseResponse(guarded, protocol);
          },
        };
      },
      async usage(getAuth) {
        const auth = typeof getAuth === "function" ? await getAuth() : undefined;
        const accountName = String(
          auth?.metadata?.name || auth?.metadata?.email || auth?.accountId || "",
        ).trim();
        const tokenStats = readAccountTokenUsage(magpieDir, accountName, { provider: PROVIDER });
        const tokenWindows = tokenUsageWindows(tokenStats);
        // Magpie reads usage() once per account. Refresh the Usage page's
        // hourly panel from the same cached log read; only a real host has
        // the magpie.account API, so tests never touch the panel data file.
        if (isMagpieHost && typeof _input?.magpie?.account === "function") {
          refreshTokenPanelData(magpieDir, { provider: PROVIDER });
        }
        const ownSubId =
          typeof auth?.metadata?.clashSubId === "string" ? auth.metadata.clashSubId.trim() : "";
        if (ownSubId) void triggerClashMaintenance();
        const clashUsage = describeClashSubscriptionUsage(magpieDir, auth);
        const allSubs = readClashSubscriptions(magpieDir);
        const ownSub = ownSubId ? allSubs.find((s) => s.id === ownSubId) : null;
        const hasClashSubs = allSubs.length > 0;
        // With 30+ slot accounts Magpie draws one row per account; repeating the
        // subscription-wide buttons on every row is noise. Keep them on the
        // primary slot (or a standalone account), where they act on the group.
        const slotIndex = Number(auth?.metadata?.clashSlotIndex) || 0;
        const cardActionsHere = slotIndex === 1 || (!ownSubId && !slotIndex);
        const health = accountHealth(readHealth(magpieDir), authAccountScope(auth));
        const cooldown = cooldownText(health);
        const actions = hasCardActions && cardActionsHere
          ? ownSub
            ? [
                {
                  id: "rotate-clash",
                  label: "Rotate this subscription",
                  labels: {
                    zh: "立即轮转本订阅节点",
                    "zh-TW": "立即輪轉本訂閱節點",
                  },
                },
                {
                  id: "refresh-clash",
                  label: "Refresh this subscription",
                  labels: {
                    zh: "刷新本订阅并测活",
                    "zh-TW": "重新整理本訂閱並測活",
                  },
                },
                {
                  id: "remove-clash",
                  label: "Delete subscription & slots",
                  labels: {
                    zh: "删除本订阅及全部槽位",
                    "zh-TW": "刪除本訂閱及全部槽位",
                  },
                  confirm: `Delete Clash subscription [${ownSub.name}] and all ${ownSub.slots?.length || 0} slot account(s)?`,
                  confirms: {
                    zh: `确定要删除 Clash 订阅「${ownSub.name}」及其全部 ${ownSub.slots?.length || 0} 个槽位账号，并清理对应代理绑定吗？`,
                    "zh-TW": `確定要刪除 Clash 訂閱「${ownSub.name}」及其全部 ${ownSub.slots?.length || 0} 個槽位帳號，並清理對應代理綁定嗎？`,
                  },
                },
                {
                  id: "sync-proxies",
                  label: "Sync Magpie proxies",
                  labels: {
                    zh: "同步 Magpie 代理账号",
                    "zh-TW": "同步 Magpie 代理帳號",
                  },
                },
                {
                  id: "doctor",
                  label: "Health report",
                  labels: { zh: "体检报告", "zh-TW": "體檢報告" },
                },
              ]
            : [
                {
                  id: "sync-proxies",
                  label: "Sync Magpie proxies",
                  labels: {
                    zh: "同步 Magpie 代理账号",
                    "zh-TW": "同步 Magpie 代理帳號",
                  },
                },
                ...(hasClashSubs
                  ? [
                      {
                        id: "rotate-clash",
                        label: "Rotate all Clash subs",
                        labels: {
                          zh: "轮转全部订阅节点",
                          "zh-TW": "輪轉全部訂閱節點",
                        },
                      },
                      {
                        id: "refresh-clash",
                        label: "Refresh all Clash subs",
                        labels: {
                          zh: "刷新全部订阅并测活",
                          "zh-TW": "重新整理全部訂閱並測活",
                        },
                      },
                    ]
                  : []),
                {
                  id: "doctor",
                  label: "Health report",
                  labels: { zh: "体检报告", "zh-TW": "體檢報告" },
                },
              ]
          : undefined;
        if (clashUsage) {
          return {
            ...clashUsage,
            windows: [...(clashUsage.windows ?? []), ...tokenWindows],
            plan: cooldown ? `${clashUsage.plan} · ${cooldown}` : clashUsage.plan,
            ...(actions ? { actions } : {}),
          };
        }
        const proxyLabel = describeAccountProxy(magpieDir, auth, PROVIDER);
        // The card's head names the provider; the plan is the node or proxy.
        const basePlan = proxyLabel || "OpenCode Zen Free";
        return {
          plan: cooldown ? `${basePlan} · ${cooldown}` : basePlan,
          windows: tokenWindows,
          ...(actions ? { actions } : {}),
        };
      },
      async action(getAuth, _provider, { id, signal } = {}) {
        const auth = typeof getAuth === "function" ? await getAuth() : undefined;
        if (id === "doctor") {
          const report = buildDoctorReport(magpieDir);
          return {
            message: formatDoctorReport(report, "en"),
            messages: {
              zh: formatDoctorReport(report, "zh"),
              "zh-TW": formatDoctorReport(report, "zh"),
            },
          };
        }
        if (id === "sync-proxies") {
          const currentSlot =
            typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
          const synced = await syncProxyAccounts({
            magpieDir,
            client: _input?.client,
            isMagpieHost,
            currentSlot,
            scope: "all",
            returnPrimary: false,
            pluginProviderId: PROVIDER,
            ...importProbeOptions,
          });
          if (!synced.ok) throw new Error(synced.error);
          const skippedCount = Array.isArray(synced.skipped) ? synced.skipped.length : 0;
          const en =
            synced.added > 0
              ? `Added ${synced.added} proxy account(s); ${synced.total} total bound.${skippedCount ? ` Skipped ${skippedCount} dead proxy(ies).` : ""}`
              : `All ${synced.total} Magpie proxy account(s) are already synced.${skippedCount ? ` Skipped ${skippedCount} dead proxy(ies).` : ""}`;
          const zh =
            synced.added > 0
              ? `已新增 ${synced.added} 个代理账号，共 ${synced.total} 个代理已绑定。${skippedCount ? `已跳过 ${skippedCount} 个探活失败的代理。` : ""}`
              : `全部 ${synced.total} 个 Magpie 代理账号均已同步绑定。${skippedCount ? `已跳过 ${skippedCount} 个探活失败的代理。` : ""}`;
          const zhTW =
            synced.added > 0
              ? `已新增 ${synced.added} 個代理帳號，共 ${synced.total} 個代理已綁定。${skippedCount ? `已跳過 ${skippedCount} 個探活失敗的代理。` : ""}`
              : `全部 ${synced.total} 個 Magpie 代理帳號均已同步綁定。${skippedCount ? `已跳過 ${skippedCount} 個探活失敗的代理。` : ""}`;
          return { message: en, messages: { zh, "zh-TW": zhTW } };
        }
        if (id === "rotate-clash") {
          const currentSlot =
            typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
          const res = await rotateClashSubscriptions({
            magpieDir,
            subscriptionId: auth?.metadata?.clashSubId || "",
            client: _input?.client,
            isMagpieHost,
            currentSlot,
            pluginProviderId: PROVIDER,
          });
          if (!res.ok) throw new Error(res.error);
          const summary = res.details
            .map((d) =>
              d.sampleNodes?.length
                ? `${d.name}(${d.sampleNodes.join(", ")})`
                : `${d.name}(${d.note || "无变化"})`,
            )
            .join("；");
          return {
            message: `Rotated ${res.rotatedSlots} slot(s) across ${res.rotatedSubs} Clash subscription(s): ${summary}`,
            messages: {
              zh: `已轮转 ${res.rotatedSubs} 个订阅共 ${res.rotatedSlots} 个槽位：${summary}`,
              "zh-TW": `已輪轉 ${res.rotatedSubs} 個訂閱共 ${res.rotatedSlots} 個槽位：${summary}`,
            },
          };
        }
        if (id === "refresh-clash") {
          const currentSlot =
            typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
          const res = await refreshClashSubscriptions({
            magpieDir,
            subscriptionId: auth?.metadata?.clashSubId || "",
            baseURL,
            client: _input?.client,
            isMagpieHost,
            currentSlot,
            pluginProviderId: PROVIDER,
            signal,
            probeTimeoutMs,
            probeConcurrency,
            ...(clashProbeNode ? { probeNode: clashProbeNode } : {}),
            ...(clashExitIpProbe ? { exitIpProbe: clashExitIpProbe } : {}),
          });
          if (!res.ok) {
            const err = res.details?.map((d) => `${d.name}: ${d.error}`).join("; ") || res.error;
            throw new Error(err || "刷新 Clash 订阅失败");
          }
          const summary = res.details
            .map((d) =>
              d.ok
                ? `${d.name}(可用 ${d.healthyCount}/${d.probedCount}，活跃 ${d.activeSlots} 槽位${d.removed > 0 ? `，已裁剪 ${d.removed} 个多余槽位` : ""})`
                : `${d.name}(失败: ${d.error})`,
            )
            .join("；");
          return {
            message: `Refreshed ${res.refreshedSubs}/${res.totalSubs} Clash subscription(s): ${summary}`,
            messages: {
              zh: `已刷新 ${res.refreshedSubs}/${res.totalSubs} 个 Clash 订阅：${summary}`,
              "zh-TW": `已重新整理 ${res.refreshedSubs}/${res.totalSubs} 個 Clash 訂閱：${summary}`,
            },
          };
        }
        if (id === "remove-clash") {
          const subId =
            typeof auth?.metadata?.clashSubId === "string" ? auth.metadata.clashSubId.trim() : "";
          if (!subId) throw new Error("当前账号不属于任何 Clash 订阅分组。");
          const currentSlot =
            typeof _input?.magpie?.account === "function" ? _input.magpie.account(PROVIDER) : "";
          const del = await deleteClashSubscription({
            magpieDir,
            subscriptionId: subId,
            client: _input?.client,
            isMagpieHost,
            currentSlot,
            pluginProviderId: PROVIDER,
          });
          if (!del.ok) throw new Error(del.error);
          return {
            message: `Deleted Clash subscription [${del.subscriptionName}] and ${del.removedSlots} slot account(s).`,
            messages: {
              zh: `已删除 Clash 订阅「${del.subscriptionName}」及其全部 ${del.removedSlots} 个槽位账号，并清理对应代理绑定。`,
              "zh-TW": `已刪除 Clash 訂閱「${del.subscriptionName}」及其全部 ${del.removedSlots} 個槽位帳號，並清理對應代理綁定。`,
            },
          };
        }
        throw new Error(`Unknown action: ${id}`);
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal, refresh } = {}) {
        if (!auth) return provider.models;
        requirePublic(auth);
        return discoverForAccount(authAccountScope(auth), signal, { refresh: refresh === true });
      },
    },
    async "chat.headers"(input, output) {
      if (![PROVIDER, `${PROVIDER}-plugin`].includes(input.model?.providerID) || !input.sessionID)
        return;
      output.headers["x-session-id"] = input.sessionID;
      output.headers["x-opencode-session"] = input.sessionID;
      output.headers["x-session-affinity"] = input.sessionID;
    },
  };
}

export default { id: PROVIDER, server };
