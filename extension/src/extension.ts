import * as vscode from 'vscode'

// ─── Types ────────────────────────────────────────────────────────────────────

interface CompletionResponse {
  completion: string
}

interface GenerateChunk {
  token?: string
  error?: string
}

interface HealthResponse {
  status: string
  completion_model: string
  generation_model: string
  ollama_models: string[]
  ready: boolean
  message?: string
}

// ─── State ────────────────────────────────────────────────────────────────────

let statusBar: vscode.StatusBarItem
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let lastRequestController: AbortController | undefined

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('gemmaCompletion')
  return {
    serverUrl: cfg.get<string>('serverUrl', 'http://localhost:3100'),
    enabled: cfg.get<boolean>('enabled', true),
    debounceMs: cfg.get<number>('debounceMs', 600),
    maxPrefixLines: cfg.get<number>('maxPrefixLines', 60),
    languages: cfg.get<string[]>('languages', ['javascript', 'typescript'])
  }
}

function setStatus(state: 'idle' | 'loading' | 'disabled' | 'error') {
  const icons: Record<string, string> = {
    idle: '$(sparkle) Gemma',
    loading: '$(loading~spin) Gemma',
    disabled: '$(circle-slash) Gemma',
    error: '$(warning) Gemma'
  }
  statusBar.text = icons[state] ?? icons.idle
  statusBar.tooltip = state === 'error'
    ? 'Gemma: server unreachable — click to check'
    : 'Gemma AI completions — click to toggle'
}

/**
 * Debounce wrapper that also cancels the previous in-flight request.
 */
function debounce<T>(fn: () => Promise<T>, delay: number): Promise<T> {
  return new Promise((resolve) => {
    if (debounceTimer) clearTimeout(debounceTimer)
    // Cancel previous HTTP request
    if (lastRequestController) lastRequestController.abort()
    debounceTimer = setTimeout(() => resolve(fn()), delay)
  })
}

/**
 * Call the server and return the completion string.
 * Returns '' on any error so the extension degrades gracefully.
 */
async function fetchCompletion(
  prefix: string,
  suffix: string,
  language: string,
  serverUrl: string
): Promise<string> {
  const controller = new AbortController()
  lastRequestController = controller

  try {
    const res = await fetch(`${serverUrl}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix, suffix, language }),
      signal: controller.signal
    })

    if (!res.ok) return ''
    const data = await res.json() as CompletionResponse
    return data.completion ?? ''
  } catch (err: unknown) {
    // AbortError is expected when we cancel — don't log it
    if (err instanceof Error && err.name !== 'AbortError') {
      console.error('[Gemma] fetch error:', err.message)
    }
    return ''
  }
}

// ─── Inline Completion Provider ───────────────────────────────────────────────

const provider: vscode.InlineCompletionItemProvider = {
  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionList> {
    const config = getConfig()

    // Skip if disabled or language not in list
    if (!config.enabled) return { items: [] }
    if (!config.languages.includes(document.languageId)) return { items: [] }

    // Skip on trivially short current lines (no point completing 1 char)
    const currentLine = document.lineAt(position.line).text.trim()
    if (currentLine.length < 3) return { items: [] }

    // Skip pure comment lines
    if (
      currentLine.startsWith('//') ||
      currentLine.startsWith('*') ||
      currentLine.startsWith('#') ||
      currentLine.startsWith('<!--')
    ) {
      return { items: [] }
    }

    // Build prefix: N lines before cursor
    const prefixStart = new vscode.Position(
      Math.max(0, position.line - config.maxPrefixLines),
      0
    )
    const prefix = document.getText(new vscode.Range(prefixStart, position))

    // Build suffix: 10 lines after cursor
    const suffixEnd = new vscode.Position(
      Math.min(document.lineCount - 1, position.line + 10),
      0
    )
    const suffix = document.getText(new vscode.Range(position, suffixEnd))

    setStatus('loading')

    // Debounce + fetch
    const completion = await debounce(
      () => fetchCompletion(prefix, suffix, document.languageId, config.serverUrl),
      config.debounceMs
    )

    setStatus('idle')

    // If cancelled by VS Code while we were waiting, bail out
    if (token.isCancellationRequested || !completion) return { items: [] }

    return {
      items: [
        {
          insertText: completion,
          range: new vscode.Range(position, position)
        }
      ]
    }
  }
}

// ─── Commands ─────────────────────────────────────────────────────────────────

async function cmdToggle() {
  const cfg = vscode.workspace.getConfiguration('gemmaCompletion')
  const current = cfg.get<boolean>('enabled', true)
  await cfg.update('enabled', !current, vscode.ConfigurationTarget.Global)
  setStatus(!current ? 'idle' : 'disabled')
  vscode.window.showInformationMessage(
    `Gemma completions ${!current ? 'enabled ✓' : 'disabled'}`
  )
}

async function cmdGenerateCode() {
  const { serverUrl } = getConfig()
  const editor = vscode.window.activeTextEditor
  if (!editor) return

  const prompt = await vscode.window.showInputBox({
    prompt: 'Describe the code you want Gemma to generate',
    placeHolder: 'e.g. Express middleware that validates a JWT token'
  })
  if (!prompt) return

  const language = editor.document.languageId

  // Get selected text as context (optional)
  const selection = editor.selection
  const context = editor.document.getText(selection) || ''

  // Show progress notification
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Gemma: Generating code...' },
    async () => {
      try {
        const res = await fetch(`${serverUrl}/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, language, context }),
          signal: AbortSignal.timeout(60_000)
        })

        if (!res.body) throw new Error('No response body')

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let generated = ''

        // Stream tokens into the editor in real-time
        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          const lines = decoder.decode(value).split('\n')
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue
            const payload = line.slice(6).trim()
            if (payload === '[DONE]') break

            try {
              const chunk = JSON.parse(payload) as GenerateChunk
              if (chunk.token) {
                generated += chunk.token
                // Live insert into editor
                await editor.edit(eb => {
                  const pos = editor.selection.active
                  eb.insert(pos, chunk.token!)
                })
              }
            } catch { /* skip malformed chunk */ }
          }
        }

        if (!generated) throw new Error('Empty response from server')

      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unknown error'
        vscode.window.showErrorMessage(`Gemma generation failed: ${msg}`)
      }
    }
  )
}

