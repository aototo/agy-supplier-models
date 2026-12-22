import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCcpaHybridServer, DEFAULT_HYBRID_CONFIG_PATH, DEFAULT_HYBRID_PORT, loadHybridConfig } from './ccpa_hybrid_server.mjs'

export const PLUGIN_DATA_DIR = join(
  homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-supplier-models',
)
export const DEFAULT_PID_FILE = join(PLUGIN_DATA_DIR, 'hybrid-daemon.pid')
export const DEFAULT_LOG_FILE = join(PLUGIN_DATA_DIR, 'hybrid-daemon.log')
export const LAUNCH_AGENT_LABEL = 'com.agy.supplier-hybrid-proxy'
export const LAUNCH_AGENT_PLIST = join(homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`)
export const SYSTEMD_SERVICE_NAME = 'agy-supplier-hybrid-proxy.service'
export const SYSTEMD_SERVICE_PATH = join(homedir(), '.config', 'systemd', 'user', SYSTEMD_SERVICE_NAME)
export const DEFAULT_ZSHRC_PATH = join(homedir(), '.zshrc')
export const DEFAULT_BASHRC_PATH = join(homedir(), '.bashrc')

const ZSHRC_BEGIN = '# >>> agy-supplier-models hybrid gateway >>>'
const ZSHRC_END = '# <<< agy-supplier-models hybrid gateway <<<'
export const SHELL_MARKER_START = '# agy-supplier-models-hybrid-start'
export const SHELL_MARKER_END = '# agy-supplier-models-hybrid-end'

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const LEGACY_MANAGED_BLOCK_RE = new RegExp(
  `${escapeRegex(ZSHRC_BEGIN)}[\\s\\S]*?${escapeRegex(ZSHRC_END)}\\r?\\n?`,
  'g',
)
const NEW_MANAGED_BLOCK_RE = new RegExp(
  `${escapeRegex(SHELL_MARKER_START)}[\\s\\S]*?${escapeRegex(SHELL_MARKER_END)}\\r?\\n?`,
  'g',
)

function stripManagedShellBlocks(content) {
  return String(content || '')
    .replace(LEGACY_MANAGED_BLOCK_RE, '')
    .replace(NEW_MANAGED_BLOCK_RE, '')
    .replace(/\n{3,}/g, '\n\n')
}

function hasManagedShellMarkers(content) {
  const raw = String(content || '')
  return (raw.includes(SHELL_MARKER_START) && raw.includes(SHELL_MARKER_END))
    || (raw.includes(ZSHRC_BEGIN) && raw.includes(ZSHRC_END))
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function normalizeLsBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `http://${trimmed}`
}

function sleep(ms) {
  return new Promise(resolveSleep => {
    setTimeout(resolveSleep, ms)
  })
}

function needsElectronRunAsNode(nodePath = process.execPath) {
  if (Boolean(process.versions?.electron) && nodePath === process.execPath) return true
  return /(?:^|[/\\])(?:antigravity(?:\s+helper.*)?|electron(?:\s+helper.*)?)(?:\.exe)?$/i.test(String(nodePath || '').trim())
}

export function resolveDaemonNodePath({
  nodePath = process.execPath,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = existsSync,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (!needsElectronRunAsNode(nodePath)) return nodePath
  const sep = platform === 'win32' ? ';' : ':'
  const binName = platform === 'win32' ? 'node.exe' : 'node'
  const seen = new Set()
  const dirs = String(env?.PATH || '').split(sep).map(s => s.trim()).filter(Boolean)
  for (const dir of dirs) {
    const candidate = join(dir, binName)
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (!existsSyncImpl(candidate)) continue
    try {
      const ver = String(execFileSyncImpl(candidate, ['-v'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        timeout: 2000,
      }) || '').trim()
      const major = Number(ver.replace(/^v/i, '').split('.')[0])
      if (Number.isInteger(major) && major >= 20) {
        return candidate
      }
    } catch {}
  }
  return nodePath
}

export function probeHybridServer(port = DEFAULT_HYBRID_PORT, { host = '127.0.0.1', timeoutMs = 1200 } = {}) {
  return new Promise(resolveProbe => {
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      resolveProbe(result)
    }
    const req = http.request(
      {
        hostname: host,
        port: Number(port) || DEFAULT_HYBRID_PORT,
        path: '/__supplier_hybrid_status',
        method: 'GET',
        timeout: timeoutMs,
      },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish({ alive: false, status: null })
            return
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            finish({ alive: true, status: parsed })
          } catch {
            finish({ alive: false, status: null })
          }
        })
        res.on('error', () => finish({ alive: false, status: null }))
      },
    )
    req.once('timeout', () => {
      req.destroy()
      finish({ alive: false, status: null })
    })
    req.once('error', () => finish({ alive: false, status: null }))
    req.end()
  })
}

export function readHybridAutoBootstrap(configPath = process.env.AGY_SUPPLIER_HYBRID_CONFIG || DEFAULT_HYBRID_CONFIG_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    if (parsed && typeof parsed === 'object' && typeof parsed.autoBootstrap === 'boolean') {
      return parsed.autoBootstrap
    }
  } catch {}
  return true
}

