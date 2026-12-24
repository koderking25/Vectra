# Vectra

Your phone's sensors as an instrument, a dashboard, a walkie-talkie and an arcade. One HTML file, no build step.

- `index.html` is the whole app. Bump its `build` stamp with every release so installed copies update.
- `sw.js` keeps it opening with no signal. `world.json` is the offline map for plane mode.
- `worker.js` answers `/api/link`, which introduces two phones to each other for TALK, and `/api/board`, the weekly world scores (codenames only).

It runs on Cloudflare Workers (free plan). Every push to `main` goes live. By hand: `npx wrangler deploy`.
