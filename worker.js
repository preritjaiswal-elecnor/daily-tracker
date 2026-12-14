// Daily Tracker - Cloudflare Worker
// Shows the page (from the /public folder) and saves tasks to a JSON file in GitHub.
// Settings live in wrangler.toml. The GitHub token is a Cloudflare secret called GITHUB_TOKEN.

const DATA_PATH = "data/tasks.json";
const KEEP_DAYS = 30;
const MAX_COMMENTS = 50; // per task
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,40}$/;

let cachedOwner = null;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/tasks") {
      try {
        if (!env.GITHUB_TOKEN) {
          throw httpError(500, "The GITHUB_TOKEN secret is not set in Cloudflare yet.");
        }
        if (request.method === "GET") {
          const { data } = await readData(env);
          prune(data, today(env));
          return json(data);
        }
        if (request.method === "POST") {
          let op;
          try {
            op = await request.json();
          } catch {
            throw httpError(400, "Invalid request.");
          }
          return json(await applyOp(env, op));
        }
        return json({ error: "Method not allowed" }, 405);
      } catch (err) {
        return json({ error: err.message || String(err) }, err.status || 500);
      }
    }

    return env.ASSETS.fetch(request);
  },
};

// ---------- Changes ----------

async function applyOp(env, op) {
  const now = today(env);
  const cleanOp = validate(op, now);

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data, sha } = await readData(env);
    const changed = mutate(data, cleanOp);
    const pruned = prune(data, now);
    if (!changed && !pruned) return data;

    const ok = await writeData(env, data, sha, `${cleanOp.action} ${cleanOp.date}`);
    if (ok) return data;

    // Someone else saved at the same moment: wait a little, reload and try again.
    await sleep(250 * (attempt + 1));
  }
  throw httpError(409, "Someone else was saving at the same moment. Please try again.");
}

function validate(op, now) {
  if (!op || typeof op !== "object") throw httpError(400, "Invalid request.");
  const { action, date } = op;
  if (!["upsert", "delete", "carry", "comment"].includes(action)) throw httpError(400, "Unknown action.");
  if (typeof date !== "string" || !DATE_RE.test(date)) throw httpError(400, "Invalid date.");

  const oldest = addDays(now, -(KEEP_DAYS - 1));
  const newest = addDays(now, 1); // allow one day of clock difference
  if (date < oldest || date > newest) throw httpError(400, "That day is outside the 30-day window.");

  if (action === "upsert") {
    const t = op.task || {};
    if (typeof t.id !== "string" || !ID_RE.test(t.id)) throw httpError(400, "Invalid task id.");
    const progress = Math.round(Number(t.progress));
    return {
      action,
      date,
      task: {
        id: t.id,
        text: String(t.text ?? "").slice(0, 500),
        progress: Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : 0,
        done: t.done === true,
      },
    };
  }
  if (action === "comment") {
    const c = op.comment || {};
    if (typeof op.taskId !== "string" || !ID_RE.test(op.taskId)) throw httpError(400, "Invalid task id.");
    if (typeof c.id !== "string" || !ID_RE.test(c.id)) throw httpError(400, "Invalid comment id.");
    const text = String(c.text ?? "").trim().slice(0, 1000);
    if (!text) throw httpError(400, "The comment is empty.");
    return { action, date, taskId: op.taskId, comment: { id: c.id, by: String(c.by ?? "").slice(0, 40), text } };
  }
  if (action === "delete") {
    if (typeof op.id !== "string" || !ID_RE.test(op.id)) throw httpError(400, "Invalid task id.");
    return { action, date, id: op.id };
  }
  return { action, date };
}

function mutate(data, op) {
  const days = data.days;

  if (op.action === "carry") {
    if (days[op.date]) return false; // day already started
    const earlier = Object.keys(days).filter((d) => d < op.date).sort();
    const last = earlier[earlier.length - 1];
    days[op.date] = last ? days[last].filter((t) => !t.done).map((t) => ({ ...t })) : [];
    return true;
  }

  const list = days[op.date] || (days[op.date] = []);

  if (op.action === "upsert") {
    const i = list.findIndex((t) => t.id === op.task.id);
    if (i === -1) {
      list.push({ ...op.task, comments: [] });
      return true;
    }
    const before = JSON.stringify(list[i]);
    // Comments are only changed by the "comment" action, never by an edit.
    list[i] = { ...op.task, comments: list[i].comments || [] };
    return before !== JSON.stringify(list[i]);
  }

  if (op.action === "comment") {
    const task = list.find((t) => t.id === op.taskId);
    if (!task) throw httpError(404, "That task was deleted.");
    task.comments = task.comments || [];
    if (task.comments.some((c) => c.id === op.comment.id)) return false;
    task.comments.push({ ...op.comment, at: new Date().toISOString() });
    if (task.comments.length > MAX_COMMENTS) task.comments = task.comments.slice(-MAX_COMMENTS);
    return true;
  }

  if (op.action === "delete") {
    const i = list.findIndex((t) => t.id === op.id);
    if (i === -1) return false;
    list.splice(i, 1);
    return true;
  }
  return false;
}

