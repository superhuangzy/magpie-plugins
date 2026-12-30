# superhuangzy Magpie 插件仓库

由 `superhuangzy` 自维护的 [Magpie](https://usemagpie.ai) / [OpenCode](https://opencode.ai) 插件仓库。

本仓库中所有基于社区插件二开的项目，均会在各自的 `package.json`（`upstream` 字段）与 `UPSTREAM.md` 中明确标注上游仓库地址、目录路径、基准版本及 Commit，便于后续追踪和回归合并上游变更。

## 插件列表

| 插件目录 | Provider ID | 二开增强内容 | 上游仓库 | Magpie 安装命令 |
| --- | --- | --- | --- | --- |
| [`zen-free`](packages/zen-free) | `zen-free-multi` | 多账号池、单选绑定 Magpie IP 代理、按 Magpie 代理列表一键批量生成账号、从外部文件/文本直接导入代理（不写入全局代理）、从 Clash 订阅链接导入 HTTP/SOCKS5 节点（含过期与流量展示、测活建号、固定槽位定期轮转、按订阅分组命名与扩缩容/一键删除管理）、多账号共享模型发现防超时、多账号会话隔离、出口 IP 去重（按出口而非按节点建槽位）、429 冷却记忆与卡片展示（仅记录，不参与调度）、卡片今日 Token（每账号一行 `Token`，单位 M）+ 专属页面渠道摘要/分页检索账号明细/按小时 Token 图与同步/体检（读取 Magpie usage.jsonl 只读）、探活重试与失败暂停（Clash 槽位与外部导入/批量独立账号统一生效，独立账号暂停状态持久化并按 1m→60m 退避探活恢复）、单次请求连接超时（默认 10s，仅等待响应头）、外部导入/批量建号前测活与出口 IP 去重、离线体检报告（卡片 + CLI） | [`magpie-community/plugins/packages/zen-free`](https://github.com/magpie-community/plugins/tree/main/packages/zen-free)（`0.1.35` @ `b2116249fa`）· [上游追踪](packages/zen-free/UPSTREAM.md) | `magpie plugin add github:superhuangzy/magpie-plugins#pkg-zen-free` |

## 安装方式（`pkg-<名称>` 分支直装）

Magpie 通过 `github:<owner>/<repo>[#ref]` 安装插件时，需要分支根目录直接包含 `package.json`（不支持子目录路径）。
为了在 `main` 分支保持规范的多插件 monorepo 结构，同时无需发布 npm 即可在 Magpie 中一键安装：

- `packages/<名称>` 目录下的每个插件都会自动同步到对应的根目录分发分支 `pkg-<名称>`（例如 `pkg-zen-free`）。
- 直接在命令行安装或更新：
  ```sh
  magpie plugin add github:superhuangzy/magpie-plugins#pkg-zen-free
  magpie plugin login zen-free-multi
  ```
- 或在 Magpie 桌面端：**插件（Plugins）→ 发现（Discover）**（保持右上角搜索框为空），滚动到页面最底部 **「已有想装的？」** 输入框，粘贴 `github:superhuangzy/magpie-plugins#pkg-zen-free` 点击安装。
- 后续升级到新版本：在桌面端 **插件 → 已安装** 点击更新，或在终端执行 `magpie plugin update`。

> 提示：如果你之前安装过社区单账号版 `@magpie-community/opencode-zen-free-auth`，建议先在 Magpie 中禁用或卸载它，或在偏好设置中选择 `@superhuangzy/zen-free-multi-auth` 作为 `zen-free-multi` 的服务插件。

## 日常维护与上游追踪

- 运行全部插件单元测试：
  ```sh
  bun test packages/
  ```
- 一键检查所有二开插件的上游变更（自动读取 `packages/*/package.json` 中的 `upstream` 字段）：
  ```sh
  bash scripts/check-upstream.sh
  ```
- 本地同步 `pkg-<名称>` 分发分支（推送到 `main` 后 GitHub Actions 也会自动运行测试并同步分支）：
  ```sh
  bash scripts/sync-pkg-branch.sh
  ```

## 新增其他插件规范

1. 在 `packages/<名称>/` 下创建插件目录及完整的 `package.json`。
2. 如属于二开插件，请在 `packages/<名称>/package.json` 中记录 `upstream` 字段（`repository`、`directory`、`package`、`version`、`commit`、`syncedAt`），并编写 `packages/<名称>/UPSTREAM.md` 说明差异与上游合并步骤。
3. 更新本 README 的插件列表并推送到 `main`，GitHub Actions 将自动执行测试并发布对应的 `pkg-<名称>` 分支。

## 开源协议

[MIT](./LICENSE)