export function writeHybridAutoBootstrap(autoBootstrap, configPath = process.env.AGY_SUPPLIER_HYBRID_CONFIG || DEFAULT_HYBRID_CONFIG_PATH) {
  let existing = {}
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed
    }
  } catch {}
  const next = { ...existing, autoBootstrap: Boolean(autoBootstrap) }
  mkdirSync(dirname(configPath), { recursive: true })
  const payload = JSON.stringify(next, null, 2)
  const tmp = `${configPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
  let renamed = false
  try {
    writeFileSync(tmp, payload, 'utf8')
    try {
      renameSync(tmp, configPath)
      renamed = true
    } catch {}
    if (!renamed) {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(configPath, payload, 'utf8')
    }
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(configPath, payload, 'utf8')
  }
  return next
}

export function generateLaunchAgentPlist({
  port = DEFAULT_HYBRID_PORT,
  nodePath = process.execPath,
  scriptPath = fileURLToPath(import.meta.url),
  logPath = DEFAULT_LOG_FILE,
  label = LAUNCH_AGENT_LABEL,
} = {}) {
  const pathEnv = process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  const electronRunAsNode = needsElectronRunAsNode(nodePath)
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(nodePath)}</string>`,
    `    <string>${xmlEscape(scriptPath)}</string>`,
    '    <string>run</string>',
    '    <string>--port</string>',
    `    <string>${xmlEscape(String(port))}</string>`,
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(logPath)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>',
    `    <string>${xmlEscape(homedir())}</string>`,
    '    <key>PATH</key>',
    `    <string>${xmlEscape(pathEnv)}</string>`,
    ...(electronRunAsNode ? [
      '    <key>ELECTRON_RUN_AS_NODE</key>',
      '    <string>1</string>',
    ] : []),
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

export function getLaunchdStatus({
  plistPath = LAUNCH_AGENT_PLIST,
  label = LAUNCH_AGENT_LABEL,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (platform !== 'darwin') {
    return { supported: false, installed: false, loaded: false, plistPath, label }
  }
  const installed = existsSync(plistPath)
  let loaded = false
  try {
    execFileSyncImpl('launchctl', ['list', label], { stdio: 'ignore' })
    loaded = true
  } catch {
    loaded = false
  }
  return { supported: true, installed, loaded, plistPath, label }
}

function launchctlBootout(plistPath, execFileSyncImpl = execFileSync) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null) {
    try {
      execFileSyncImpl('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' })
      return
    } catch {}
  }
  try {
    execFileSyncImpl('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' })
  } catch {}
}

function launchctlBootstrap(plistPath, execFileSyncImpl = execFileSync) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null) {
    try {
      execFileSyncImpl('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'pipe' })
      return
    } catch {}
  }
  execFileSyncImpl('launchctl', ['load', '-w', plistPath], { stdio: 'pipe' })
}

