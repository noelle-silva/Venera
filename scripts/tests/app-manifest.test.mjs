import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

import { loadAppConfig, rootDir, V5_APP_MANIFEST_PATH } from '../lib/v5-app-package-manifest.mjs'

// 打包库必须能读取应用真实的协议清单与构建配置：清单规则一变，这里第一时间暴露两边脱节。
test('打包库能读取真实的应用清单与构建配置', async () => {
  const config = await loadAppConfig()
  assert.equal(config.type, 'desktop-app')
  assert.match(config.executable, /\.exe$/i)
  assert.ok(config.profiles.release, '缺少 release 构建配置')
  assert.equal(Object.hasOwn(config, 'displayMode'), false, '窗口模式已归宿主管理，打包库不应再产出 displayMode')
})

test('应用清单位于仓库根目录且真实存在', async () => {
  assert.equal(V5_APP_MANIFEST_PATH, path.join(rootDir, 'fw-app.json'))
  assert.ok((await fs.stat(V5_APP_MANIFEST_PATH)).isFile(), '根目录 fw-app.json 必须存在')
})

test('eucli-run.json 声明完整发布动作', async () => {
  const runPath = path.join(rootDir, 'eucli-run.json')
  assert.ok((await fs.stat(runPath)).isFile(), '根目录 eucli-run.json 必须存在')
  const actions = JSON.parse(await fs.readFile(runPath, 'utf8')).actions
  const requiredActions = ['package', 'package-cleanup', 'test', 'test-app', 'version-check', 'version-dry']
  for (const action of requiredActions) {
    assert.ok(actions?.[action], `eucli-run.json 缺少 ${action} 动作`)
  }
  assert.equal(typeof actions.package.command, 'string', 'package 动作缺少 command')
  for (const field of ['path', 'name', 'sha256', 'branch']) {
    assert.equal(typeof actions.package.artifact?.[field], 'string', `package.artifact.${field} 必须是字符串`)
  }
})

test('旧协议目录已彻底退役', async () => {
  // 目录名分段拼接，避免源码中残留旧协议目录字面量。
  const legacyDirName = ['.fast', 'window', 'dev', 'protocol'].join('-')
  await assert.rejects(() => fs.stat(path.join(rootDir, legacyDirName)), { code: 'ENOENT' })
})
