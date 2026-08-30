# claude-intelsphere-router

Run **Claude Code** on a **single KKU IntelSphere API key** — no Anthropic subscription, no API billing.

The router is a small local proxy that speaks the Anthropic Messages API on one side and the
IntelSphere OpenAI-compatible gateway on the other. Claude Code thinks it is talking to
`api.anthropic.com`; the request actually goes to `gen.ai.kku.ac.th` with your key.

```
Claude Code  ──►  http://127.0.0.1:3456  ──►  gen.ai.kku.ac.th  ──►  Claude / Deepseek / Qwen / …
             ◄──   (Anthropic format)    ◄──   (OpenAI format)
```

One key carries a **separate daily quota per provider**, so when Claude is drained the router
walks down the provider list inside the same request instead of failing.

## Requirements

- Node.js 20 or newer (`node -v`)
- Claude Code installed (`npm i -g @anthropic-ai/claude-code`)
- Your own IntelSphere API key

## Quick start (Windows)

Clone (or download the ZIP), then double-click **`start.bat`**. It does everything:

1. `git pull` to self-update (skipped on a ZIP download / when offline)
2. checks Node 20+ and offers to install the Claude Code CLI if it is missing
3. `npm install` if dependencies are missing or an update changed them
4. prompts for your IntelSphere key on first run and saves `config.local.json`
5. registers a `claude-is` command in your PowerShell profile, starts the router, and launches Claude Code

After the first run just open a new PowerShell and type `claude-is` anywhere — it reuses the
running router (or starts one). `git pull` alone updates behavior; no reinstall.

## Install (manual)

```bash
git clone <this-repo> claude-intelsphere-router
cd claude-intelsphere-router
npm install
cp config.example.json config.local.json
```

Open `config.local.json` and paste your key into `intelsphere.apiKey`.
(`config.local.json` is gitignored — your key never gets committed.)

Prefer not to write the key to disk? Skip the file and export `INTELSPHERE_API_KEY` instead;
the environment variable always wins.

## Run

```bash
npm start
```

```
claude-intelsphere-router listening on http://127.0.0.1:3456
[router] provider order: Claude → Deepseek → Qwen → Gemini → …
```

Leave that terminal open. In a **second** terminal:

```bash
# macOS / Linux
export ANTHROPIC_BASE_URL=http://127.0.0.1:3456
export ANTHROPIC_AUTH_TOKEN=dummy
claude
```

```powershell
# Windows PowerShell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:3456"
$env:ANTHROPIC_AUTH_TOKEN = "dummy"
claude
```

Or use the bundled launcher, which self-updates, installs prerequisites + dependencies, prompts
for the key on first run, starts the router if it is not already up, and sets both variables for
that shell only:

```bash
./scripts/claude-is.sh          # macOS / Linux
```
```powershell
.\scripts\claude-is.ps1         # Windows — or run install-cli.ps1 once to get a `claude-is` command
```

### About `ANTHROPIC_AUTH_TOKEN=dummy`

Claude Code refuses to start without *some* credential. The router never checks it and never
forwards it anywhere — any non-empty string works. Set `ANTHROPIC_AUTH_TOKEN`, **not**
`ANTHROPIC_API_KEY`, if you also use Claude Code with a real Anthropic login on the same machine:
setting `ANTHROPIC_API_KEY` globally can interfere with that login.

Both variables are per-shell. Nothing outside the shell you exported them in is affected.

## Check it works

```bash
curl http://127.0.0.1:3456/status
```

```bash
curl http://127.0.0.1:3456/v1/messages \
  -H 'Content-Type: application/json' \
  -d '{"model":"claude-sonnet-4.5","max_tokens":64,"messages":[{"role":"user","content":"say hi"}]}'
```

## Configuration

`config.local.json` — every field is optional except the key.