export function installLaunchAgent({
  port = DEFAULT_HYBRID_PORT,
  nodePath = resolveDaemonNodePath(),
  scriptPath = fileURLToPath(import.meta.url),
  plistPath = LAUNCH_AGENT_PLIST,
  logPath = DEFAULT_LOG_FILE,
  label = LAUNCH_AGENT_LABEL,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (platform !== 'darwin') {
    return {
      ok: false,
      supported: false,
      installed: false,
      loaded: false,
      plistPath,
      label,
      error: 'LaunchAgent is only supported on macOS',
    }
  }
  try {
    mkdirSync(dirname(plistPath), { recursive: true })
    mkdirSync(dirname(logPath), { recursive: true })
    const xml = generateLaunchAgentPlist({ port, nodePath, scriptPath, logPath, label })
    writeFileSync(plistPath, xml, 'utf8')
    launchctlBootout(plistPath, execFileSyncImpl)
    launchctlBootstrap(plistPath, execFileSyncImpl)
    const status = getLaunchdStatus({ plistPath, label, platform, execFileSyncImpl })
    return {
      ok: true,
      ...status,
      logPath,
      port: Number(port) || DEFAULT_HYBRID_PORT,
    }
  } catch (err) {
    const status = getLaunchdStatus({ plistPath, label, platform, execFileSyncImpl })
    return {
      ok: false,
      ...status,
      logPath,
      port: Number(port) || DEFAULT_HYBRID_PORT,
      error: String(err?.message || err),
    }
  }
}

export function uninstallLaunchAgent({
  plistPath = LAUNCH_AGENT_PLIST,
  label = LAUNCH_AGENT_LABEL,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (platform !== 'darwin') {
    return {
      ok: false,
      supported: false,
      installed: false,
      loaded: false,
      plistPath,
      label,
      error: 'LaunchAgent is only supported on macOS',
    }
  }
  if (existsSync(plistPath)) {
    launchctlBootout(plistPath, execFileSyncImpl)
    try { unlinkSync(plistPath) } catch {}
  }
  const status = getLaunchdStatus({ plistPath, label, platform, execFileSyncImpl })
  return { ok: true, ...status }
}

function systemdQuote(value) {
  return `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function generateSystemdUnit({
  port = DEFAULT_HYBRID_PORT,
  nodePath = process.execPath,
  scriptPath = fileURLToPath(import.meta.url),
  logPath = DEFAULT_LOG_FILE,
  home = homedir(),
} = {}) {
  const pathEnv = process.env.PATH || '/usr/local/bin:/usr/bin:/bin'
  const electronRunAsNode = needsElectronRunAsNode(nodePath)
  return [
    '[Unit]',
    'Description=Antigravity Supplier Models Native Hybrid Gateway',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${systemdQuote(nodePath)} ${systemdQuote(scriptPath)} run --port ${Number(port) || DEFAULT_HYBRID_PORT}`,
    'Restart=always',
    'RestartSec=2',
    `StandardOutput=append:${logPath}`,
    `StandardError=append:${logPath}`,
    `Environment=HOME=${home}`,
    `Environment=PATH=${pathEnv}`,
    ...(electronRunAsNode ? ['Environment=ELECTRON_RUN_AS_NODE=1'] : []),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

export function getSystemdStatus({
  unitPath = SYSTEMD_SERVICE_PATH,
  serviceName = SYSTEMD_SERVICE_NAME,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (platform !== 'linux') {
    return { supported: false, installed: false, loaded: false, active: false, unitPath, serviceName }
  }
  const installed = existsSync(unitPath)
  let supported = true
  let active = false
  try {
    const out = String(execFileSyncImpl('systemctl', ['--user', 'is-active', serviceName], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    }) || '').trim()
    active = out === 'active'
  } catch (err) {
    if (err?.code === 'ENOENT') {
      supported = false
    } else {
      const stderr = String(err?.stderr || err?.message || '')
      if (/Failed to connect to bus|System has not been booted with systemd/i.test(stderr)) {
        supported = false
      }
    }
  }
  return { supported, installed, loaded: active, active, unitPath, serviceName }
}

export function installSystemdService({
  port = DEFAULT_HYBRID_PORT,
  nodePath = resolveDaemonNodePath(),
  scriptPath = fileURLToPath(import.meta.url),
  unitPath = SYSTEMD_SERVICE_PATH,
  logPath = DEFAULT_LOG_FILE,
  serviceName = SYSTEMD_SERVICE_NAME,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (platform !== 'linux') {
    return {
      ok: false,
      supported: false,
      installed: false,
      loaded: false,
      active: false,
      unitPath,
      serviceName,
      error: 'systemd user service is only supported on Linux',
    }
  }
  try {
    mkdirSync(dirname(unitPath), { recursive: true })
    mkdirSync(dirname(logPath), { recursive: true })
    const unit = generateSystemdUnit({ port, nodePath, scriptPath, logPath })
    writeFileSync(unitPath, unit, 'utf8')
    execFileSyncImpl('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' })
    execFileSyncImpl('systemctl', ['--user', 'enable', '--now', serviceName], { stdio: 'pipe' })
    const status = getSystemdStatus({ unitPath, serviceName, platform, execFileSyncImpl })
    return {
      ok: true,
      ...status,
      logPath,
      port: Number(port) || DEFAULT_HYBRID_PORT,
    }
  } catch (err) {
    const status = getSystemdStatus({ unitPath, serviceName, platform, execFileSyncImpl })
    return {
      ok: false,
      ...status,
      logPath,
      port: Number(port) || DEFAULT_HYBRID_PORT,
      error: String(err?.message || err),
    }
  }
}

export function uninstallSystemdService({
  unitPath = SYSTEMD_SERVICE_PATH,
  serviceName = SYSTEMD_SERVICE_NAME,
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (platform !== 'linux') {
    return {
      ok: false,
      supported: false,
      installed: false,
      loaded: false,
      active: false,
      unitPath,
      serviceName,
      error: 'systemd user service is only supported on Linux',
    }
  }
  try {
    execFileSyncImpl('systemctl', ['--user', 'disable', '--now', serviceName], { stdio: 'ignore' })
  } catch {}
  if (existsSync(unitPath)) {
    try { unlinkSync(unitPath) } catch {}
  }
  try {
    execFileSyncImpl('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' })
  } catch {}
  const status = getSystemdStatus({ unitPath, serviceName, platform, execFileSyncImpl })
  return { ok: true, ...status }
}

function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export function spawnDetachedHybridDaemon({
  port = DEFAULT_HYBRID_PORT,
  host = '127.0.0.1',
  nodePath = resolveDaemonNodePath(),
  scriptPath = fileURLToPath(import.meta.url),
  logPath = DEFAULT_LOG_FILE,
  pidFile = DEFAULT_PID_FILE,
  spawnImpl = spawn,
} = {}) {
  let logFd = null
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    mkdirSync(dirname(pidFile), { recursive: true })
    logFd = openSync(logPath, 'a')
    const childEnv = needsElectronRunAsNode(nodePath)
      ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      : process.env
    const child = spawnImpl(
      nodePath,
      [scriptPath, 'run', '--port', String(Number(port) || DEFAULT_HYBRID_PORT), '--host', host, '--pid-file', pidFile],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: childEnv,
      },
    )
    child.unref?.()
    return {
      ok: Boolean(child?.pid),
      pid: child?.pid || 0,
      port: Number(port) || DEFAULT_HYBRID_PORT,
      logPath,
      pidFile,
      mode: 'detached',
    }
  } catch (err) {
    return {
      ok: false,
      pid: 0,
      port: Number(port) || DEFAULT_HYBRID_PORT,
      logPath,
      pidFile,
      mode: 'detached',
      error: String(err?.message || err),
    }
  } finally {
    if (logFd !== null) {
      try { closeSync(logFd) } catch {}
    }
  }
}

export function stopDetachedHybridDaemon({ pidFile = DEFAULT_PID_FILE } = {}) {
  try {
    if (!existsSync(pidFile)) return { ok: true, stopped: false, pid: 0 }
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    if (!Number.isInteger(pid) || pid <= 0) {
      try { unlinkSync(pidFile) } catch {}
      return { ok: true, stopped: false, pid: 0 }
    }
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGTERM') } catch {}
    }
    try { unlinkSync(pidFile) } catch {}
    return { ok: true, stopped: true, pid }
  } catch (err) {
    return { ok: false, stopped: false, pid: 0, error: String(err?.message || err) }
  }
}

