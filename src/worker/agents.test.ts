// Agent catalogs, model/effort choice, per-agent argv and the stream parsers, against output
// captured from the real CLIs (trimmed).
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { sanitizePrefs } from '../ui/agentPrefs.ts'
import { MESSAGES } from '../shared/i18n.ts'
import { uploadParts } from './uploads.ts'
import {
  AGENTS,
  AGENT_IDS,
  AGY_READONLY_SETTINGS,
  CLAUDE_DENIED_TOOLS,
  Catalogs,
  OPENCODE_READONLY_CONFIG,
  agentStampLabel,
  groupVariants,
  isModelId,
  modelArgs,
  parseAgyModels,
  parseCodexModels,
  parseDevinModels,
  parseOpencodeModels,
  planTurn,
  prettyModel
} from './agents.ts'
import type { AgentId } from '../protocol.ts'
import { setLang } from '../shared/i18n.ts'
import { activityLabel, agyActivity, createAgyParser, createCodexParser, createOpencodeParser, createTextParser, unwrapShell, type StreamEvent } from './streams.ts'

const CODEX_MODELS = JSON.stringify({
  models: [
    {
      slug: 'gpt-6.2-sol',
      display_name: 'GPT-6.2-Sol',
      visibility: 'list',
      priority: 2,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'ultra' }, { effort: 'persistent' }]
    },
    { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'xhigh' }, { effort: 'low' }] },
    { slug: 'codex-internal', display_name: 'hidden', visibility: 'hide', priority: 0, supported_reasoning_levels: [] },
    { slug: '--bad flag', display_name: 'bad', visibility: 'list', priority: 3 }
  ]
})

const AGY_MODELS = [
  'Fetching available models...',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-pro-orchestrator\tGemini Pro Orchestrator',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  ''
].join('\n')

const DEVIN_MODELS = JSON.stringify({
  families: [
    {
      family_label: 'Claude Opus 5.5',
      family_uid: 'fam-1',
      slug: 'opus',
      variants: [
        { model_uid: 'claude-opus-5-5-low', label: 'Opus 5.5 (Low)', cost_tier: '$$' },
        { model_uid: 'claude-opus-5-5-high', label: 'Opus 5.5 (High)', cost_tier: '$$$' },
        { model_uid: 'claude-opus-5-5-high-fast', label: 'Opus 5.5 (High, fast)' }
      ]
    },
    { family_label: 'SWE 2', slug: 'swe-2', variants: [{ model_uid: 'swe-2', label: 'SWE 2' }] }
  ]
})

test('codex models come from its catalog: listed only, by priority, usable efforts only', () => {
  const models = parseCodexModels(CODEX_MODELS)
  assert.deepEqual(
    models.map((m) => [m.id, m.label, m.efforts, m.defaultEffort]),
    [
      ['gpt-6.3-astra', 'GPT-6.3-Astra', ['low', 'xhigh'], null],
      ['gpt-6.2-sol', 'GPT-6.2-Sol', ['low', 'medium', 'high'], 'medium']
    ]
  )
  assert.deepEqual(parseCodexModels('{}'), [])
})

test('agy and devin variants fold into one model per base with its effort levels', () => {
  const agy = parseAgyModels(AGY_MODELS)
  assert.deepEqual(
    agy.map((m) => [m.id, m.label, m.efforts]),
    [
      ['gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high']],
      ['gemini-pro-orchestrator', 'Gemini Pro Orchestrator', []],
      ['claude-opus-5-5', 'Claude Opus 5.5', ['high']]
    ]
  )
  assert.equal(agy[0].variants?.high, 'gemini-4-neon-high')

  const devin = parseDevinModels(DEVIN_MODELS)
  assert.deepEqual(
    devin.map((m) => [m.id, m.label, m.efforts, m.hint]),
    [
      ['opus', 'Claude Opus 5.5', ['low', 'high'], '$$'],
      ['swe-2', 'SWE 2', [], undefined]
    ]
  )
  assert.equal(devin[0].variants?.high, 'claude-opus-5-5-high', 'speed tiers are skipped')
  assert.equal(groupVariants([{ id: 'x-fast', label: 'X' }]).length, 0)
  assert.ok(isModelId('gpt-6.2-sol') && isModelId('anthropic/claude:1') && !isModelId('-rf') && !isModelId('a b'))
})