async function cmdReviewCode() {
  const { serverUrl } = getConfig()
  const editor = vscode.window.activeTextEditor
  if (!editor) return

  const code = editor.document.getText(editor.selection)
  if (!code.trim()) {
    vscode.window.showWarningMessage('Gemma: Please select some code first')
    return
  }

  const language = editor.document.languageId

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Gemma: Reviewing code...' },
    async () => {
      try {
        const res = await fetch(`${serverUrl}/review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, language }),
          signal: AbortSignal.timeout(30_000)
        })

        const data = await res.json() as { review?: string; error?: string }
        if (data.error) throw new Error(data.error)

        // Show review in a new editor tab
        const doc = await vscode.workspace.openTextDocument({
          language: 'markdown',
          content: `# Gemma Code Review\n\n${data.review}`
        })
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside })

      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unknown error'
        vscode.window.showErrorMessage(`Gemma review failed: ${msg}`)
      }
    }
  )
}

async function cmdExplainCode() {
  const { serverUrl } = getConfig()
  const editor = vscode.window.activeTextEditor
  if (!editor) return

  const code = editor.document.getText(editor.selection)
  if (!code.trim()) {
    vscode.window.showWarningMessage('Gemma: Please select some code first')
    return
  }

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Gemma: Explaining...' },
    async () => {
      try {
        const res = await fetch(`${serverUrl}/explain`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, language: editor.document.languageId }),
          signal: AbortSignal.timeout(20_000)
        })

        const data = await res.json() as { explanation?: string; error?: string }
        if (data.error) throw new Error(data.error)

        vscode.window.showInformationMessage(data.explanation ?? '', { modal: true })

      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unknown error'
        vscode.window.showErrorMessage(`Gemma explain failed: ${msg}`)
      }
    }
  )
}

async function cmdCheckServer() {
  const { serverUrl } = getConfig()

  try {
    const res = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(5_000) })
    const data = await res.json() as HealthResponse

    if (data.ready) {
      vscode.window.showInformationMessage(
        `✅ Gemma server OK\n` +
        `Completion: ${data.completion_model}\n` +
        `Generation: ${data.generation_model}\n` +
        `Models loaded: ${data.ollama_models.join(', ')}`
      )
      setStatus('idle')
    } else {
      vscode.window.showWarningMessage(
        `⚠️ Server running but Gemma models not found in Ollama.\n` +
        `Run: ollama pull gemma4:26b`
      )
      setStatus('error')
    }
  } catch {
    vscode.window.showErrorMessage(
      `❌ Cannot reach Gemma server at ${serverUrl}\n` +
      `Make sure the server is running: cd server && node server.js`
    )
    setStatus('error')
  }
}

// ─── Activate ─────────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  console.log('Gemma Completion extension activated')

  // Status bar
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  statusBar.command = 'gemmaCompletion.toggle'
  setStatus('idle')
  statusBar.show()
  context.subscriptions.push(statusBar)

  // Register inline completion provider for configured languages
  const config = getConfig()
  const selector = config.languages.map(lang => ({ language: lang }))
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(selector, provider)
  )

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('gemmaCompletion.toggle', cmdToggle),
    vscode.commands.registerCommand('gemmaCompletion.generateCode', cmdGenerateCode),
    vscode.commands.registerCommand('gemmaCompletion.reviewCode', cmdReviewCode),
    vscode.commands.registerCommand('gemmaCompletion.explainCode', cmdExplainCode),
    vscode.commands.registerCommand('gemmaCompletion.checkServer', cmdCheckServer)
  )

  // Auto-check server health on startup (non-blocking)
  setTimeout(async () => {
    const { serverUrl } = getConfig()
    try {
      const res = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(3_000) })
      const data = await res.json() as HealthResponse
      if (!data.ready) setStatus('error')
    } catch {
      setStatus('error')
    }
  }, 2000)

  // Re-register when language config changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('gemmaCompletion')) {
        const cfg = getConfig()
        setStatus(cfg.enabled ? 'idle' : 'disabled')
      }
    })
  )
}

export function deactivate() {
  statusBar?.dispose()
  lastRequestController?.abort()
}
