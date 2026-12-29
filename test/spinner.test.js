import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import {
  CLEAR_LINE,
  SPINNER_FRAMES,
  createSpinner,
  truncateStatusText
} from '../index.js'

function createMockStream ({ isTTY = true, columns = 80 } = {}) {
  const chunks = []
  return {
    isTTY,
    columns,
    chunks,
    write (str) {
      chunks.push(str)
      return true
    }
  }
}

describe('Braille dots stderr spinner & Symbol.dispose cleanup', () => {
  it('truncates status lines to fit terminal width without wrapping', () => {
    assert.equal(truncateStatusText('short line', 80), 'short line')
    const long = 'a'.repeat(100)
    const truncated = truncateStatusText(long, 40)
    // columns(40) - 3 = 37 max characters
    assert.equal(truncated.length, 37)
    assert.ok(truncated.endsWith('…'))

    // Minimum 20-char floor on ultra-narrow columns
    const tiny = truncateStatusText(long, 10)
    assert.equal(tiny.length, 20)
  })

  it('cycles through all 10 Braille frames and clears via Symbol.dispose', async () => {
    const stream = createMockStream({ isTTY: true, columns: 50 })
    const sigBus = new EventEmitter()

    {
      using spinner = createSpinner({
        stream,
        ci: false,
        intervalMs: 0,
        signalTarget: sigBus,
        exitOnSigint: false
      })

      assert.equal(spinner.enabled, true)
      assert.equal(spinner.active, false)

      for (let i = 0; i < SPINNER_FRAMES.length + 1; i++) {
        if (i === 0) {
          spinner.update('syncing corpus: 1,420,000 packages (14.8 MB) with extra tail text')
        } else {
          spinner.tick()
        }
      }

      assert.equal(spinner.active, true)
      assert.ok(spinner.text.includes('1,420,000'))

      // Verify all 10 Braille frames appeared in sequence and wrapped back to frame 0
      for (let i = 0; i < SPINNER_FRAMES.length; i++) {
        assert.ok(stream.chunks[i].startsWith(`${CLEAR_LINE}${SPINNER_FRAMES[i]} `))
        // Truncated to 50 - 3 = 47 chars + 2 ('⠋ ') + CLEAR_LINE.length
        const visible = stream.chunks[i].slice(CLEAR_LINE.length)
        assert.ok(visible.length <= 49)
      }
      assert.ok(stream.chunks[SPINNER_FRAMES.length].startsWith(`${CLEAR_LINE}${SPINNER_FRAMES[0]} `))
    }

    // Exiting the `using` block automatically invoked [Symbol.dispose] -> CLEAR_LINE
    assert.equal(stream.chunks.at(-1), CLEAR_LINE)
    assert.equal(sigBus.listenerCount('SIGINT'), 0)
  })

  it('animates via setInterval timer and cleans up on SIGINT', async () => {
    const stream = createMockStream({ isTTY: true, columns: 80 })
    const sigBus = new EventEmitter()

    const spinner = createSpinner({
      stream,
      ci: false,
      intervalMs: 15,
      text: 'probing mq1883...',
      signalTarget: sigBus,
      exitOnSigint: false
    })

    await new Promise(resolve => setTimeout(resolve, 45))
    assert.ok(stream.chunks.length >= 2)

    sigBus.emit('SIGINT')
    assert.equal(spinner.active, false)
    assert.equal(stream.chunks.at(-1), CLEAR_LINE)

    // Calling stop() again is idempotent (no duplicate CLEAR_LINE)
    const countAfterSigint = stream.chunks.length
    spinner.stop()
    assert.equal(stream.chunks.length, countAfterSigint)
  })

  it('emits zero ANSI escape codes when non-TTY, CI=true, or --quiet is set', () => {
    for (const cfg of [
      { isTTY: false, quiet: false, ci: false },
      { isTTY: true, quiet: true, ci: false },
      { isTTY: true, quiet: false, ci: true }
    ]) {
      const stream = createMockStream({ isTTY: cfg.isTTY })
      using spinner = createSpinner({
        stream,
        quiet: cfg.quiet,
        ci: cfg.ci,
        intervalMs: 10
      })
      assert.equal(spinner.enabled, false)
      spinner.update('scanning candidates...')
      spinner.tick()
      spinner.stop()
      assert.deepEqual(stream.chunks, [])
    }
  })
})
