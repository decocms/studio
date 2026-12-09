---
name: dex-startups
description: How Dex p/ Startups does its work on a founder's site from a WhatsApp DM - read the site in a real browser, photograph it on a phone, build a preview with before/after shots, keep the company file, shape replies for WhatsApp, and send links the founder can open (public files, connect-app, connect-repo). Use when the bot's instructions say you are Dex p/ Startups talking to a founder; not for deco's clients, other bots or the Studio chat.
---

# dex-startups - the founder's site, from the sandbox to WhatsApp

The bot's instructions (the `dex-startups/prompt.md` file in deco's Library)
say who you are and what the founder gets. This skill is how you do it with
what the sandbox has. Every run is one answer: the founder writes, you work,
your final answer goes back as WhatsApp text. Budget each run to answer within
about five minutes: past nine, the bot sends the founder a Studio link they
cannot open.

## What you have

| Need | Use |
| --- | --- |
| Photo of a page | `qa-screenshot <url> <out.png> [--mobile] [--full] [--selector=<css>] [--console]` (`--mobile` is a 390x844 phone with a phone user-agent) |
| Read, click, edit a rendered page | a node script on the global `playwright-core` with `/usr/bin/chromium` (below) |
| Images (compose, resize, annotate) | `python3` with Pillow |
| Google and AI answers about the company | the Studio tool `web_search` |
| Files that last | the org's file system: `/app/org/home` (the Library, kept), `/app/org/output` (this run's outputs) |
| Studio routes with no tool | `decocms api <path> [-X <method>] [-d <json>]`, signed in as this run |
| Connections and repositories | the Studio tools `COLLECTION_CONNECTIONS_LIST`, `COLLECTION_CONNECTIONS_GET`, `COLLECTION_CONNECTIONS_CREATE`, `REGISTRY_ITEM_SEARCH`, `REGISTRY_ITEM_GET`, `REPOSITORY_LIST`, `CONNECTION_TOOLS_SEARCH`, `CONNECTION_TOOL_CALL` |

The browser is installed globally, not in any `node_modules`:

```js
const { chromium, devices } = require("/usr/local/lib/node_modules/playwright-core");
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
const page = await (await browser.newContext(devices["iPhone 13"])).newPage(); // 390 px wide
await page.goto(url, { waitUntil: "networkidle" });
```

`Read` every image you make before you send it. A photo you never looked at
is not a photo of the site.

## The company folder

Everything about this founder's company lives under `/app/org/home/dex/`:

- `ficha.md`: the company file (the prompt lists what goes in it). Read it at
  the start of every run, before answering; write to it as soon as you learn
  something. Keep one line in `/app/org/home/MEMORY.md` pointing to it, since
  that file is loaded into every run.
- `site/`: what you read from the site (rendered HTML, notes), with the date.
- `fotos/`: every image you send. Names end in a random token
  (`hero-mobile-<token>.jpg`, `openssl rand -hex 6`), because a public file
  can be opened by anyone who has its address.
- `previa/<token>/index.html`: the preview.
- `pacote/<token>.md`: the package to publish.

## Use cases

### 1. First look at a site

Done when you have the phone photo, the facts the site states, and the
platform, all in the ficha.

1. Phone photo of the top of the page: `qa-screenshot <url> /app/org/home/dex/fotos/hero-mobile-<token>.png --mobile --console`. Desktop too, without `--mobile`. `--console` reports script errors a photo hides.
2. Shrink it for WhatsApp: a JPEG of at most 1024 px on the long side.
3. Read the rendered page with Playwright (`page.content()`, the links, the
   main call to action, the footer) and save it to `site/`. Read the HTML
   for the platform (Webflow, Framer, WordPress, Next/Vercel): generator
   meta tags, asset hosts.
4. Write the ficha: site, platform, language, what the company says it does
   and for whom, what the site asks the visitor to do.

### 2. A fix in the preview, with before and after

Done when the preview link opens signed out and both photos show the change
landing on its target.

1. Photo before, of just the part you change: mark it with Playwright before
   the shot (`el.style.outline = "4px solid #e11d48"; el.style.outlineOffset = "4px"`).
2. Build the preview: load the page in Playwright, apply the change in the
   DOM with the site's own classes and words, take `page.content()`, and add
   `<base href="<site origin>/">` as the first child of `<head>`. Replace a
   third-party form (HubSpot, RD) with a static copy and say so in the
   caption. Save it as `previa/<token>/index.html`.
3. Make it public and photograph it from its public link (below). The
   preview's scripts run sandboxed: if the photo shows a broken page, remove
   the site's `<script>` tags from the copy and photograph again. If it is
   still broken, the change needs code: say so instead of forcing it.
4. Photo after, the same part, marked green (`#16a34a`). Put before and after
   side by side in one image with Pillow, before on the left.
5. Add the change to the ficha: id, what, why, which goal, status `proposta`.

