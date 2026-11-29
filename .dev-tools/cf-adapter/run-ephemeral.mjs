import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// eucli-run.json 的极薄调度胶水：每个动作都在 000-ephemeral 临时分支内隔离执行，
// 对主源码树、C 盘 %TEMP% 与 runtime/main 零写入；仅依赖 Node 内置模块。
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const EPHEMERAL_BRANCH_PREFIX = '000-ephemeral/'
const PACKAGE_BRANCH_PREFIX = `${EPHEMERAL_BRANCH_PREFIX}pkg-`
const WAIT_TIMEOUT_SECONDS = 300
const MAX_WAIT_ROUNDS = 6

function log(message) {
  process.stderr.write(`${message}\n`)
}

function fail(message) {
  log(`[cf-ephemeral] ${message}`)
  process.exit(1)
}

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function runCf(args, cwd, { captureStdout = false } = {}) {
  // Windows 下 .cmd shim 无法被直接 spawn，统一交给 cmd.exe 解析。
  const command = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : 'eucli-cf'
  const specArgs = process.platform === 'win32'
    ? ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')]
    : args
  const result = spawnSync(command, specArgs, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', captureStdout ? 'pipe' : 'inherit', 'inherit'],
  })
  if (result.error) throw new Error(`eucli-cf ${args.join(' ')} 启动失败: ${result.error.message}`)
  return { status: result.status ?? 1, stdout: result.stdout || '' }
}

function parseCfJson(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) throw new Error('eucli-cf 未返回任何 JSON 输出')
  try {
    return JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`eucli-cf 输出不是合法 JSON: ${error.message}\n${trimmed}`)
  }
}

// 解析 eucli-cf 的 JSON 回执：成功（退出码 0）返回对象，命令失败（1）抛错；
// 作业失败（2）时 wait 仍会给出完整作业对象，由调用方按 state/result 判断。
function cfJson(args, cwd, { allowJobFailure = false } = {}) {
  const { status, stdout } = runCf(args, cwd, { captureStdout: true })
  if (status !== 0 && status !== 2) {
    let reason = ''
    try {
      reason = parseCfJson(stdout).reason || ''
    } catch {}
    throw new Error(reason || `eucli-cf ${args.join(' ')} 失败（退出码 ${status}）`)
  }
  const parsed = parseCfJson(stdout)
  if (status === 2 && !allowJobFailure) {
    throw new Error(parsed.reason || `eucli-cf ${args.join(' ')} 作业失败`)
  }
  return parsed
}

function waitJob(jobId, cwd) {
  let job = null
  for (let round = 0; round < MAX_WAIT_ROUNDS; round += 1) {
    job = cfJson(['wait', jobId, '--timeout', String(WAIT_TIMEOUT_SECONDS)], cwd, { allowJobFailure: true })
    if (job.state !== 'running') break
  }
  if (!job || job.state !== 'succeeded') {
    const reason = job?.reason || job?.result?.reason || job?.state || '未知状态'
    throw new Error(`作业 ${jobId} 未成功结束: ${reason}`)
  }
  return job
}

function retireBranch(branch, cwd) {
  const job = cfJson(['branch', 'retire', branch], cwd)
  waitJob(job.id, cwd)
  log(`[cf-ephemeral] retired ${branch}`)
}

function retireBranchQuietly(branch) {
  try {
    retireBranch(branch, repoRoot)
    return true
  } catch (error) {
    log(`[cf-ephemeral] 退役临时分支 ${branch} 失败: ${error.message}`)
    return false
  }
}

// 开出 000-ephemeral 临时分支并等其就绪；返回工作树路径。
// 分支一经登记即由接收方负责退役：就绪检查失败时先自行退役，避免留下孤儿工位。
function createEphemeralBranch(topic) {
  const branch = `${EPHEMERAL_BRANCH_PREFIX}${topic}-${Date.now().toString(36)}-${process.pid}`
  const job = cfJson(['branch', 'new', branch], repoRoot)
  let result
  try {
    result = waitJob(job.id, repoRoot).result || {}
    if (result.depsStatus === 'failed') throw new Error(`临时分支 ${branch} 的 deps 准备失败`)
    if (!String(result.worktree || '').trim()) throw new Error(`临时分支 ${branch} 未返回工作树路径`)
  } catch (error) {
    retireBranchQuietly(branch)
    throw error
  }
  return { branch, worktree: String(result.worktree).trim() }
}

function writeJsonLine(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function listEphemeralTestFiles(worktree) {
  const testFiles = fs.readdirSync(path.join(worktree, 'scripts', 'tests'))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => path.posix.join('scripts', 'tests', name))
  if (testFiles.length === 0) throw new Error('scripts/tests 下没有任何 .test.mjs 测试文件')
  return testFiles
}

function runExec(branch, worktree, commandArgs, { captureStdout = false } = {}) {
  return runCf(['exec', '--branch', branch, '--', ...commandArgs], worktree, { captureStdout })
}

function cmdPackage() {
  const { branch, worktree } = createEphemeralBranch('pkg')
  let result
  try {
    const { status, stdout } = runExec(branch, worktree, ['node', '.dev-tools/cf-adapter/index.mjs', 'package'], { captureStdout: true })
    if (status !== 0) throw new Error(`临时分支 ${branch} 内正式打包失败（退出码 ${status}）`)
    result = parseCfJson(stdout)
    if (!String(result.zipPath || '').trim()) throw new Error('打包结果缺少 zipPath')
  } catch (error) {
    retireBranchQuietly(branch)
    fail(error?.message || error)
  }
  // 成功时暂不退役：ZIP 仍留在临时分支运行区，等待 package-cleanup 收尾销毁。
  writeJsonLine({ ...result, branch })
}

function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(PACKAGE_BRANCH_PREFIX)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = cfJson(['status'], repoRoot)
    const branches = Array.isArray(status.branches) ? status.branches : []
    for (const item of branches) {
      const name = String(item?.name || '')
      if (!name.startsWith(PACKAGE_BRANCH_PREFIX)) continue
      retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  writeJsonLine({ status: 'ok', retired })
}

function runOnEphemeralBranch(topic, resolveExecArgs) {
  const { branch, worktree } = createEphemeralBranch(topic)
  let exitCode = 1
  try {
    exitCode = runExec(branch, worktree, resolveExecArgs(worktree)).status
  } finally {
    try {
      retireBranch(branch, repoRoot)
    } catch (error) {
      log(`[cf-ephemeral] 退役临时分支 ${branch} 失败: ${error.message}`)
      if (exitCode === 0) exitCode = 1
    }
  }
  process.exit(exitCode)
}

function cmdTest() {
  runOnEphemeralBranch('test', worktree => {
    const testFiles = listEphemeralTestFiles(worktree)
    return ['node', '--test', ...testFiles]
  })
}

function cmdTestApp() {
  runOnEphemeralBranch('test', () => ['node', '.dev-tools/cf-adapter/index.mjs', 'test-app'])
}

function main() {
  const sub = process.argv[2]
  switch (sub) {
    case 'package':
      cmdPackage()
      break
    case 'package-cleanup':
      cmdPackageCleanup()
      break
    case 'test':
      cmdTest()
      break
    case 'test-app':
      cmdTestApp()
      break
    default:
      fail(`未知子命令: ${sub || '(空)'}`)
  }
}

try {
  main()
} catch (error) {
  fail(error?.message || error)
}
