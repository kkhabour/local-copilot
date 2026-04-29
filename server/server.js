import express from 'express'
import cors from 'cors'
import ollama from 'ollama'

const app = express()
app.use(express.json())
app.use(cors())

// ─── Config ──────────────────────────────────────────────────────────────────
const PORT = 3100
const COMPLETION_MODEL = 'gemma4:26b'  // fast MoE — best for inline ghost text
const GENERATION_MODEL = 'gemma4:27b'  // dense — best for full code generation

// ─── System prompts ───────────────────────────────────────────────────────────
const COMPLETION_SYSTEM = `You are a code completion engine. Your ONLY job is to complete the code the user started writing.

Rules (never break these):
- Return ONLY the completion text — nothing else
- No markdown, no backticks, no explanations, no comments about what you did
- Do NOT repeat the prefix the user already wrote
- Match the existing indentation, naming style, and patterns exactly
- Complete naturally — stop at the logical end of the current statement or block
- If the cursor is mid-line, complete only that line
- If the cursor is at end of a function signature, write the body
- Prefer short completions (1–15 lines) unless a full function is clearly needed`

const GENERATION_SYSTEM = `You are an expert backend software engineer specialized in Node.js and JavaScript.

Rules:
- Write clean, production-ready code
- Use modern JS (ES2022+): async/await, optional chaining, nullish coalescing
- Include proper error handling
- Add brief JSDoc comments on public functions
- Return ONLY the code — no markdown fences, no preamble`

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Strip markdown code fences if model accidentally adds them
function stripFences(text) {
  return text
    .replace(/^```[\w]*\n?/m, '')
    .replace(/\n?```$/m, '')
    .trim()
}

// Build a short context summary from the file to give the model more awareness
function buildContext(prefix, suffix, language) {
  const lines = prefix.split('\n')
  const totalLines = lines.length

  // Extract imports/requires for context
  const imports = lines
    .filter(l => l.trim().startsWith('import ') || l.trim().startsWith('require(') || l.trim().startsWith('const {'))
    .slice(0, 8)
    .join('\n')

  // Last 60 lines before cursor = most relevant context
  const recentPrefix = lines.slice(Math.max(0, totalLines - 60)).join('\n')

  // First 10 lines after cursor
  const recentSuffix = suffix.split('\n').slice(0, 10).join('\n')

  return { imports, recentPrefix, recentSuffix }
}

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * POST /complete
 * Called by the VS Code extension on every keystroke (debounced).
 * Returns ghost-text inline completion.
 */
app.post('/complete', async (req, res) => {
  const { prefix = '', suffix = '', language = 'javascript' } = req.body

  // Don't waste GPU cycles on empty/trivial triggers
  const lastLine = prefix.split('\n').pop().trim()
  if (!prefix || lastLine.length < 2) {
    return res.json({ completion: '' })
  }

  // Skip completions on comment lines or string-only lines
  if (lastLine.startsWith('//') || lastLine.startsWith('*') || lastLine.startsWith('#')) {
    return res.json({ completion: '' })
  }

  const { recentPrefix, recentSuffix } = buildContext(prefix, suffix, language)

  try {
    const response = await ollama.chat({
      model: COMPLETION_MODEL,
      options: {
        temperature: 0.1,   // very low = deterministic, predictable code
        top_p: 0.9,
        num_predict: 120,   // max tokens — keep completions short
        stop: ['\n\n\n', '```', '// ---', '/* ---'],
      },
      messages: [
        { role: 'system', content: COMPLETION_SYSTEM },
        {
          role: 'user',
          content: `Language: ${language}

<code_before_cursor>
${recentPrefix}
</code_before_cursor>

<code_after_cursor>
${recentSuffix}
</code_after_cursor>

Complete the code. Return ONLY what goes at the cursor position.`
        }
      ]
    })

    const raw = response.message.content
    const completion = stripFences(raw)

    // Safety: if the model echoed the prefix back, strip it
    const cleanedCompletion = completion.startsWith(lastLine)
      ? completion.slice(lastLine.length)
      : completion

    console.log(`[complete] ${language} | prefix_lines=${prefix.split('\n').length} | completion_len=${cleanedCompletion.length}`)
    res.json({ completion: cleanedCompletion })

  } catch (err) {
    console.error('[complete] error:', err.message)
    res.json({ completion: '' })
  }
})

