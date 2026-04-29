# Gemma VS Code — Local AI Code Completion

Ghost-text code completions powered by **Gemma 4 via Ollama** running entirely on your M4 Pro.
No cloud. No API key. No data leaving your machine.

---

## Prerequisites

- macOS with Apple Silicon (M4 Pro ✓)
- [Ollama](https://ollama.com/download) installed
- Node.js 18+

---

## Step 1 — Pull models

```bash
# Fast ghost-text completions (MoE — ~40 tok/s on M4 Pro)
ollama pull gemma4:26b

# Higher quality generation (optional, for full file gen)
ollama pull gemma4:27b

# Keep models hot in memory forever (add to ~/.zshrc)
export OLLAMA_KEEP_ALIVE="-1"
```

---

## Step 2 — Start the server

```bash
cd server
npm install
npm start
# → Running at http://localhost:3100
```

Verify it works:
```bash
curl http://localhost:3100/health
```

---

## Step 3 — Build & install the extension

```bash
cd extension
npm install
npm run compile
npm run package
# → creates gemma-completion-0.1.0.vsix

code --install-extension gemma-completion-0.1.0.vsix
```

Reload VS Code. You'll see **✦ Gemma** in the bottom-right status bar.

---

## Usage

### Ghost-text completions (automatic)
Just type. Gemma suggests completions as grey ghost text. Press **Tab** to accept.

### Commands (Command Palette or keyboard shortcuts)

| Command | Shortcut (Mac) | What it does |
|---|---|---|
| Gemma: Toggle | click status bar | Enable/disable completions |
| Gemma: Generate code | `⌘⇧G` | Describe code in plain English → generates it |
| Gemma: Review code | `⌘⇧R` | Select code → get a review in a side panel |
| Gemma: Explain code | `⌘⇧E` | Select code → plain English explanation |
| Gemma: Check server | Command Palette | Verify server + models are ready |

---

## Settings (`settings.json`)

```json
{
  "gemmaCompletion.enabled": true,
  "gemmaCompletion.serverUrl": "http://localhost:3100",
  "gemmaCompletion.debounceMs": 600,
  "gemmaCompletion.maxPrefixLines": 60,
  "gemmaCompletion.languages": [
    "javascript", "typescript", "python", "go", "rust"
  ]
}
```

---

## Project structure

```
gemma-vscode/
├── server/
│   ├── server.js        ← Express + Ollama backend
│   └── package.json
└── extension/
    ├── src/
    │   └── extension.ts ← VS Code extension
    ├── package.json
    └── tsconfig.json
```

---

## Server endpoints

| Method | Path | Description |
|---|---|---|
| POST | `/complete` | Inline ghost-text completion |
| POST | `/generate` | Full code generation (SSE stream) |
| POST | `/review` | Code review |
| POST | `/explain` | Code explanation |
| GET | `/health` | Server + model status |