export function getBackgroundDaemonStatus({
  platform = process.platform,
  plistPath = LAUNCH_AGENT_PLIST,
  label = LAUNCH_AGENT_LABEL,
  unitPath = SYSTEMD_SERVICE_PATH,
  serviceName = SYSTEMD_SERVICE_NAME,
  pidFile = DEFAULT_PID_FILE,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (platform === 'darwin') {
    const st = getLaunchdStatus({ plistPath, label, platform, execFileSyncImpl })
    return { kind: 'launchd', ...st }
  }
  if (platform === 'linux') {
    const st = getSystemdStatus({ unitPath, serviceName, platform, execFileSyncImpl })
    if (st.supported) return { kind: 'systemd', ...st }
  }
  let pid = 0
  let alive = false
  try {
    if (existsSync(pidFile)) {
      pid = Number(readFileSync(pidFile, 'utf8').trim()) || 0
      alive = isPidAlive(pid)
    }
  } catch {}
  return {
    kind: 'detached',
    supported: true,
    installed: false,
    loaded: alive,
    pid,
    pidFile,
  }
}

async function waitForHybridAlive(port, { host = '127.0.0.1', probeImpl = probeHybridServer, waitMs = 2500 } = {}) {
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0)
  let probe = await probeImpl(port, { host })
  while (!probe?.alive && Date.now() < deadline) {
    await sleep(150)
    probe = await probeImpl(port, { host })
  }
  return probe || { alive: false, status: null }
}

export async function ensureBackgroundDaemonInstalled({
  port = DEFAULT_HYBRID_PORT,
  host = '127.0.0.1',
  platform = process.platform,
  probeImpl = probeHybridServer,
  installLaunchAgentImpl = installLaunchAgent,
  installSystemdImpl = installSystemdService,
  spawnDetachedImpl = spawnDetachedHybridDaemon,
  waitMs = 2500,
} = {}) {
  const targetPort = Number(port) || DEFAULT_HYBRID_PORT
  const notes = []
  try {
    const initialProbe = await probeImpl(targetPort, { host })
    if (initialProbe?.alive) {
      return {
        ok: true,
        alreadyRunning: true,
        daemonInstalled: true,
        daemonStarted: false,
        mode: 'existing',
        port: targetPort,
        probe: initialProbe,
        notes: ['gateway_already_running'],
      }
    }

    if (platform === 'darwin') {
      const res = await installLaunchAgentImpl({ port: targetPort })
      if (res?.ok) {
        const probe = await waitForHybridAlive(targetPort, { host, probeImpl, waitMs })
        if (probe.alive) {
          return {
            ok: true,
            alreadyRunning: false,
            daemonInstalled: true,
            daemonStarted: true,
            mode: 'launchd',
            port: targetPort,
            probe,
            notes: ['launchd_installed_and_started'],
          }
        }
        notes.push('launchd_installed_not_yet_reachable')
      } else if (res?.error) {
        notes.push(`launchd_error:${res.error}`)
      }
    } else if (platform === 'linux') {
      const res = await installSystemdImpl({ port: targetPort })
      if (res?.ok) {
        const probe = await waitForHybridAlive(targetPort, { host, probeImpl, waitMs })
        if (probe.alive) {
          return {
            ok: true,
            alreadyRunning: false,
            daemonInstalled: true,
            daemonStarted: true,
            mode: 'systemd',
            port: targetPort,
            probe,
            notes: ['systemd_installed_and_started'],
          }
        }
        notes.push('systemd_installed_not_yet_reachable')
      } else if (res?.error) {
        notes.push(`systemd_error:${res.error}`)
      }
    }

    // Cross-platform detached fallback
    const detached = await spawnDetachedImpl({ port: targetPort, host })
    if (detached?.ok) {
      const probe = await waitForHybridAlive(targetPort, { host, probeImpl, waitMs })
      if (probe.alive) {
        notes.push('detached_daemon_started')
        return {
          ok: true,
          alreadyRunning: false,
          daemonInstalled: false,
          daemonStarted: true,
          mode: 'detached',
          pid: detached.pid || 0,
          port: targetPort,
          probe,
          notes,
        }
      }
      notes.push('detached_daemon_not_reachable')
    } else if (detached?.error) {
      notes.push(`detached_error:${detached.error}`)
    }

    return {
      ok: false,
      alreadyRunning: false,
      daemonInstalled: false,
      daemonStarted: false,
      mode: 'failed',
      port: targetPort,
      probe: { alive: false, status: null },
      notes,
    }
  } catch (err) {
    notes.push(`ensure_daemon_exception:${err?.message || err}`)
    return {
      ok: false,
      alreadyRunning: false,
      daemonInstalled: false,
      daemonStarted: false,
      mode: 'failed',
      port: targetPort,
      probe: { alive: false, status: null },
      notes,
      error: String(err?.message || err),
    }
  }
}