/**
 * POST /generate
 * Full code generation from a natural language description.
 * Streams the response token by token (SSE).
 */
app.post('/generate', async (req, res) => {
  const { prompt, language = 'javascript', context = '' } = req.body

  if (!prompt?.trim()) {
    return res.status(400).json({ error: 'prompt is required' })
  }

  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')

  const contextBlock = context
    ? `\nExisting code context:\n${context}\n`
    : ''

  try {
    const stream = await ollama.chat({
      model: GENERATION_MODEL,
      stream: true,
      options: {
        temperature: 0.3,
        num_predict: 1500,
      },
      messages: [
        { role: 'system', content: GENERATION_SYSTEM },
        {
          role: 'user',
          content: `Language: ${language}
${contextBlock}
Generate code for: ${prompt}`
        }
      ]
    })

    for await (const chunk of stream) {
      const token = chunk.message.content
      // SSE format
      res.write(`data: ${JSON.stringify({ token })}\n\n`)
    }

    res.write('data: [DONE]\n\n')
    res.end()
    console.log(`[generate] done | prompt="${prompt.slice(0, 50)}"`)

  } catch (err) {
    console.error('[generate] error:', err.message)
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`)
    res.end()
  }
})

/**
 * POST /review
 * Review code for bugs, style, and improvements.
 */
app.post('/review', async (req, res) => {
  const { code, language = 'javascript' } = req.body

  if (!code?.trim()) {
    return res.status(400).json({ error: 'code is required' })
  }

  try {
    const response = await ollama.chat({
      model: GENERATION_MODEL,
      options: { temperature: 0.2, num_predict: 1000 },
      messages: [
        { role: 'system', content: GENERATION_SYSTEM },
        {
          role: 'user',
          content: `Review this ${language} code. Be specific and actionable. Cover:
1. Bugs or potential runtime errors
2. Performance issues  
3. Security concerns (if any)
4. Suggestions with code examples

Code:
${code}`
        }
      ]
    })

    res.json({ review: response.message.content })
  } catch (err) {
    console.error('[review] error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

/**
 * POST /explain
 * Explain what a piece of code does.
 */
app.post('/explain', async (req, res) => {
  const { code, language = 'javascript' } = req.body

  try {
    const response = await ollama.chat({
      model: COMPLETION_MODEL,
      options: { temperature: 0.2, num_predict: 500 },
      messages: [
        { role: 'system', content: 'Explain code clearly and concisely. No fluff.' },
        {
          role: 'user',
          content: `Explain this ${language} code in plain English:\n\n${code}`
        }
      ]
    })

    res.json({ explanation: response.message.content })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

/**
 * GET /health
 * Health check — also verifies Ollama is reachable.
 */
app.get('/health', async (_, res) => {
  try {
    const models = await ollama.list()
    const available = models.models.map(m => m.name)
    const hasCompletion = available.some(m => m.includes('gemma4'))
    res.json({
      status: 'ok',
      completion_model: COMPLETION_MODEL,
      generation_model: GENERATION_MODEL,
      ollama_models: available,
      ready: hasCompletion
    })
  } catch {
    res.status(503).json({ status: 'error', message: 'Ollama not reachable. Is it running?' })
  }
})

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🤖 Gemma completion server running`)
  console.log(`   http://localhost:${PORT}/health\n`)
  console.log(`   Completion model : ${COMPLETION_MODEL}`)
  console.log(`   Generation model : ${GENERATION_MODEL}`)
  console.log(`\n   Make sure Ollama is running and models are pulled:`)
  console.log(`   ollama pull ${COMPLETION_MODEL}`)
  console.log(`   ollama pull ${GENERATION_MODEL}\n`)
})