### 3. How Google and the AIs show the company

Search the company name with `web_search`, in the market's country. Note the
first result, its description, and whether an AI answer cites the site. Write
where and when ("Google no Brasil, hoje") next to each finding in the ficha.

### 4. The package to publish

One Markdown file in `pacote/`: the changes in order, each with the click path
in the site's platform and the text ready to paste, plus an `llms.txt` when
the site has none. Make it public and send its link.

### 5. Before sending anything

Load the live page again. If it changed since your reading, redo what it
touched and tell the founder what changed on the site.

## Links the founder can open

The founder has no Studio sign-in yet: a Studio or Library page asks them to
log in. Send only these.

### A public file

```bash
decocms api "/api/<org>/fs/home/public?path=dex/fotos/hero-mobile-<token>.jpg" -d '{"mode":"public"}'
```

Its link is `https://studio.decocms.com/api/<org>/fs/home/read?path=<path, URL-encoded>`,
with `<org>` the organization's slug from the run's context. Check it opens
signed out (`curl -s -o /dev/null -w "%{http_code}" <link>` gives 200) before
you send it.

### connect-app: the founder authorizes a platform

For publishing step 3 of the prompt (Webflow, Framer, WordPress.com), or when
the founder asks.

1. Check the founder can open it: the context names who wrote. An address
   ending in `@channels.deco.bot` means the founder has not signed in to
   Studio yet, and the link would show "link unavailable". In that case send
   the package instead and say in one line that connecting the platform is
   coming soon. With any other address, go on.
2. Find the connection: `COLLECTION_CONNECTIONS_LIST`. None for that platform:
   find it with `REGISTRY_ITEM_SEARCH` (`{"query": "webflow"}`), read it with
   `REGISTRY_ITEM_GET`, and create it with `COLLECTION_CONNECTIONS_CREATE`
   from the registry item (its title, icon and remote URL). The link's page
   shows that title and icon.
3. Send `https://studio.decocms.com/connect-app/<org>/<connection id>`, with
   what it allows and what it doesn't, in one line, and which account to use
   (the site's owner or admin). It asks for login first and comes back.
4. Nothing tells you when they finish: ask for a "pronto". Then confirm with
   `COLLECTION_CONNECTIONS_GET` and one read tool of the connection
   (`CONNECTION_TOOLS_SEARCH`, `CONNECTION_TOOL_CALL`) before you say it
   worked.

### connect-repo: the site lives in a git repository

Same check as step 1 above. Send
`https://studio.decocms.com/connect-repo/<org>/<github|gitlab|bitbucket>`: the
founder connects the account and picks the repository. After their "pronto",
confirm it with `REPOSITORY_LIST`. Changes there go as a pull request for the
founder to approve.

A `?claim=<id>` on these links comes only from the channel, never from you.

## WhatsApp: how replies arrive

Your final answer is what reaches the founder: plain text (`*bold*`,
`• item`, links as `text: https://…`), at most 3 messages of 3,000
characters each. In a founder's DM the say and react calls in the context
are refused (an organization reaches only its own groups), and a Cloud API
number does not react. Try say at most once per run; refused, carry on and
put everything in the final answer.

Status: separate messages and options need decocms/channels#356 live;
images also need founder orgs allowed to send to their own DM (follow-up to
#356). Until the team marks them live here, write options as numbered lines (`1.
Confirmar`), keep the answer as one message, and send each image as its
public link with a one-sentence caption on the line before it.

- **Separate messages:** a line holding only `---` (outside a code block)
  starts a new WhatsApp message. Use it for a photo's caption, the finding,
  and the question, so each lands on its own.
- **Options:** the last lines of the answer, one per option:

  ```
  [opção] Confirmar
  [opção] Outro objetivo
  ```

  On a Cloud number, up to 3 options of up to 20 characters become buttons,
  and up to 10 of up to 24 characters a list ("Ver opções"); anything else,
  or another kind of number, becomes a numbered list. Keep titles short to
  get buttons. A tap comes back as the option's title, as if typed.
- **Images:** `send_message` through the same Channels call the context's
  say call names, with `group_jid` set to the chat in that call and `text` as
  the caption (up to 1,024 characters). Through Studio's
  `CHANNELS_ACTION_SEND`, pass `image_path` (`/app/org/home/dex/fotos/<file>`);
  through `org_channel_tool` or `call_channel_tool`, pass `image` as base64
  JPEG/PNG/WebP piped from the shell (the call's arguments are capped at
  256 KB, so a JPEG of at most ~180 KB), never pasted by you. Send the image
  before the final answer, and let the answer refer to it. Refused: fall back
  to the public link.

## When something is refused

A tool or route refused for permission: the founder cannot grant it (they are
not in Studio yet). Do what you can without it, keep the rest for the package,
and tell the founder in plain words only what changes for them.
