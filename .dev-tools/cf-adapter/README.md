# cf-adapter（venera 最小侵入契约 3 适配器）

面向第三方 Flutter Fork 仓库的最小侵入接入：不改动上游业务源码，复用本空间 `PUB_CACHE` 与既有 Windows 构建及脚本校验。

## 子命令一览

| 子命令 | 用途 | 契约 |
|---|---|---|
| `deps` / `build` / `start` / `health` / `stop` / `seed` / `test` | eucli-cf 契约 3 的 7 条标准命令 | stdout 输出 `{"status":"ok"}`（`start`/`health`/`stop`/`seed` 输出 `{"status":"not-applicable"}`） |
| `package` | 以真实 Release 参数编译、装配并打出原始商店 ZIP | stdout 仅输出一行结果 JSON，错误走 stderr |
| `test-app` | 在工作树内跑 `flutter test` | 成功静默退出 0，失败写 stderr 退出 1 |

### `package`

由 `eucli-cf exec --branch <临时分支> -- node .dev-tools/cf-adapter/index.mjs package` 注入 `EUCLI_CF_WORKTREE`、`EUCLI_CF_BUILD_DIR`、`EUCLI_CF_DEPS_STORE` 后执行：

1. 在独立的 `release-flutter-build` 构建区（与 verify 的 dev/Debug 基线彻底隔离）通过 `scripts/stage-app.mjs --profile release` 完成 Flutter Windows Release 编译与产物覆盖校验，并装配到 `release-stage`；
2. 从 `release-stage/package/fw-app.json` 读取 `id`/`version`/`package.windowsExecutable`，调用 `.fast-window-dev-protocol/fast-window-dev-tool.mjs` 的 `packZipDirectory` 在 `release-out` 打出 `<appId>-<version>-windows.zip`，并计算 sha256；
3. `finally` 统一清理工作树中间产物、还原自动生成文件，并删除 `release-stage` 与 `release-flutter-build`，仅保留 `release-out/<zipName>` 供上层发布读取。

成功时 stdout 只有一行紧凑 JSON：

```json
{"appId":"venera","version":"1.6.3","zipName":"venera-1.6.3-windows.zip","zipPath":"<绝对路径>","sha256":"<64位小写hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
```

> ZIP 留在该临时分支自己的运行区，分支退役时随运行区一并销毁。

### `test-app`

`node .dev-tools/cf-adapter/index.mjs test-app`（由 `run-ephemeral.mjs test-app` 经 `eucli-cf exec` 调用）：以 `PUB_CACHE` 指向开发空间共享缓存的环境执行 `flutter test`；成功不输出 JSON 噪音。

## `run-ephemeral.mjs`（eucli-run.json 的隔离调度胶水）

仅用 Node 内置模块、不写任何磁盘文件，把每个动作放进 `000-ephemeral/*` 临时分支内隔离执行，对主源码树、C 盘 `%TEMP%` 与 `runtime/main` 零写入。

| 子命令 | 行为 |
|---|---|
| `package` | 开 `000-ephemeral/pkg-<ts>-<pid>` 临时分支 → 分支内执行 `index.mjs package` → 成功输出合并了 `branch` 字段的单行 JSON 且**暂不退役**；失败立即退役并退出 1 |
| `package-cleanup [branch]` | 传入分支（须以 `000-ephemeral/pkg-` 开头）则退役该分支；未传则扫描 `eucli-cf status`，退役所有 `000-ephemeral/pkg-*`；输出 `{"status":"ok","retired":[...]}` |
| `test` | 开 `000-ephemeral/test-<ts>-<pid>` 临时分支 → 分支内 `node --test scripts/tests/*.test.mjs` → `finally` 无条件退役，按测试退出码退出 |
| `test-app` | 开临时分支 → 分支内执行 `index.mjs test-app`（`flutter test`）→ `finally` 无条件退役，按测试退出码退出 |

`eucli-run.json` 中的 `package` / `package-cleanup` / `test` / `test-app` 动作即指向本脚本；`version-check` / `version-dry` 直连 `scripts/bump-app-version.mjs` 做只读校验。清单中刻意不含任何裸编译/装配动作（`build`、`stage`）与直接改源码的升版动作（`version-patch` 等），保证正式发布链路只经临时分支隔离执行。