test('model and effort args follow each agent: flags, variant ids or dropped', () => {
  const agy = parseAgyModels(AGY_MODELS)
  const devin = parseDevinModels(DEVIN_MODELS)
  const codex = parseCodexModels(CODEX_MODELS)
  assert.deepEqual(modelArgs('claude', 'opus', 'xhigh', null), { model: 'opus', effort: 'xhigh', applied: 'xhigh' })
  assert.deepEqual(modelArgs('claude', null, 'bogus', null), { model: null, effort: null, applied: null })
  assert.deepEqual(modelArgs('codex', 'gpt-6.2-sol', 'xhigh', codex), { model: 'gpt-6.2-sol', effort: null, applied: null }, 'not offered by that model')
  assert.deepEqual(modelArgs('codex', 'gpt-6.2-sol', 'high', codex), { model: 'gpt-6.2-sol', effort: 'high', applied: 'high' })
  assert.deepEqual(modelArgs('agy', 'gemini-4-neon', 'high', agy), { model: 'gemini-4-neon-high', effort: null, applied: 'high' })
  assert.deepEqual(modelArgs('agy', 'gemini-pro-orchestrator', 'high', agy), { model: 'gemini-pro-orchestrator', effort: null, applied: null })
  assert.deepEqual(modelArgs('agy', null, 'low', agy), { model: null, effort: 'low', applied: 'low' })
  assert.deepEqual(modelArgs('devin', 'opus', 'high', devin), { model: 'claude-opus-5-5-high', effort: null, applied: 'high' })
  assert.deepEqual(modelArgs('devin', null, 'high', devin), { model: null, effort: null, applied: null })

  assert.equal(agentStampLabel('claude', 'Opus', 'high'), 'Claude · Opus (high)')
  assert.equal(agentStampLabel('devin', null, null), 'Devin · Default')
  assert.equal(prettyModel('claude-opus-5-5'), 'Opus 5.5')
  assert.equal(prettyModel('claude-haiku-5'), 'Haiku 5')
  assert.equal(prettyModel('gpt-6.2-sol'), 'gpt-6.2-sol')
})

test('a Claude turn removes edits and the web and denies the glab commands that write or go raw', () => {
  assert.deepEqual(CLAUDE_DENIED_TOOLS.slice(0, 5), ['Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'])
  assert.deepEqual(CLAUDE_DENIED_TOOLS.slice(5), [
    'Bash(glab mr merge *)',
    'Bash(glab mr approve *)',
    'Bash(glab mr note *)',
    'Bash(glab mr close *)',
    'Bash(glab mr update *)',
    'Bash(glab mr rebase *)',
    'Bash(glab mr create *)',
    'Bash(glab api *)'
  ])
  const plan = planTurn('claude', { prompt: 'Q', system: 'SYS', model: null, effort: null, resume: null })
  const at = plan.args.indexOf('--disallowedTools')
  assert.deepEqual(plan.args.slice(at + 1), CLAUDE_DENIED_TOOLS, 'each rule is its own argument, as the CLI documents')
  assert.ok(!plan.args.includes('--allowedTools'))
  // The reads the prompt asks for stay possible.
  assert.ok(!CLAUDE_DENIED_TOOLS.some((rule) => /glab mr (view|diff)/.test(rule)))
})

