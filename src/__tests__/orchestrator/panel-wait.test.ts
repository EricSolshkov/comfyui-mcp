import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { waitForPrompts } from "../../orchestrator/panel-wait.js";

// Fixtures omit unused prompt maps, graph metadata and queue tuple fields.
type WaitOptions = NonNullable<Parameters<typeof waitForPrompts>[1]>;
interface FakeOptions {
  signal?: AbortSignal;
  queue?: (signal: AbortSignal) => Promise<unknown>;
  history?: (id: string, options: {signal: AbortSignal}) => Promise<unknown>;
  generation?: () => number;
  subscribe?: (cb: () => void) => () => void;
  delay?: () => Promise<void>;
}
const args = {prompt_ids: ['job-1']}
const success = {status: {status_str: 'success'}}
const empty = {queue_running: [], queue_pending: []}
function fake(overrides: FakeOptions = {}): WaitOptions {
  return {
    queue: async () => empty,
    history: async (id: string) => ({[id]: success}),
    generation: () => 1,
    subscribe: () => () => {},
    ...overrides,
  } as unknown as WaitOptions;
}

test('refuses an invalid batch before reading the queue or constructing a history URL', async () => {
  let reads = 0
  const deps = fake({queue: async () => { reads++; return empty }})
  for (const ids of [[], Array(101).fill('x'), Array(1), 'hello', null, ...[
    '', ' ', 'x\n', '..', '../x', 'a\\b', 'x?x', 'x#x', '%2f', 'a'.repeat(129), 1, {},
  ].map(bad => ['ok', bad])]) {
    await assert.rejects(waitForPrompts({prompt_ids: ids}, deps), /prompt_ids/)
  }
  for (const timeout_s of [null, 0, -1, 1.5, '1', 241, NaN]) {
    await assert.rejects(waitForPrompts({...args, timeout_s}, deps), /timeout_s/)
  }
  await assert.rejects(waitForPrompts({...args, unexpected: true}, deps), /Expected/)
  assert.equal(reads, 0)
})

test('one queue snapshot per round, exact history only, deduplicated jobs in caller order', async () => {
  const ids = Array.from({length: 100}, (_, i) => `job_${i}`)
  const calls: [number, string][] = []
  let polls = 0
  let active = 0
  let peak = 0
  const report = await waitForPrompts({prompt_ids: [...ids.slice(0, 99), ids[0]], timeout_s: 240}, fake({
    queue: async () => ++polls === 1 ? {
      queue_running: [[0, ids[1]]], queue_pending: ids.slice(2).map(id => [1, id]),
    } : empty,
    history: async id => {
      calls.push([polls, id])
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      return {unrelated: {status: {status_str: 'error'}}, [id]: success}
    },
    delay: async () => {},
  }))
  assert.equal(polls, 2)
  assert.equal(peak, 4)
  assert.deepEqual(calls.filter(([round]) => round === 1), [[1, ids[0]]])
  assert.equal(calls.length, 99)
  assert.deepEqual(report, {
    jobs: ids.slice(0, 99).map(prompt_id => ({prompt_id, state: 'success'})),
    all_terminal: true, timed_out: false,
  })
})

test('only terminal state and bounded error identifiers cross the tool boundary', async () => {
  const details = {node_id: 5, node_type: 'private', exception_type: 'ValueError',
    exception_message: 'private', current_inputs: {image: 'private'}, traceback: ['private']}
  const data = {
    a: {status: {completed: true}, outputs: {'5': {images: [{filename: 'private'}], text: 'private'}}},
    b: {status: {messages: [['execution_error', details]]}},
    c: {status: {status_str: 'error', messages: [['execution_interrupted', {}]]}},
    d: {status: {status_str: 'error'}},
  }
  const report = await waitForPrompts({prompt_ids: Object.keys(data)}, fake({history: async () => data}))
  assert.deepEqual(report, {jobs: [
    {prompt_id: 'a', state: 'success'},
    {prompt_id: 'b', state: 'error', error: 'ValueError (node 5)'},
    {prompt_id: 'c', state: 'interrupted'},
    {prompt_id: 'd', state: 'error', error: 'Execution failed'},
  ], all_terminal: true, timed_out: false})
  assert.doesNotMatch(JSON.stringify(report), /private/)
})

test('default deadline covers an unresponsive read, preserves other jobs and ignores late results', async t => {
  vi.useFakeTimers({toFake: ['setTimeout']})
  t.onTestFinished(() => { vi.useRealTimers() })
  const stuck = Promise.withResolvers()
  const started = Promise.withResolvers()
  let active!: AbortSignal
  const waiting = waitForPrompts({prompt_ids: ['a', 'b', 'c', 'd', 'e']}, fake({
    queue: async signal => {
      active = signal
      return {queue_pending: [[0, 'b']], queue_running: [[1, 'c']]}
    },
    history: async (id, {signal}) => {
      if (id === 'a') return {a: success}
      if (id === 'd') return {unrelated: success}
      started.resolve(signal)
      return stuck.promise
    },
  }))
  assert.equal(await started.promise, active)
  vi.advanceTimersByTime(29999)
  assert.equal(active.aborted, false)
  vi.advanceTimersByTime(1)
  const result = await waiting
  assert.equal(active.aborted, true)
  stuck.resolve({e: success})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(result.jobs.map(job => job.state), ['success', 'pending', 'running', 'unknown', 'unknown'])
  assert.equal(result.timed_out, true)
  assert.equal(result.all_terminal, false)
})

test('caller cancellation interrupts an uncooperative queue without affecting another wait', async () => {
  const cancel = new AbortController()
  const stalled = Promise.withResolvers()
  let queueSignal!: AbortSignal
  const a = waitForPrompts(args, fake({signal: cancel.signal, queue: signal => {
    queueSignal = signal
    return stalled.promise
  }}))
  const b = waitForPrompts(args, fake())
  cancel.abort()
  await assert.rejects(a, {name: 'AbortError'})
  assert.equal(queueSignal.aborted, true)
  assert.equal((await b).all_terminal, true)
  await assert.rejects(waitForPrompts(args, fake({signal: cancel.signal})), {name: 'AbortError'})
})

test('generation checks and subscription prevent returning results across a retarget', async () => {
  let generation = 1
  await assert.rejects(waitForPrompts(args, fake({
    generation: () => generation,
    history: async id => { generation += 2; return {[id]: success} },
  })), /target changed/)
  let notify: (() => void) | null = null
  const waiting = waitForPrompts(args, fake({
    queue: () => new Promise(() => {}),
    subscribe: fn => { notify = fn; return () => { notify = null } },
  }))
  notify!()
  await assert.rejects(waiting, /target changed/)
  assert.equal(notify, null)
})

test('retries transient read failures, without treating persistent failures as completion', async () => {
  let attempts = 0
  const delay = async () => {}
  const offline = async () => { throw new Error('sensitive response') }
  const transient = await waitForPrompts(args, fake({delay, queue: async () => ++attempts === 1 ? offline() : empty}))
  assert.equal(transient.all_terminal, true)
  await assert.rejects(waitForPrompts(args, fake({delay, queue: offline})), /could not read the ComfyUI queue/i)
  let reads = 0
  const many = {prompt_ids: Array.from({length: 100}, (_, i) => String(i))}
  await assert.rejects(waitForPrompts(many, fake({
    delay, history: async () => { reads++; return offline() },
  })), /could not read ComfyUI history/i)
  assert.equal(reads, 12)
})