// Older versions had a single "remarks" box: turn it into the first comment.
function normalize(data) {
  for (const list of Object.values(data.days)) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (!Array.isArray(t.comments)) t.comments = [];
      if (typeof t.remarks === "string" && t.remarks.trim() && t.comments.length === 0) {
        t.comments.push({ id: "legacy-" + t.id, by: "", at: null, text: t.remarks.trim() });
      }
      delete t.remarks;
    }
  }
}

// Remove days older than 30 days (today counts as day 1).
function prune(data, now) {
  const oldest = addDays(now, -(KEEP_DAYS - 1));
  let removed = false;
  for (const d of Object.keys(data.days)) {
    if (d < oldest) {
      delete data.days[d];
      removed = true;
    }
  }
  return removed;
}

// ---------- GitHub ----------

async function gh(env, path, init = {}) {
  return fetch("https://api.github.com" + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "daily-tracker-worker",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

async function repoPath(env) {
  if (!cachedOwner) {
    if (env.GITHUB_OWNER) {
      cachedOwner = env.GITHUB_OWNER;
    } else {
      const res = await gh(env, "/user");
      if (!res.ok) throw httpError(502, `Couldn't read your GitHub username (${res.status}). Check the token.`);
      cachedOwner = (await res.json()).login;
    }
  }
  return `/repos/${cachedOwner}/${env.GITHUB_REPO || "daily-tracker"}`;
}

async function readData(env) {
  const repo = await repoPath(env);
  const branch = env.DATA_BRANCH || "data";
  const res = await gh(env, `${repo}/contents/${DATA_PATH}?ref=${encodeURIComponent(branch)}`);

  if (res.status === 404) return { data: { version: 1, days: {} }, sha: null };
  if (!res.ok) throw httpError(502, `Couldn't read from GitHub (${res.status}). Check the token has access to the repo.`);

  const file = await res.json();
  let data;
  try {
    data = JSON.parse(decodeBase64(file.content || ""));
  } catch {
    throw httpError(500, `${DATA_PATH} in GitHub isn't valid JSON. Fix or delete that file.`);
  }
  if (!data.days || typeof data.days !== "object") data.days = {};
  normalize(data);
  return { data, sha: file.sha };
}

// Returns true when saved, false when someone else saved first.
async function writeData(env, data, sha, message) {
  const repo = await repoPath(env);
  const branch = env.DATA_BRANCH || "data";
  if (!sha) await ensureBranch(env, repo, branch);

  const body = {
    message: `Tracker: ${message}`,
    branch,
    content: encodeBase64(JSON.stringify(data, null, 2) + "\n"),
  };
  if (sha) body.sha = sha;

  const res = await gh(env, `${repo}/contents/${DATA_PATH}`, { method: "PUT", body: JSON.stringify(body) });
  if (res.status === 409 || res.status === 422) return false;
  if (!res.ok) throw httpError(502, `Couldn't save to GitHub (${res.status}). Check the token can write to the repo.`);
  return true;
}

// Creates the "data" branch the first time, so saves never touch the main branch.
async function ensureBranch(env, repo, branch) {
  const check = await gh(env, `${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  if (check.ok) return;
  if (check.status !== 404) throw httpError(502, `Couldn't check the ${branch} branch (${check.status}).`);

  const repoRes = await gh(env, repo);
  if (!repoRes.ok) throw httpError(502, `Couldn't open the GitHub repo (${repoRes.status}). Check the token has access to it.`);
  const defaultBranch = (await repoRes.json()).default_branch;

  const baseRes = await gh(env, `${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`);
  if (!baseRes.ok) throw httpError(502, `Couldn't read the ${defaultBranch} branch (${baseRes.status}).`);
  const baseSha = (await baseRes.json()).object.sha;

  const create = await gh(env, `${repo}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseSha }),
  });
  if (!create.ok && create.status !== 422) {
    throw httpError(502, `Couldn't create the ${branch} branch (${create.status}).`);
  }
}

// ---------- Helpers ----------

function today(env) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: env.TIMEZONE || "Australia/Sydney",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function decodeBase64(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function encodeBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