test('each agent gets its exact headless argv and stdin', () => {
  const base = { prompt: 'Q', system: 'SYS', model: null, effort: null, resume: null }
  const claude = planTurn('claude', { ...base, model: 'opus', effort: 'high', resume: 's1' })
  assert.deepEqual(claude.args, [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--append-system-prompt', 'SYS', '--disallowedTools', ...CLAUDE_DENIED_TOOLS,
    '--model', 'opus', '--effort', 'high', '--resume', 's1'
  ])
  assert.equal(claude.input, 'Q')

  const codex = planTurn('codex', { ...base, model: 'gpt-6.2-sol', effort: 'low' })
  assert.deepEqual(codex.args, ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="low"', '-'])
  assert.equal(codex.input, 'SYS\n\nQ', 'the first turn carries the instructions')
  const codexResume = planTurn('codex', { ...base, resume: 'thread-1' })
  assert.deepEqual(codexResume.args, ['exec', 'resume', 'thread-1', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-'])
  assert.equal(codexResume.input, 'Q')

  const agy = planTurn('agy', { ...base, model: 'gemini-4-neon-high', resume: 'conv-1' })
  assert.deepEqual(agy.args, [
    '--output-format', 'stream-json', '--input-format', 'stream-json', '--model', 'gemini-4-neon-high',
    '--conversation', 'conv-1', '--settings', AGY_READONLY_SETTINGS, '-p', ''
  ])
  assert.deepEqual(JSON.parse(agy.input), { event: 'user', message: { role: 'user', content: 'Q' } })
  assert.ok(agy.input.endsWith('\n'))

  const devin = planTurn('devin', { ...base, model: 'swe-2', effort: 'high', resume: 'ignored' })
  assert.deepEqual(devin.args, ['-p', '--respect-workspace-trust', 'false', '--permission-mode', 'normal', '--model', 'swe-2'])
  assert.equal(devin.input, 'SYS\n\nQ', 'every devin turn carries the instructions')
})

function feed(parser: { push(c: string): StreamEvent[]; end(): StreamEvent[] }, lines: string[]): StreamEvent[] {
  const joined = lines.join('\n')
  // Split mid-line to check buffering.
  const mid = Math.floor(joined.length / 2)
  return [...parser.push(joined.slice(0, mid)), ...parser.push(joined.slice(mid)), ...parser.end()]
}

test('codex events become session, activity, text and result', () => {
  setLang('es')
  const events = feed(createCodexParser(), [
    '{"type":"thread.started","thread_id":"th-1"}',
    '{"type":"turn.started"}',
    '{"type":"item.started","item":{"id":"i0","type":"reasoning","text":""}}',
    '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Miro el repo."}}',
    '{"type":"item.started","item":{"id":"i2","type":"command_execution","command":"/bin/zsh -lc \'ls -1 | wc -l\'"}}',
    '{"type":"item.completed","item":{"id":"i3","type":"error","message":"warning only"}}',
    '{"type":"item.completed","item":{"id":"i4","type":"agent_message","text":"Hay 3 archivos."}}',
    '{"type":"turn.completed","usage":{}}'
  ])
  assert.deepEqual(events, [
    { kind: 'session', sessionId: 'th-1' },
    { kind: 'activity', label: 'Pensando…' },
    { kind: 'delta', text: 'Miro el repo.' },
    { kind: 'activity', label: 'Ejecutando ls -1 | wc -l' },
    { kind: 'delta', text: '\n\nHay 3 archivos.' },
    { kind: 'result', text: '', isError: false, sessionId: 'th-1' }
  ])
  const failed = feed(createCodexParser(), ['{"type":"error","message":"model not found"}', '{"type":"turn.failed","error":{}}'])
  assert.deepEqual(failed, [{ kind: 'result', text: 'model not found', isError: true, sessionId: null }])
  assert.equal(unwrapShell('bash -c "git status"'), 'git status')
})

test('antigravity steps become session, model, activity, text and result', () => {
  setLang('es')
  const events = feed(createAgyParser(), [
    '{"event":"init","conversation_id":"c-1","init":{"model":"gemini-4-neon"}}',
    '{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"user_input"}}',
    '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Leo "}}',
    '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"el archivo."}}',
    '{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":"{\'name\': \'read_file\', \'parameters\': {\'Path\': \'/x/src/a.ts\'}}"}}',
    '{"event":"step_update","step_update":{"step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"Listo."}}',
    '{"event":"step_update","step_update":{"step_index":4,"state":"DONE","step_type":"agent_response","text_delta":"\\n"}}',
    '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"Leo el archivo. Listo."}}'
  ])
  assert.deepEqual(events.slice(0, 5), [
    { kind: 'session', sessionId: 'c-1' },
    { kind: 'model', model: 'gemini-4-neon' },
    { kind: 'delta', text: 'Leo ' },
    { kind: 'delta', text: 'el archivo.' },
    { kind: 'activity', label: 'Leyendo a.ts' }
  ])
  assert.deepEqual(events[5], { kind: 'delta', text: '\n\nListo.' })
  assert.deepEqual(events[events.length - 1], { kind: 'result', text: 'Leo el archivo. Listo.', isError: false, sessionId: 'c-1' })
  const failed = feed(createAgyParser(), ['{"event":"result","result":{"status":"ERROR","error":"quota exceeded"}}'])
  assert.deepEqual(failed, [{ kind: 'result', text: 'quota exceeded', isError: true, sessionId: null }])
  assert.equal(agyActivity('run_command', "{'CommandLine': 'npm test'}"), 'Ejecutando npm test')
  assert.equal(agyActivity('', ''), 'Usando una herramienta')
  setLang('en')
  assert.equal(agyActivity('run_command', "{'CommandLine': 'npm test'}"), 'Running npm test')
  assert.equal(agyActivity('list_dir', ''), 'Exploring files')
  assert.equal(agyActivity('', ''), 'Using a tool')
})

test('plain text output streams as is, without terminal escapes', () => {
  const parser = createTextParser()
  assert.deepEqual(parser.push('\u001b[1mHola\u001b[0m '), [{ kind: 'delta', text: 'Hola ' }])
  assert.deepEqual(parser.push('mundo\n'), [{ kind: 'delta', text: 'mundo\n' }])
  assert.deepEqual(parser.push('\u001b[2K'), [])
  assert.deepEqual(parser.end(), [])
})

test('catalogs detect installed agents and cache model lists (never a failed one)', async () => {
  const runs: string[] = []
  let agyFails = true
  const catalogs = new Catalogs({
    resolve: async (agent: AgentId) => {
      if (agent === 'devin') throw new Error('devin no está instalado')
      return `/bin/${agent}`
    },
    run: async (file, args) => {
      runs.push(`${file} ${args.join(' ')}`)
      if (file.endsWith('codex')) return { stdout: CODEX_MODELS, stderr: '' }
      if (file.endsWith('opencode')) return { stdout: OPENCODE_MODELS, stderr: '' }
      if (agyFails) throw new Error('network down')
      return { stdout: AGY_MODELS, stderr: '' }
    }
  })
  const agents = await catalogs.agents()
  assert.deepEqual(
    agents.map((a) => [a.id, a.available, a.path, a.resumable]),
    [
      ['claude', true, '/bin/claude', true],
      ['codex', true, '/bin/codex', true],
      ['agy', true, '/bin/agy', true],
      ['devin', false, null, false],
      ['opencode', true, '/bin/opencode', true]
    ]
  )
  assert.ok(agents[3].error?.includes('no está instalado'))
  assert.deepEqual(agents[3].efforts, [])
  assert.deepEqual(agents[4].efforts, [], 'opencode has no effort setting')

  const claude = await catalogs.list('claude')
  assert.equal(claude.source, 'builtin')
  assert.deepEqual(claude.models.map((m) => m.label), ['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.1', 'Haiku 4.5'])
  assert.equal(claude.models[0].id, 'claude-opus-5-5')

  const [a, b] = await Promise.all([catalogs.list('codex'), catalogs.list('codex')])
  assert.equal(a, b, 'concurrent asks share one run')
  await catalogs.list('codex')
  assert.equal(runs.filter((r) => r === '/bin/codex debug models').length, 1, 'cached')
  assert.equal(catalogs.cached('codex')?.length, 2)

  const broken = await catalogs.list('agy')
  assert.equal(broken.models.length, 0)
  assert.ok(broken.error?.includes('network down'))
  assert.equal(catalogs.cached('agy'), null)
  agyFails = false
  assert.equal((await catalogs.list('agy')).models.length, 3, 'a failure is retried')
  assert.equal((await catalogs.list('devin')).error, 'devin no está instalado')
  const opencode = await catalogs.list('opencode')
  assert.deepEqual([opencode.source, opencode.models.map((m) => m.id)], ['cli', ['opencode/big-pickle', 'gitlab/duo-chat', 'openrouter/anthropic/claude-x:beta']])
  assert.ok(runs.includes('/bin/opencode models --pure'), '--pure keeps the user\'s own plugins off stdout')
})

test('the group\'s other checkouts are --add-dir folders for Claude, next to the images folder, and nothing for the rest', () => {
  const base = { prompt: 'Q', system: 'SYS', model: null, effort: null, resume: null, dirs: ['/work/api', '/work/web'] }
  const claude = planTurn('claude', base)
  const at = claude.args.indexOf('--add-dir')
  assert.deepEqual(claude.args.slice(at, at + 4), ['--add-dir', '/work/api', '/work/web', '--append-system-prompt'])
  const both = planTurn('claude', { ...base, images: { dir: '/tmp/up/1', paths: ['/tmp/up/1/a.png'] } })
  assert.deepEqual(both.args.slice(both.args.indexOf('--add-dir'), both.args.indexOf('--add-dir') + 4), ['--add-dir', '/tmp/up/1', '/work/api', '/work/web'])
  assert.ok(!planTurn('claude', { ...base, dirs: [] }).args.includes('--add-dir'))
  for (const agent of ['codex', 'agy', 'devin', 'opencode'] as const) {
    assert.ok(!planTurn(agent, base).args.some((a) => a.includes('/work/')), `${agent}: no folder flags`)
  }
})

test('attached images reach each agent its own way: --add-dir, --image or only the prompt', () => {
  const base = { prompt: 'Q', system: 'SYS', model: null, effort: null, resume: null }
  const images = { dir: '/tmp/up/1', paths: ['/tmp/up/1/1-a.png', '/tmp/up/1/2-b.jpg'] }
  const claude = planTurn('claude', { ...base, images })
  const at = claude.args.indexOf('--add-dir')
  assert.deepEqual(claude.args.slice(at, at + 3), ['--add-dir', '/tmp/up/1', '--append-system-prompt'], 'a flag follows the folder')

  const codex = planTurn('codex', { ...base, images, model: 'gpt-6.2-sol' })
  assert.deepEqual(codex.args, ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '--image=/tmp/up/1/1-a.png', '--image=/tmp/up/1/2-b.jpg', '-m', 'gpt-6.2-sol', '-'])
  const codexResume = planTurn('codex', { ...base, images, resume: 't1' })
  assert.ok(codexResume.args.includes('--image=/tmp/up/1/1-a.png'), 'a resumed thread gets them too')
  assert.equal(codexResume.args.at(-1), '-')

  const agy = planTurn('agy', { ...base, images })
  assert.deepEqual(agy.args.slice(agy.args.indexOf('--add-dir'), agy.args.indexOf('--add-dir') + 2), ['--add-dir', '/tmp/up/1'])
  assert.deepEqual(agy.args.slice(-2), ['-p', ''])

  const devin = planTurn('devin', { ...base, images })
  assert.deepEqual(devin.args, ['-p', '--respect-workspace-trust', 'false', '--permission-mode', 'normal'])

  for (const agent of ['claude', 'codex', 'agy'] as const) {
    const none = planTurn(agent, { ...base, images: { dir: '/tmp/up/2', paths: [] } })
    assert.ok(!none.args.some((a) => a.includes('/tmp/up/2')), `${agent}: no images, no flags`)
  }
})

// ---------------------------------------------------------------------------------------------
// opencode

const OPENCODE_MODELS = [
  '[claude-mem] context injected',
  'opencode/big-pickle',
  'gitlab/duo-chat',
  'openrouter/anthropic/claude-x:beta',
  'opencode/big-pickle',
  '.odd/model',
  'no-slash',
  'with space/model x',
  ''
].join('\n')

const oc = (type: string, part: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, timestamp: 1, sessionID: 'ses_a', part: { id: 'prt_1', messageID: 'msg_1', sessionID: 'ses_a', ...part }, ...extra })
const OC_START = oc('step_start', { type: 'step-start' })
const OC_TEXT = (text: string) => oc('text', { type: 'text', text, time: { start: 1, end: 2 } })
const OC_TOOL = (tool: string, input: Record<string, unknown>) => oc('tool_use', { type: 'tool', tool, state: { status: 'completed', input, title: 't', output: 'o' } })
const OC_FINISH = (reason: string) => oc('step_finish', { type: 'step-finish', reason, tokens: { total: 3, input: 1, output: 2, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0 })

test('opencode is the fifth agent: in the list, no effort, keeps its session', () => {
  assert.deepEqual(AGENT_IDS, ['claude', 'codex', 'agy', 'devin', 'opencode'])
  assert.deepEqual(Object.keys(AGENTS), [...AGENT_IDS])
  assert.deepEqual(AGENTS.opencode, { id: 'opencode', label: 'opencode', bin: 'opencode', orcaAgent: 'opencode', efforts: [], resumable: true })
  assert.deepEqual(modelArgs('opencode', 'opencode/big-pickle', 'high', null), { model: 'opencode/big-pickle', effort: null, applied: null })
  assert.equal(agentStampLabel('opencode', null, null), 'opencode · Default')
})

test('opencode models: one provider/model per line, the CLI\'s own noise and odd lines dropped', () => {
  assert.deepEqual(
    parseOpencodeModels(OPENCODE_MODELS).map((m) => [m.id, m.label, m.efforts]),
    [
      ['opencode/big-pickle', 'opencode/big-pickle', []],
      ['gitlab/duo-chat', 'gitlab/duo-chat', []],
      ['openrouter/anthropic/claude-x:beta', 'openrouter/anthropic/claude-x:beta', []]
    ]
  )
  assert.deepEqual(parseOpencodeModels('[claude-mem] only noise\n'), [])
})

test('an opencode turn: plan agent, JSON events, the message on stdin, a read-only config in the environment', () => {
  const base = { prompt: 'Q', system: 'SYS', model: null, effort: null, resume: null }
  const first = planTurn('opencode', { ...base, model: 'opencode/big-pickle', effort: 'high' })
  assert.deepEqual(first.args, ['run', '--pure', '--agent', 'plan', '--format', 'json', '--model', 'opencode/big-pickle'])
  assert.equal(first.input, 'SYS\n\nQ', 'the first turn carries the instructions')
  assert.deepEqual(first.env, { OPENCODE_CONFIG_CONTENT: OPENCODE_READONLY_CONFIG })
  assert.deepEqual(planTurn('opencode', base).args, ['run', '--pure', '--agent', 'plan', '--format', 'json'], 'Default: no --model')

  const resumed = planTurn('opencode', { ...base, resume: 'ses_a' })
  assert.deepEqual(resumed.args, ['run', '--pure', '--agent', 'plan', '--format', 'json', '--session', 'ses_a'])
  assert.equal(resumed.input, 'Q')
  assert.deepEqual(resumed.env, first.env, 'a resumed session is just as read-only')
  for (const args of [first.args, resumed.args]) {
    assert.ok(!args.some((a) => /^--(auto|dangerously)|^(-c|--continue)$/.test(a)))
  }
  assert.ok(!('env' in planTurn('codex', base)), 'the other agents add nothing to the environment')
})

test('opencode attached images are passed with --file, on a new and a resumed session', () => {
  const base = { prompt: 'Q', system: 'SYS', model: null, effort: null, resume: null }
  const images = { dir: '/tmp/up/1', paths: ['/tmp/up/1/1-a.png', '/tmp/up/1/2-b.jpg'] }
  const files = ['--file=/tmp/up/1/1-a.png', '--file=/tmp/up/1/2-b.jpg']
  assert.deepEqual(planTurn('opencode', { ...base, images }).args, ['run', '--pure', '--agent', 'plan', '--format', 'json', ...files])
  assert.deepEqual(planTurn('opencode', { ...base, images, resume: 's' }).args.slice(-4), ['--session', 's', ...files])
  assert.deepEqual(planTurn('opencode', { ...base, images: { dir: '/tmp/up/2', paths: [] } }).args, ['run', '--pure', '--agent', 'plan', '--format', 'json'])
})

/** The documented opencode rule: patterns match the command text, the last matching rule wins. */
function bashRule(config: { permission: { bash: Record<string, string> } }, command: string): string {
  let verdict = 'ask'
  for (const [pattern, action] of Object.entries(config.permission.bash)) {
    const source = pattern.replace(/[.+?^$()|[\]\\{}]/g, '\\$&').replace(/\*/g, '.*')
    if (new RegExp(`^${source}$`).test(command)) verdict = action
  }
  return verdict
}

test('the opencode config denies edits, the web and every shell command but the two glab reads the prompt allows', () => {
  const config = JSON.parse(OPENCODE_READONLY_CONFIG)
  assert.deepEqual([config.permission.edit, config.permission.webfetch, config.permission.websearch], ['deny', 'deny', 'deny'])
  assert.equal(Object.keys(config.permission.bash)[0], '*', 'the catch-all comes first so the specific rules after it win')
  assert.equal(config.permission.bash['*'], 'deny')
  for (const ok of ['glab mr view 12 --repo gitlab.example.com/acme/web --comments', 'glab mr diff 12 --repo gitlab.example.com/acme/web']) {
    assert.equal(bashRule(config, ok), 'allow', ok)
  }
  for (const no of ['glab api projects/1', 'glab mr merge 12', 'glab mr note 12 -m x', 'git push', 'git diff --output=x.txt', 'rm -rf .', 'sh -c "glab mr view 1"']) {
    assert.equal(bashRule(config, no), 'deny', no)
  }
  // What the chat prompts tell the agent it may run is allowed, nothing else.
  assert.deepEqual(Object.entries(config.permission.bash).filter(([, action]) => action === 'allow').map(([pattern]) => pattern), ['glab mr view *', 'glab mr diff *'])
})

function drain(parser: { push(c: string): StreamEvent[]; end(): StreamEvent[] }, lines: string[]): StreamEvent[] {
  return feed(parser, lines)
}

test('opencode events become session, text in order, activity and one result at the stop', () => {
  setLang('en')
  const events = drain(createOpencodeParser(), [
    OC_START,
    OC_TEXT('Let me look.'),
    OC_TOOL('read', { filePath: '/repo/a.txt' }),
    OC_FINISH('tool-calls'),
    '[claude-mem] a stray line on stdout',
    OC_START,
    OC_TEXT('It adds '),
    OC_TEXT('a flag.'),
    OC_FINISH('stop')
  ])
  assert.deepEqual(events, [
    { kind: 'session', sessionId: 'ses_a' },
    { kind: 'delta', text: 'Let me look.' },
    { kind: 'activity', label: 'Reading a.txt' },
    { kind: 'delta', text: '\n\nIt adds ' },
    { kind: 'delta', text: '\n\na flag.' },
    { kind: 'result', text: '', isError: false, sessionId: 'ses_a' }
  ])
  // Events of another session (a subagent's) are not part of the answer, and its stop does not end the turn.
  const child = (type: string, part: Record<string, unknown>) => JSON.stringify({ type, timestamp: 1, sessionID: 'ses_child', part: { id: 'p', type: 'text', ...part } })
  assert.deepEqual(
    drain(createOpencodeParser(), [OC_START, child('text', { text: 'from the subagent' }), child('step_finish', { reason: 'stop' }), OC_TEXT('mine'), OC_FINISH('stop')]),
    [
      { kind: 'session', sessionId: 'ses_a' },
      { kind: 'delta', text: 'mine' },
      { kind: 'result', text: '', isError: false, sessionId: 'ses_a' }
    ]
  )
  // A step that asks for tools does not end the turn: no result yet, and none is invented at the end.
  const midTurn = createOpencodeParser()
  const out = [...midTurn.push([OC_START, OC_FINISH('tool-calls')].join('\n') + '\n')]
  assert.deepEqual(out, [{ kind: 'session', sessionId: 'ses_a' }])
})

test('opencode errors: an error event, a silent exit and a turn cut before its stop all end as an error', () => {
  setLang('en')
  const named = createOpencodeParser()
  const event = (error: unknown) => JSON.stringify({ type: 'error', timestamp: 1, sessionID: 'ses_a', error })
  assert.deepEqual(drain(named, [OC_START, event({ name: 'APIError', data: { message: 'quota exceeded' } })]), [
    { kind: 'session', sessionId: 'ses_a' },
    { kind: 'result', text: 'quota exceeded', isError: true, sessionId: 'ses_a' }
  ])
  assert.equal((drain(createOpencodeParser(), [event({ message: 'bad key' })]).at(-1) as { text: string }).text, 'bad key')
  assert.equal((drain(createOpencodeParser(), [event('plain text')]).at(-1) as { text: string }).text, 'plain text')
  assert.equal((drain(createOpencodeParser(), [event({ name: 'UnknownError' })]).at(-1) as { text: string }).text, 'UnknownError')
  assert.equal((drain(createOpencodeParser(), [event({})]).at(-1) as { text: string }).text, 'opencode ended with an error.')

  // Exit without any event, or with a step that wanted tools and never came back: not an answer.
  assert.deepEqual(drain(createOpencodeParser(), []), [{ kind: 'result', text: 'opencode ended without an answer.', isError: true, sessionId: null, soft: true }])
  assert.deepEqual(drain(createOpencodeParser(), [OC_START, OC_TEXT('half'), OC_FINISH('tool-calls')]).slice(-1), [
    { kind: 'result', text: 'opencode ended without an answer.', isError: true, sessionId: 'ses_a', soft: true }
  ])
  // An error that came before a stop does not spoil the answer that followed it.
  assert.deepEqual(drain(createOpencodeParser(), [event({ message: 'tool failed' }), OC_TEXT('ok'), OC_FINISH('stop')]).slice(-1), [{ kind: 'result', text: '', isError: false, sessionId: 'ses_a' }])
  setLang('es')
  assert.equal((drain(createOpencodeParser(), []).at(-1) as { text: string }).text, 'opencode terminó sin dar una respuesta.')
  setLang('en')
})

test('opencode tool calls are labelled like the other agents\' (read, glob, grep, list, bash, webfetch)', () => {
  setLang('en')
  assert.equal(activityLabel('read', { filePath: '/repo/src/a.ts' }), 'Reading a.ts')
  assert.equal(activityLabel('read', { filePath: 'C:\\repo\\src\\a.ts' }), 'Reading a.ts')
  assert.equal(activityLabel('read', {}), 'Reading file')
  assert.equal(activityLabel('glob', { pattern: '**/*.ts' }), 'Finding files **/*.ts')
  assert.equal(activityLabel('grep', { pattern: 'TODO' }), 'Searching “TODO”')
  assert.equal(activityLabel('list', { path: '/repo' }), 'Exploring files')
  assert.equal(activityLabel('bash', { command: 'glab mr view 1 --repo gitlab.example.com/acme/web' }), 'Running glab mr view 1 --repo gitlab.example.com/acme/web')
  assert.equal(activityLabel('webfetch', { url: 'https://gitlab.example.com/acme/web' }), 'Looking up https://gitlab.example.com/acme/web')
  assert.equal(activityLabel('task', { description: 'check tests' }), 'Subagent: check tests')
  assert.equal(activityLabel('memory_search', {}), 'Using memory_search')
  assert.equal(activityLabel('Read', { file_path: '/repo/b.ts' }), 'Reading b.ts', 'Claude\'s own names are untouched')
  setLang('es')
  assert.equal(activityLabel('read', { filePath: '/repo/a.txt' }), 'Leyendo a.txt')
  setLang('en')
})

test('every place that lists the agents lists all of them: picker prefs, tint, mark, README, hints, image prompts, settings', async () => {
  const read = (file: string) => readFile(path.join(process.cwd(), file), 'utf8')
  for (const id of AGENT_IDS) {
    assert.equal(sanitizePrefs({ agent: id }).agent, id, `${id} survives stored prefs`)
    assert.ok((await read('src/ui/styles.ts')).includes(`.ag-${id} {`), `${id} has a tint`)
    assert.ok((await read('src/ui/agentBar.ts')).includes(`case '${id}':`), `${id} has a mark`)
    assert.ok((await read('README.md')).includes(AGENTS[id].label), `${id} is in the README`)
    for (const lang of ['en', 'es'] as const) assert.ok(MESSAGES[lang]['ag.noneTitle'].includes(AGENTS[id].bin), `${id} is in the "none found" hint (${lang})`)
    assert.ok(uploadParts([], { dir: 'd', paths: ['d/1-a.png'], names: ['a.png'] }, id).join('\n').includes('d/1-a.png'), `${id} knows how to see images`)
  }
  const manifest = JSON.parse(await read('orca-plugin.json')) as { contributes: { settings: { key: string; enum?: string[] }[] } }
  const launch = manifest.contributes.settings.find((setting) => setting.key === 'launchAgent')
  assert.ok(launch?.enum?.includes(AGENTS.opencode.orcaAgent), 'opencode can be the agent launched in a workspace')
  const keys = manifest.contributes.settings.map((setting) => setting.key)
  for (const key of ['claudePath', 'codexPath', 'opencodePath']) assert.ok(keys.includes(key), key)
})