export function uninstallBackgroundDaemon({
  platform = process.platform,
  plistPath = LAUNCH_AGENT_PLIST,
  label = LAUNCH_AGENT_LABEL,
  unitPath = SYSTEMD_SERVICE_PATH,
  serviceName = SYSTEMD_SERVICE_NAME,
  pidFile = DEFAULT_PID_FILE,
  execFileSyncImpl = execFileSync,
} = {}) {
  const results = {}
  if (platform === 'darwin') {
    results.launchd = uninstallLaunchAgent({ plistPath, label, platform, execFileSyncImpl })
  } else if (platform === 'linux') {
    results.systemd = uninstallSystemdService({ unitPath, serviceName, platform, execFileSyncImpl })
  }
  results.detached = stopDetachedHybridDaemon({ pidFile })
  return {
    ok: true,
    platform,
    ...results,
  }
}

function resolveDefaultShellFiles({ platform = process.platform, home = homedir() } = {}) {
  const zshrc = join(home, '.zshrc')
  const bashrc = join(home, '.bashrc')
  if (platform === 'linux') {
    const files = []
    if (existsSync(zshrc)) files.push(zshrc)
    if (existsSync(bashrc) || files.length === 0) files.push(bashrc)
    return files
  }
  return [zshrc]
}

function inspectShellFile(filePath, expectedPort) {
  const exists = existsSync(filePath)
  const content = exists ? readFileSync(filePath, 'utf8') : ''
  const managed = hasManagedShellMarkers(content)
  const matches = [...content.matchAll(/^\s*export\s+CLOUD_CODE_URL=(?:"([^"]*)"|'([^']*)'|(\S+))/gm)]
  const lastMatch = matches.length ? matches[matches.length - 1] : null
  const url = lastMatch ? (lastMatch[1] ?? lastMatch[2] ?? lastMatch[3] ?? '').trim() : ''
  let matchesPort = false
  if (url && expectedPort !== undefined) {
    try {
      const parsed = new URL(url)
      matchesPort = Number(parsed.port) === Number(expectedPort)
    } catch {}
  }
  return {
    path: filePath,
    exists,
    configured: Boolean(url),
    managed,
    url,
    ...(expectedPort !== undefined ? { matchesPort } : {}),
  }
}

export function getZshrcCloudCodeStatus({
  zshrcPath = DEFAULT_ZSHRC_PATH,
  expectedPort,
} = {}) {
  const info = inspectShellFile(zshrcPath, expectedPort)
  return {
    exists: info.exists,
    configured: info.configured,
    managed: info.managed,
    url: info.url,
    currentEnv: String(process.env.CLOUD_CODE_URL || ''),
    zshrcPath,
    ...(expectedPort !== undefined ? { matchesPort: info.matchesPort } : {}),
  }
}

export function ensureZshrcCloudCodeUrl(port = DEFAULT_HYBRID_PORT, {
  zshrcPath = DEFAULT_ZSHRC_PATH,
  host = '127.0.0.1',
} = {}) {
  const targetPort = Number(port) || DEFAULT_HYBRID_PORT
  const url = `http://${host}:${targetPort}`
  const block = `${ZSHRC_BEGIN}\nexport CLOUD_CODE_URL="${url}"\n${ZSHRC_END}\n`
  mkdirSync(dirname(zshrcPath), { recursive: true })
  const existing = existsSync(zshrcPath) ? readFileSync(zshrcPath, 'utf8') : ''
  const stripped = stripManagedShellBlocks(existing)
  const separator = stripped && !stripped.endsWith('\n') ? '\n\n' : (stripped && !stripped.endsWith('\n\n') ? '\n' : '')
  const next = `${stripped}${separator}${block}`
  if (next !== existing) {
    writeFileSync(zshrcPath, next, 'utf8')
  }
  return { ok: true, url, zshrcPath, updated: next !== existing }
}

export function removeZshrcCloudCodeUrl({
  zshrcPath = DEFAULT_ZSHRC_PATH,
} = {}) {
  if (!existsSync(zshrcPath)) {
    return { ok: true, zshrcPath, removed: false }
  }
  const existing = readFileSync(zshrcPath, 'utf8')
  const next = stripManagedShellBlocks(existing)
  const removed = next !== existing
  if (removed) {
    writeFileSync(zshrcPath, next, 'utf8')
  }
  return { ok: true, zshrcPath, removed }
}

export function getShellCloudCodeStatus({
  shellFiles,
  platform = process.platform,
  home = homedir(),
  expectedPort,
} = {}) {
  const targets = Array.isArray(shellFiles) && shellFiles.length
    ? shellFiles
    : resolveDefaultShellFiles({ platform, home })
  const files = targets.map(filePath => inspectShellFile(filePath, expectedPort))
  const active = files.find(f => f.configured) || files[0] || {
    path: join(home, '.zshrc'),
    exists: false,
    configured: false,
    managed: false,
    url: '',
    matchesPort: false,
  }
  return {
    exists: files.some(f => f.exists),
    configured: files.some(f => f.configured),
    managed: files.some(f => f.managed),
    url: active.url || '',
    currentEnv: String(process.env.CLOUD_CODE_URL || ''),
    zshrcPath: active.path,
    files,
    ...(expectedPort !== undefined ? { matchesPort: files.some(f => f.matchesPort) } : {}),
  }
}

export function ensureShellCloudCodeUrl(port = DEFAULT_HYBRID_PORT, {
  shellFiles,
  platform = process.platform,
  home = homedir(),
  host = '127.0.0.1',
} = {}) {
  const targetPort = Number(port) || DEFAULT_HYBRID_PORT
  const url = `http://${host}:${targetPort}`
  const block = `${SHELL_MARKER_START}\nexport CLOUD_CODE_URL=${url}\n${SHELL_MARKER_END}\n`
  const targets = Array.isArray(shellFiles) && shellFiles.length
    ? shellFiles
    : resolveDefaultShellFiles({ platform, home })
  const updatedFiles = []
  let anyUpdated = false
  for (const filePath of targets) {
    mkdirSync(dirname(filePath), { recursive: true })
    const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
    const stripped = stripManagedShellBlocks(existing)
    const separator = stripped && !stripped.endsWith('\n') ? '\n\n' : (stripped && !stripped.endsWith('\n\n') ? '\n' : '')
    const next = `${stripped}${separator}${block}`
    const updated = next !== existing
    if (updated) {
      writeFileSync(filePath, next, 'utf8')
      anyUpdated = true
    }
    updatedFiles.push({ path: filePath, updated })
  }
  return {
    ok: true,
    url,
    updated: anyUpdated,
    files: updatedFiles,
    zshrcPath: targets[0] || join(home, '.zshrc'),
  }
}

export function removeShellCloudCodeUrl({
  shellFiles,
  platform = process.platform,
  home = homedir(),
} = {}) {
  const targets = Array.isArray(shellFiles) && shellFiles.length
    ? shellFiles
    : resolveDefaultShellFiles({ platform, home })
  const results = []
  let anyRemoved = false
  for (const filePath of targets) {
    if (!existsSync(filePath)) {
      results.push({ path: filePath, removed: false })
      continue
    }
    const existing = readFileSync(filePath, 'utf8')
    const next = stripManagedShellBlocks(existing)
    const removed = next !== existing
    if (removed) {
      writeFileSync(filePath, next, 'utf8')
      anyRemoved = true
    }
    results.push({ path: filePath, removed })
  }
  return { ok: true, removed: anyRemoved, files: results }
}

export async function activateNativeCloudCodeUrl(port = DEFAULT_HYBRID_PORT, {
  lsAddress,
  csrfToken,
  host = '127.0.0.1',
  fetchImpl = fetch,
  timeoutMs = 5000,
  env = process.env,
} = {}) {
  const targetPort = Number(port) || DEFAULT_HYBRID_PORT
  const url = `http://${host}:${targetPort}`
  const baseLs = normalizeLsBaseUrl(lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS)
  const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim()
  if (!baseLs || !token) {
    return {
      ok: false,
      skipped: true,
      reason: 'missing_ls_credentials',
      url,
      setUrlOk: false,
      refreshed: false,
    }
  }
  const headers = {
    'Connect-Protocol-Version': '1',
    'Content-Type': 'application/json',
    'x-codeium-csrf-token': token,
  }
  try {
    const setRes = await fetchImpl(`${baseLs}/exa.language_server_pb.LanguageServerService/SetCloudCodeURL`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!setRes?.ok) {
      return {
        ok: false,
        skipped: false,
        step: 'SetCloudCodeURL',
        status: setRes?.status || 0,
        url,
        setUrlOk: false,
        refreshed: false,
        error: `SetCloudCodeURL failed with HTTP ${setRes?.status || 0}`,
      }
    }
    let refreshed = false
    let statusCode = 0
    try {
      const statusRes = await fetchImpl(`${baseLs}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ forceRefresh: true }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      statusCode = statusRes?.status || 0
      refreshed = Boolean(statusRes?.ok)
    } catch {}
    return {
      ok: true,
      skipped: false,
      url,
      setUrlOk: true,
      refreshed,
      status: statusCode || setRes.status || 200,
    }
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      url,
      setUrlOk: false,
      refreshed: false,
      error: String(err?.message || err),
    }
  }
}

export async function triggerNativeModelRefresh({
  lsAddress,
  csrfToken,
  fetchImpl = fetch,
  timeoutMs = 5000,
  env = process.env,
} = {}) {
  const baseLs = normalizeLsBaseUrl(lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS)
  const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim()
  if (!baseLs || !token) {
    return {
      ok: false,
      method: 'none',
      refreshed: false,
      reason: 'missing_ls_credentials',
    }
  }
  try {
    const res = await fetchImpl(`${baseLs}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
      method: 'POST',
      headers: {
        'Connect-Protocol-Version': '1',
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': token,
      },
      body: JSON.stringify({ metadata: { ideName: 'antigravity' }, forceRefresh: true }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res?.ok) {
      return { ok: true, method: 'ls-api', refreshed: true, status: res.status || 200 }
    }
    return {
      ok: false,
      method: 'ls-api',
      refreshed: false,
      status: res?.status || 0,
      error: `GetUserStatus failed with HTTP ${res?.status || 0}`,
    }
  } catch (err) {
    return {
      ok: false,
      method: 'ls-api',
      refreshed: false,
      error: String(err?.message || err),
    }
  }
}

export async function autoBootstrapHybrid({
  hybridConfig,
  configPath = process.env.AGY_SUPPLIER_HYBRID_CONFIG || DEFAULT_HYBRID_CONFIG_PATH,
  lsAddress,
  csrfToken,
  fetchImpl = fetch,
  env = process.env,
  platform = process.platform,
  probeImpl = probeHybridServer,
  ensureDaemonImpl = ensureBackgroundDaemonInstalled,
  ensureShellImpl = ensureShellCloudCodeUrl,
  activateImpl = activateNativeCloudCodeUrl,
} = {}) {
  const notes = []
  try {
    const loadedCfg = hybridConfig && typeof hybridConfig === 'object'
      ? hybridConfig
      : { ...loadHybridConfig(configPath), autoBootstrap: readHybridAutoBootstrap(configPath) }
    const port = Number(loadedCfg?.port) || DEFAULT_HYBRID_PORT
    const host = String(loadedCfg?.host || '127.0.0.1').trim() || '127.0.0.1'
    const autoBootstrapFlag = typeof loadedCfg?.autoBootstrap === 'boolean'
      ? loadedCfg.autoBootstrap
      : readHybridAutoBootstrap(configPath)

    if (loadedCfg?.enabled === false) {
      return {
        ok: true,
        skipped: true,
        reason: 'disabled',
        port,
        daemonInstalled: false,
        daemonStarted: false,
        daemonMode: 'none',
        shellConfigured: false,
        liveActivated: false,
        fallbackInProcess: false,
        notes: ['hybrid_disabled'],
      }
    }
    if (autoBootstrapFlag === false) {
      return {
        ok: true,
        skipped: true,
        reason: 'auto_bootstrap_disabled',
        port,
        daemonInstalled: false,
        daemonStarted: false,
        daemonMode: 'none',
        shellConfigured: false,
        liveActivated: false,
        fallbackInProcess: false,
        notes: ['auto_bootstrap_disabled'],
      }
    }

    let daemonInstalled = false
    let daemonStarted = false
    let daemonMode = 'none'
    let fallbackInProcess = false

    // Step 1: Ensure background gateway daemon is running
    const preProbe = await probeImpl(port, { host })
    if (preProbe?.alive) {
      daemonInstalled = true
      daemonStarted = false
      daemonMode = 'existing'
      notes.push('gateway_already_running')
    } else {
      const daemonRes = await ensureDaemonImpl({ port, host, platform, probeImpl })
      daemonInstalled = Boolean(daemonRes?.daemonInstalled)
      daemonStarted = Boolean(daemonRes?.daemonStarted)
      daemonMode = daemonRes?.mode || 'failed'
      if (Array.isArray(daemonRes?.notes)) notes.push(...daemonRes.notes)
      if (!daemonRes?.ok) {
        fallbackInProcess = true
        notes.push('fallback_in_process_required')
      }
    }

    // Step 2: Ensure shell CLOUD_CODE_URL is configured idempotently for future cold boots
    let shellConfigured = false
    try {
      const shellRes = await ensureShellImpl(port, { platform, host })
      shellConfigured = Boolean(shellRes?.ok)
      notes.push(shellRes?.updated ? 'shell_env_updated' : 'shell_env_ready')
    } catch (err) {
      notes.push(`shell_env_error:${err?.message || err}`)
    }

    // Step 3: Live-activate Antigravity via LanguageServerService/SetCloudCodeURL + GetUserStatus
    let liveActivated = false
    const effectiveLs = normalizeLsBaseUrl(lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS)
    const effectiveCsrf = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim()
    if (effectiveLs && effectiveCsrf && !fallbackInProcess) {
      const actRes = await activateImpl(port, {
        lsAddress: effectiveLs,
        csrfToken: effectiveCsrf,
        host,
        fetchImpl,
        env,
      })
      liveActivated = Boolean(actRes?.ok)
      notes.push(liveActivated ? 'live_activated' : `live_activate_failed:${actRes?.error || actRes?.reason || 'unknown'}`)
    } else if (!effectiveLs || !effectiveCsrf) {
      notes.push('live_activate_skipped_no_ls_env')
    }

    return {
      ok: true,
      skipped: false,
      port,
      daemonInstalled,
      daemonStarted,
      daemonMode,
      shellConfigured,
      liveActivated,
      fallbackInProcess,
      notes,
    }
  } catch (err) {
    notes.push(`auto_bootstrap_error:${err?.message || err}`)
    return {
      ok: false,
      skipped: false,
      port: Number(hybridConfig?.port) || DEFAULT_HYBRID_PORT,
      daemonInstalled: false,
      daemonStarted: false,
      daemonMode: 'failed',
      shellConfigured: false,
      liveActivated: false,
      fallbackInProcess: true,
      notes,
      error: String(err?.message || err),
    }
  }
}

function parseCliArgs(argv) {
  const cmd = argv[0] || 'status'
  const opts = {}
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i])
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice('--port='.length))
    } else if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i]
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length)
    } else if (arg === '--pid-file' && argv[i + 1]) {
      opts.pidFile = argv[++i]
    }
  }
  return { cmd, opts }
}

