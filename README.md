# fitco-push

The push-reminder Worker for the FitCo Food and Weight app. It sends weigh-in and progress-photo reminders. It's separate from the sign-in Worker (`fitco-auth`) and never touches Google sign-in or the Sheet.

Cloudflare builds and deploys this repo straight from GitHub. **Nothing is pasted into the Cloudflare code editor.**

## One-time setup (Muse)

1. **Create the repo.** Make a new GitHub repo called `fitco-push` and commit these three files to it: `worker.js`, `wrangler.toml` and this `README.md`. Change nothing in them.
2. **Connect it to Cloudflare.** Go to Cloudflare → **Workers & Pages** → **fitco-push** (the Worker you already created) → **Settings** → **Build** → **Connect** (or **Connect to Git**).
   - Choose **GitHub**. Authorize Cloudflare if asked, and give it access to the `fitco-push` repo.
   - Branch: `main`.
   - Root directory: leave it empty, or `/`.
   - Build command: leave it empty.
   - Deploy command: `npx wrangler deploy`. This is the usual default.
   - Click **Save** or **Connect**.
3. **Run the first build.** Cloudflare builds right away; if it doesn't, open the **Deployments** tab and click **Retry** or **Deploy**. Wait for it to finish and show Success.
   - The build sets up three things by itself: the code, the 15-minute schedule, and the `PUSH` storage.
   - If the build log asks for a KV namespace ID:
     1. Go to **Storage & Databases → KV → Create**, name it `fitco-push`, and copy its ID.
     2. In GitHub, edit `wrangler.toml`. Under `binding = "PUSH"`, add the line `id = "PASTE_ID"`, with the copied ID in place of PASTE_ID. Commit, and Cloudflare rebuilds.
4. **Check it.** Open the Worker's address, for example `https://fitco-push.jsho27.workers.dev`. It should show **ok**. Then open the same address with `/vapid` on the end; it should show `{"publicKey":"B…"}`.
5. **Point the app at it.** In the `cut-tracker` repo, add one line at the end of `config.js`, using the real address with no slash at the end:
   `window.CT_CONFIG.PUSH_URL = 'https://fitco-push.jsho27.workers.dev';`
6. **Turn it on, on the phone.** Open the app and go to **☰ → Admin → Reminders → Turn on phone notifications → Allow → Send a test**.

## Changes later
Edit `worker.js` in GitHub and commit. Cloudflare redeploys by itself.

## If something goes wrong
| What you see | What to do |
|---|---|
| `/vapid` says the KV namespace PUSH is not bound | The storage didn't attach. Do the KV ID steps under step 3. |
| The build fails on the cron | Check that `wrangler.toml` still reads exactly `crons = ["*/15 * * * *"]`. |
| The test works but scheduled reminders never come | Go to Worker → Settings → Trigger Events and check that the `*/15 * * * *` schedule is listed. |

## Coaches Nudge and Smart Drift (3.1.0)

Two features, both off until an admin turns on `coachNudge` or `smartDrift` for a person in People & features. Everything older works as before. An app that does not know them sends nothing new and loses nothing.

| | Coaches Nudge | Smart Drift |
|---|---|---|
| Comes in with | `/subscribe`, as `settings.nudges` (20 at most) | `POST /drift`, today's totals as plain numbers |
| Goes out | At its own minute, each one by itself, up to an hour late | Once a day at the chosen time, only when something is off, to the phone used last |
| Never twice | Named by the nudge and the day it was meant for | Named by the person and the day |
| Kept | With the phone's other reminder settings | 48 hours at most. Turning it off deletes it |

- `/version` and `/subscribe` answer with `can`, so the app knows what this server can do.
- The words travel inside the push, encrypted for that one phone (RFC 8291). The fixed reminders still send an empty push and use `/next`.
- `/drift` accepts numbers and yes/no values only. Food names, weights and photos have no place in it.
- The rules between `drift:start` and `drift:end` are the same function as `drift.js` in `cut-tracker`. Change both, and keep `tests/drift-cases.json` the same in both repos.

Run the tests: `node --test tests/*.test.mjs`. They use made-up accounts and never reach a real server.

## Ask the Coach, any wording (3.2.0)

`POST /ask` with `{token, q}`. Gemini picks one topic from a fixed list, and the phone works out the answer. Gemini never sees a log, a name or an email.

| | |
|---|---|
| Who | Only people with `coachQuestions` and `coachWording` on, Worker processing on, and the photo reader not set to manual. Admins need the switches too |
| Sent to Google | The typed question, 160 characters at most, and the list of topics |
| Kept here | One record a day, `ask:DATE`, with a count for each person (as a hash). No question text. Gone within three days |
| Limits | 20 a day each, 100 in all. They also count toward the 300 shared reads, so photos and questions together stay under it |
| Cost | One read, one write and no listing for each question. Same free `GEMINI_API_KEY` as photos |
| If Gemini is down | 503. The app shows questions to tap, and those work without this server |

`tests/ask-topics.json` is the same file as in the app repo. Change both.
