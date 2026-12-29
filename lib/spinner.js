export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
export const DEFAULT_SPINNER_INTERVAL_MS = 80
export const CLEAR_LINE = '\r\x1b[2K'

export function truncateStatusText (text, columns = 80) {
  const clean = String(text ?? '').replace(/[\r\n]+/g, ' ').trim()
  const maxLen = Math.max(20, (Number(columns) || 80) - 3)
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

export function createSpinner (options = {}) {
  const stream = options.stream ?? process.stderr
  const quiet = Boolean(options.quiet)
  const ci = options.ci !== undefined ? Boolean(options.ci) : process.env.CI === 'true'
  const intervalMs = options.intervalMs ?? DEFAULT_SPINNER_INTERVAL_MS
  const signalTarget = options.signalTarget ?? process
  const exitOnSigint = options.exitOnSigint ?? (signalTarget === process)

  const enabled =
    !quiet &&
    !ci &&
    Boolean(stream?.isTTY) &&
    typeof stream?.write === 'function'

  let frameIndex = 0
  let currentText = ''
  let timer = null
  let active = false
  let stopped = false
  let sigintAttached = false

  function render () {
    if (!enabled || stopped) return
    const truncated = truncateStatusText(currentText, stream.columns)
    const frame = SPINNER_FRAMES[frameIndex]
    active = true
    stream.write(`${CLEAR_LINE}${frame} ${truncated}`)
  }

  function onSigint () {
    stop()
    if (exitOnSigint && typeof process.exit === 'function') {
      process.exit(130)
    }
  }

  function attachSigint () {
    if (!enabled || sigintAttached || !signalTarget || typeof signalTarget.on !== 'function') {
      return
    }
    signalTarget.on('SIGINT', onSigint)
    sigintAttached = true
  }

  function detachSigint () {
    if (!sigintAttached || !signalTarget) return
    if (typeof signalTarget.off === 'function') {
      signalTarget.off('SIGINT', onSigint)
    } else if (typeof signalTarget.removeListener === 'function') {
      signalTarget.removeListener('SIGINT', onSigint)
    }
    sigintAttached = false
  }

  function update (text) {
    currentText = String(text ?? '')
    if (!enabled) return
    if (stopped) {
      stopped = false
    }
    attachSigint()
    render()
    if (timer === null && intervalMs > 0) {
      timer = setInterval(() => {
        frameIndex = (frameIndex + 1) % SPINNER_FRAMES.length
        render()
      }, intervalMs)
      timer.unref?.()
    }
  }

  function stop () {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    detachSigint()
    if (enabled && active) {
      stream.write(CLEAR_LINE)
      active = false
    }
    stopped = true
  }

  if (options.text !== undefined) {
    update(options.text)
  }

  return {
    get enabled () {
      return enabled
    },
    get active () {
      return active
    },
    get text () {
      return currentText
    },
    tick () {
      if (!enabled || stopped) return
      frameIndex = (frameIndex + 1) % SPINNER_FRAMES.length
      render()
    },
    update,
    stop,
    [Symbol.dispose]: stop
  }
}
