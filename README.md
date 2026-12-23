# DSH OpenCode Zen Free Bridge Patch

让 [`@jiesou/dsh-opencode-zen-free-provider`](https://github.com/jiesou/dsh-opencode-zen-free-provider) 的免费 Zen 模型重新可用的**非官方本地桥接补丁**：通过本机官方 `opencode` CLI 的本地 server 转发推理，并修复目录协议路由问题。

> 上游插件作者：**jiesou**（原仓库 <https://github.com/jiesou/dsh-opencode-zen-free-provider>，MIT License，本补丁基于上游 `0.1.29` 的构建产物）。
> 本仓库是独立维护的修改版，**不是**原作者发布，也不代表原作者认可。

## 修复了什么

1. **Zen 免费层 429 传输门禁**
   官方 Bun 编译的 `opencode` CLI 能通过 Zen 免费层；而插件直接在 Node/Electron `fetch` 里请求会被返回 HTTP 429 `FreeUsageLimitError`。本补丁新增 `lib/bridge.js`：当检测到本机官方 `opencode` 可执行文件时，启动一个私有的本地 `opencode serve`，通过它的 HTTP API 完成模型调用，再用 DSH 的 `StreamChunk` 协议返回文本、推理、用量和错误。
2. **模型目录协议路由**
   按线上目录条目的 `recommended_api` / `api` 字段选择协议：
   - `muse-ember-1.1-free`、`subq-savant-1.4-free` → `openai-responses`
   - 常规 chat 模型 → `openai-completions`
   - 过滤 `type !== "chat"` 的条目（如 `jev-1.13-free` 实际是 `decision` 模型）
   - 旧缓存没有 API 元数据时仍保留 `muse-spark` 旧判断。
3. **上下文与压缩**
   桥接启动前会在自己的隔离 XDG 目录写入私有 `opencode.jsonc`，关闭 OpenCode 自动压缩并把模型限制对齐到插件目录；DSH 会话过长时，桥接会保留系统提示、工具 schema 和最近消息，对更早的历史做截断并注明省略条数。
4. **DSH 工具调用**
   OpenCode 内置工具始终被拒绝（会话权限设为 `ask` 并由桥接自动回复 `reject`）。DSH 工具通过提示词文本协议模拟：模型输出围栏代码块

   ````text
   ```dsh-call
   {"name":"<tool>","arguments":{...}}
   ```
   ````

   桥接解析后发出 DSH 原生 `tool-call` 流块，由 DSH 按自己的权限和沙箱执行，结果在下一轮回传给模型。

## 文件说明

- `lib/bridge.js`：新增的本地桥接适配器
- `lib/index.js`：基于上游 `0.1.29` 构建产物的修改版
- `install.mjs`：把补丁安装到当前 DSH profile 的脚本
- `tests/run.mjs`：桥接解析/裁剪/错误映射的纯 Node 测试
- `LICENSE`：上游 MIT 许可证（版权归原作者 jiesou 所有）

## 环境要求

- DSH（DeepSeek Harness）`0.3.0-rc.x` 桌面版或对应版，已安装原插件 `@jiesou/dsh-opencode-zen-free-provider@0.1.29`
- 本机已安装官方 **OpenCode CLI**（`opencode` / `opencode.exe`）。本仓库不包含也不分发该二进制；可通过官方渠道或 npm 包 `@opencode/cli-windows-x64` 等获取
- 测试环境为 Windows x64 + Node 24；代码仅使用 Node 标准 API，其他平台未系统验证

## 安装

1. 先确保原插件已安装在该 DSH profile 中（例如已通过 DSH 插件管理器安装 `@jiesou/dsh-opencode-zen-free-provider`）。
2. 在本仓库运行安装脚本（默认安装到 `desktop` profile，可传其他 profile 名）：

   ```sh
   node install.mjs
   # 或指定 profile
   node install.mjs web
   # 或先预览
   node install.mjs --dry-run desktop
   ```

   脚本会把原插件的 `lib/index.js` 备份为 `index.js.bak-<时间>`，再覆盖 `lib/index.js` 并写入 `lib/bridge.js`。手动安装等价于把本仓库的 `lib/index.js` 和 `lib/bridge.js` 复制到：

   ```text
   <DSH_HOME>/profiles/<profile>/node_modules/@jiesou/dsh-opencode-zen-free-provider/lib/
   ```

   其中 `DSH_HOME` 默认为 `~/.dsh`（Windows 为 `%USERPROFILE%\.dsh`）。
3. **重启 DSH**（必须完全退出重启，运行中的宿主不会重新加载插件模块）。

## 配置

- 官方 `opencode` 可执行文件按以下顺序查找：
  1. 环境变量 `OPENCODE_ZEN_BRIDGE_BIN`
  2. `$DSH_HOME/tools/opencode-cli/opencode.exe`（Windows）或 `opencode`（其他平台）
  3. `PATH` 中的 `opencode`
- 设置环境变量 `OPENCODE_ZEN_BRIDGE=0` 可禁用桥接，恢复原插件的直连模式。
- 桥接运行数据位于 `$DSH_HOME/cache/opencode-zen-free-provider-bridge/`，与用户日常使用的 OpenCode 数据隔离。

## 注意事项与已知限制（请务必阅读）

1. **非官方项目**：与 OpenCode、DeepSeek、Anthropic 及上游插件作者 jiesou 均无关。使用本补丁导致的账号、配额、数据或服务问题由使用者自行承担。
2. **免费层策略随时可能变化**：429/403、地区限制（例如 `muse-ember-1.1-free` 在部分网络返回 `RegionError`）、客户端指纹门禁均由上游控制；本补丁只是复用本机官方 `opencode` CLI 的本地服务来转发，不保证长期可用。请遵守 OpenCode Zen 的服务条款，**不要**用它绕过配额、地区限制、鉴权或计费，也不要把免费额度做成公共代理或分享 API Key。
3. **DSH 工具调用是提示词模拟的**：不是原生 function calling。模型需要严格按 `dsh-call` 围栏格式输出；不同模型、不同上下文长度下稳定性有差异。模型偶尔可能误把工具当原生工具调用而被 OpenCode 拒绝，此时重试或换模型/新会话即可。
4. **上下文会被裁剪**：上游免费模型的真实上下文小于插件原先声明的上限。超出桥接预算时，较早的消息会被省略并在 prompt 开头注明，模型只能看到最近部分；需要完整长历史时请使用其他模型或拆分任务。
5. **仅修改了 `lib/` 构建产物**：本仓库未同步上游 `src/index.ts` 的 TypeScript 源码，因此不要在本补丁上直接执行 `npm run build`（会用上游源码覆盖修复）。若上游发布新版本，需要重新把修复移植到新源码。
6. **插件更新会覆盖补丁**：通过 DSH 插件管理器升级/重装原插件后，补丁文件会被覆盖，需重新运行 `install.mjs` 并重启 DSH。
7. **不要在仓库中提交任何密钥、Cookie、Token、日志或含有个人路径的配置**。
8. 已在 Windows x64 + DSH `0.3.0-rc.4` + 原插件 `0.1.29` 上做过以下验证：目录路由单测；本地桥接问答；真实 DSH headless 会话的上下文记忆与 `pwsh` 工具调用；超长 prompt 截断后正常回答。其他环境未验证。

## 测试

```sh
node tests/run.mjs
```

## 许可证与署名

原插件及其代码版权归 **jiesou** 所有，采用 MIT License；本补丁的修改部分同样以 MIT License 发布。完整许可证见仓库根目录 [`LICENSE`](./LICENSE)。原项目地址：<https://github.com/jiesou/dsh-opencode-zen-free-provider>。