function writePidFile(pidFile) {
  mkdirSync(dirname(pidFile), { recursive: true })
  writeFileSync(pidFile, `${process.pid}\n`, 'utf8')
}

function removeOwnPidFile(pidFile) {
  try {
    const raw = readFileSync(pidFile, 'utf8').trim()
    if (raw === String(process.pid)) {
      unlinkSync(pidFile)
    }
  } catch {}
}

async function runCli(argv = process.argv.slice(2)) {
  const { cmd, opts } = parseCliArgs(argv)
  const cfg = loadHybridConfig()
  const port = Number.isInteger(opts.port) && opts.port > 0 ? opts.port : cfg.port
  const host = opts.host || cfg.host || '127.0.0.1'
  const pidFile = opts.pidFile || DEFAULT_PID_FILE

  if (cmd === 'run') {
    const server = createCcpaHybridServer({ port, host })
    const info = await server.start()
    writePidFile(pidFile)
    process.stdout.write(`${JSON.stringify({ event: 'started', pid: process.pid, ...info })}\n`)

    let shuttingDown = false
    const shutdown = async sig => {
      if (shuttingDown) return
      shuttingDown = true
      process.stdout.write(`${JSON.stringify({ event: 'stopping', signal: sig })}\n`)
      try { await server.stop() } catch {}
      removeOwnPidFile(pidFile)
      process.exit(0)
    }
    process.on('SIGINT', () => { shutdown('SIGINT') })
    process.on('SIGTERM', () => { shutdown('SIGTERM') })
    return
  }

  if (cmd === 'status') {
    const probe = await probeHybridServer(port, { host })
    const launchd = getLaunchdStatus()
    const daemon = getBackgroundDaemonStatus()
    const zshrc = getShellCloudCodeStatus({ expectedPort: port })
    process.stdout.write(`${JSON.stringify({ ...probe, launchd, daemon, zshrc }, null, 2)}\n`)
    process.exitCode = probe.alive ? 0 : 1
    return
  }

  if (cmd === 'install-launchd') {
    const result = installLaunchAgent({ port })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.ok ? 0 : 1
    return
  }

  if (cmd === 'uninstall-launchd') {
    const result = uninstallLaunchAgent()
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.ok ? 0 : 1
    return
  }

  if (cmd === 'install-daemon') {
    const result = await ensureBackgroundDaemonInstalled({ port, host })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.ok ? 0 : 1
    return
  }

  if (cmd === 'uninstall-daemon') {
    const result = uninstallBackgroundDaemon()
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.ok ? 0 : 1
    return
  }

  if (cmd === 'bootstrap') {
    const result = await autoBootstrapHybrid({ hybridConfig: { ...cfg, port, host, enabled: true, autoBootstrap: true } })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.ok ? 0 : 1
    return
  }

  process.stderr.write(`Usage: node hybrid_daemon.mjs <run|status|install-launchd|uninstall-launchd|install-daemon|uninstall-daemon|bootstrap> [--port ${DEFAULT_HYBRID_PORT}]\n`)
  process.exitCode = 2
}

function isMain() {
  if (!process.argv[1]) return false
  return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
}

if (isMain()) {
  runCli().catch(err => {
    process.stderr.write(`${err?.stack || err}\n`)
    process.exit(1)
  })
}