| Field | Default | What it does |
|---|---|---|
| `port` | `3456` | Local listen port (bound to `127.0.0.1` only). |
| `intelsphere.apiKey` | — | Your key. `INTELSPHERE_API_KEY` overrides it. |
| `intelsphere.endpoint` | `https://gen.ai.kku.ac.th/api/v1/chat/completions` | Gateway URL. |
| `intelsphere.providers` | `[]` | Try-order. Empty = the built-in order. Put one name in the list to pin a single provider. |
| `intelsphere.maxOutputTokens` | `8192` | Output ceiling. Claude Code asks for 32k and providers reject it. |
| `intelsphere.timeoutMs` | `300000` | Budget for the whole turn; each provider tried gets what is left of it. A full 8k-token answer can take ~3 minutes, because the gateway does not stream. |
| `anthropic.enabled` | `false` | Optional last resort: forward to `api.anthropic.com` when every provider fails. The router has no Anthropic credential of its own, so it forwards yours untouched — this only does something if you started Claude Code with a **real** Anthropic token instead of `dummy`. |
| `fakeStream.*` | `80` / `10` | Pace of the simulated stream, in characters per chunk and ms between chunks. |

Pin a single provider:

```json
"providers": ["Deepseek"]
```

Providers the router knows — **names are case-sensitive**, and an unrecognised one is ignored
with a warning at startup: `Claude`, `Deepseek`, `Gemini`, `Qwen`, `OpenAI`, `xAI`, `Nova`,
`MiniMax`, `MoonshotAI`, `Meta`, `Mistral`.

## Endpoints

| Route | Purpose |
|---|---|
| `POST /v1/messages` | The real one — translated and sent to IntelSphere. |
| `POST /v1/messages/count_tokens` | Answered locally with a chars/4 estimate (the gateway has no token counter). |
| `GET /v1/models` | Synthetic list built from the provider map. Informational: the model a client asks for does not steer the walk (except a Claude id, which is passed through when Claude is the provider). |
| `GET /status` | Provider order, which providers are out of quota, last remaining-token figure the gateway reported, request counts. |
| `POST /reset-quota` | Clears the "out of quota" flags immediately. They expire on their own after 30 minutes, so the router recovers across the gateway's daily reset without this. |

## Known limits

- **No real streaming.** The gateway answers in one blocking response; the router replays it as
  Anthropic SSE. Text appears in one burst after a pause, not token by token.
- **8192 output tokens per turn.** Long file writes may be truncated — ask for them in pieces.
- **No images.** Image blocks degrade to a text placeholder.
- **Non-Claude providers are weaker at tool use.** Claude Code leans hard on tool calls; if a
  provider starts mangling them, pin a different one in `providers`.
- **Quota is daily and per provider.** When everything is dry the router returns HTTP 429 and
  Claude Code shows the message.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another auth source is set` | Harmless, and expected. It only means Claude Code is using the router's dummy token instead of a claude.ai login. |
| `NO API KEY` on startup | `intelsphere.apiKey` is empty and `INTELSPHERE_API_KEY` is unset. |
| `IntelSphere rejected the API key (HTTP 401)` | Wrong or expired key. |
| Claude Code asks you to log in | `ANTHROPIC_AUTH_TOKEN` is not set in that shell. |
| Claude Code hits a real Anthropic account | `ANTHROPIC_BASE_URL` is not set in *that* shell — check `echo $ANTHROPIC_BASE_URL`. |
| `no provider served the request` | Every provider was tried. Check `/status` to see which are out of quota. |
| `no known provider in intelsphere.providers` | A name in that list is misspelled — they are case-sensitive (`Deepseek`, not `deepseek`). |
| Request hangs for minutes | Normal for a long answer — the gateway does not stream. Lower `maxOutputTokens` for snappier turns. |

## Development

```bash
npm run dev        # watch mode
npm test           # vitest
npm run typecheck  # tsc --noEmit
```

## License

MIT. `src/translate/` is adapted from [y-router](https://github.com/luohy15/y-router) (MIT).
