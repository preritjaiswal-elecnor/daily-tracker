# Daily Tracker

A simple daily task tracker with three columns: Task, Progress (0–100%) and Complete. The page runs on a Cloudflare Worker, and the tasks are saved to `data/tasks.json` on the **data** branch of this repo.

- Unfinished tasks are copied to the next day you open the page.
- Days older than 30 days are removed from the file each time it saves.
- There's no login. Anyone with the link can view and edit the tracker.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The page |
| `worker.js` | Shows the page and saves changes to GitHub |
| `wrangler.toml` | Cloudflare settings (repo name, branch, time zone) |

## Cloudflare secret

`GITHUB_TOKEN` is a fine-grained GitHub token that has access to this repo only, with **Contents: Read and write**.

Saves go to the `data` branch, so they don't change `main`. The Worker creates that branch the first time it saves.
