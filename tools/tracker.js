#!/usr/bin/env node
// Daily Tracker helper: change today's tasks from the command line.
// Used by Lily's /tracker skill. Talks to the live tracker's API, so no git or passwords needed.
//
//   node tracker.js list [YYYY-MM-DD]
//   node tracker.js add "Task text" [progress]
//   node tracker.js progress <task> <0-100>
//   node tracker.js done <task>
//   node tracker.js undone <task>
//   node tracker.js rename <task> "New text"
//   node tracker.js remark <task> "Remark text"
//   node tracker.js delete <task>
//
// <task> is the number shown by "list", or part of the task's name.
// Remarks are signed as TRACKER_NAME (default Prerit).

const URL_BASE = (process.env.TRACKER_URL || "https://daily-tracker.elecnortnt.workers.dev").replace(/\/$/, "");
const NAME = process.env.TRACKER_NAME || "Prerit";
const API = URL_BASE + "/api/tasks";

function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function call(method, body) {
  const res = await fetch(API, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) throw new Error(data.error || `Tracker returned ${res.status}`);
  return data;
}

// Make sure today exists (copies unfinished tasks from the last day, like the web page does).
async function todayTasks() {
  const d = today();
  let data = await call("GET");
  if (!data.days[d]) data = await call("POST", { action: "carry", date: d });
  return data.days[d] || [];
}

function find(tasks, ref) {
  if (!ref) throw new Error("Say which task (its number from list, or part of its name).");
  if (/^\d+$/.test(ref)) {
    const t = tasks[Number(ref) - 1];
    if (!t) throw new Error(`There is no task ${ref}. Today has ${tasks.length}.`);
    return t;
  }
  const q = ref.toLowerCase();
  const exact = tasks.filter((t) => t.text.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const hits = tasks.filter((t) => t.text.toLowerCase().includes(q));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`No task matches "${ref}".\n` + show(tasks));
  throw new Error(`"${ref}" matches ${hits.length} tasks, be more specific:\n` + show(hits, tasks));
}

function show(list, all = list) {
  if (!list.length) return "(no tasks)";
  return list.map((t) => {
    const n = all.indexOf(t) + 1;
    const last = (t.comments || []).slice(-1)[0];
    const remark = last ? `  | ${last.by || "note"}: ${last.text}` : "";
    return `${n}. [${t.done ? "x" : " "}] ${t.text} - ${t.progress}%${remark}`;
  }).join("\n");
}

function pct(v) {
  const n = Number(String(v).replace("%", ""));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error("Progress must be a number from 0 to 100.");
  return Math.round(n);
}

async function upsert(task) {
  const { id, text, progress, done } = task;
  const data = await call("POST", { action: "upsert", date: today(), task: { id, text, progress, done } });
  return data.days[today()] || [];
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  const d = today();

  switch (cmd) {
    case "list": {
      if (a && a !== d) {
        const data = await call("GET");
        console.log(`${a}\n` + show(data.days[a] || []));
      } else {
        console.log(`${d}\n` + show(await todayTasks()));
      }
      return;
    }
    case "add": {
      if (!a || !a.trim()) throw new Error('Give the task text, e.g. add "Futura invoices"');
      await todayTasks();
      const progress = b === undefined ? 0 : pct(b);
      const list = await upsert({ id: newId(), text: a.trim().slice(0, 500), progress, done: progress === 100 });
      console.log(`Added "${a.trim()}".\n` + show(list));
      return;
    }
    case "progress": {
      const t = find(await todayTasks(), a);
      const p = pct(b);
      const list = await upsert({ ...t, progress: p, done: p === 100 ? true : t.done });
      console.log(`"${t.text}" is now ${p}%.\n` + show(list));
      return;
    }
    case "done":
    case "undone": {
      const t = find(await todayTasks(), a);
      const done = cmd === "done";
      const list = await upsert({ ...t, done, progress: done ? 100 : t.progress });
      console.log(`"${t.text}" marked ${done ? "complete" : "not complete"}.\n` + show(list));
      return;
    }
    case "rename": {
      if (!b || !b.trim()) throw new Error("Give the new task text.");
      const t = find(await todayTasks(), a);
      const list = await upsert({ ...t, text: b.trim().slice(0, 500) });
      console.log(`Renamed "${t.text}" to "${b.trim()}".\n` + show(list));
      return;
    }
    case "remark": {
      if (!b || !b.trim()) throw new Error("Give the remark text.");
      const t = find(await todayTasks(), a);
      const data = await call("POST", {
        action: "comment", date: d, taskId: t.id, comment: { id: newId(), by: NAME, text: b.trim() },
      });
      console.log(`Remark added to "${t.text}".\n` + show(data.days[d] || []));
      return;
    }
    case "delete": {
      const t = find(await todayTasks(), a);
      const data = await call("POST", { action: "delete", date: d, id: t.id });
      console.log(`Deleted "${t.text}".\n` + show(data.days[d] || []));
      return;
    }
    default:
      console.log("Commands: list, add, progress, done, undone, rename, remark, delete");
      process.exitCode = cmd ? 1 : 0;
  }
}

main().catch((e) => {
  console.error("Error: " + e.message);
  process.exitCode = 1;
});
