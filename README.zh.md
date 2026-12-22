# dsh-honcho

[![已收录于 dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/plastic-labs/dsh-honcho)

[English](README.md) | 中文 | [Русский](README.ru.md)

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供持久记忆，由 [Honcho](https://honcho.dev)
驱动。

`dsh` 在会话结束时会忘掉一切。这个插件为它提供不会丢失的记忆：你在做的项目、你习惯怎么工作、你上周做了什么决定以及为什么。它的设置保存在其他
Honcho 集成也使用的 `~/.honcho/config.json` 中；把其中两个指向同一个 `workspace`，它们就共享同一份记忆。

## 安装

```sh
dsh plugin --profile <name> add @honcho-ai/dsh-honcho
```

然后在 `~/.honcho/config.json` 中填入 key 和你的名字：

```json
{
  "hosts": {
    "dsh": { "apiKey": "hch-v3-...", "peerName": "your-name" }
  }
}
```

在 [app.honcho.dev](https://app.honcho.dev) 获取 key。只设置环境变量 `HONCHO_API_KEY` 也能直接使用，并且优先于配置文件。也可以不用 key，在 Web 界面中用
`/honcho login` 登录。

## 功能

**每个会话以你的档案开始。** 新的 dsh 会话的第一个请求会带上你的 Honcho peer card（关于你的要点卡片），系统提示词中带有使用记忆的简短指引。这是唯一注入的记忆：之后的轮次不会再获取或添加任何内容。

**保存每一条消息。** 用户和助手的消息在后台发送给 Honcho，并在每轮结束时、上下文压缩（compaction）前以及退出时写入。每个 dsh 会话对应一个以 dsh 会话 id 命名的 Honcho
会话。斜杠命令、harness 注入的文本和工具活动不会保存。子代理（subagent）会话也会保存，其消息的元数据带有 `subagent: true` 和 `parent_session_id`，父代理下达的指令还带有 `handoff: true`。超过 24,000 个字符的消息会拆分为 `[Part i/N]` 多条消息，绝不截断。发送前会先对常见的密钥格式脱敏；这是基于正则的匹配，只能尽力而为。

**按仓库和机器划分范围。** 新会话会加入两个 Honcho scope：所在的 git 仓库（worktree 与主仓库共用同一个 scope；不在 git 中时使用目录名），以及本机的短主机名。

**为模型提供两个工具：**

| 工具            | 用途                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `honcho_chat`   | 回忆。关于你的推理回答；`scope` 限定到一个或多个 scope，`workspace: true` 询问整个 workspace 的所有人，`reasoning_level`（不填则用 Honcho 的默认值）在速度与深度之间取舍。 |
| `honcho_search` | 查找说过的具体内容，以及 Honcho 推导出的关于你的 conclusions。更快。                                   |

何时调用由模型决定，不会被强制调用。回忆读取的是你对自己的视角；conclusions 只返回 Honcho 推导出的结论（deductive、inductive、contradiction），不包括从消息中复述的事实。

**`/honcho`** 显示状态，并附上该会话在 Honcho 控制台中的链接，详见下文「命令」。

## 配置

插件只读取 `~/.honcho/config.json` 中的一个块 `hosts.dsh`，不读取文件中的其他任何内容。共有五项设置：

```jsonc
{
  "hosts": {
    "dsh": {
      "apiKey": "hch-v3-...",   // 或由 /honcho login 写入的 "oauth"；HONCHO_API_KEY 优先于两者
      "peerName": "your-name",  // 你自己。默认取 $USER；可用 /honcho peer 设置
      "workspace": "dsh",       // 默认 "dsh"
      "aiPeer": "dsh",          // 默认等于 host 名
      "baseUrl": "http://localhost:8000" // 仅用于自托管 Honcho；使用 Honcho 云服务时省略
    }
  }
}
```

该文件按严格 JSON 解析，上面的注释仅作说明。`HONCHO_PEER_NAME`、`HONCHO_WORKSPACE`、`HONCHO_AI_PEER`、`HONCHO_BASE_URL` 优先于对应设置。其余都是上文描述的固定行为。要关闭插件，请卸载它：`dsh plugin --profile <name> remove @honcho-ai/dsh-honcho`。

**从 0.1.x 升级。** 启动时，插件会把根层级的 `apiKey`、`peerName`、`baseUrl` 复制到 `hosts.dsh`，在其中改写旧键名（`auth.apiKey`、`endpoint`），并删除不再读取的设置（`observationMode`、`sessionStrategy`、`sessionPeerPrefix`、`sessionPrefix`、`sessions`、`injection`、`capture`、`messageUpload`、`timeoutMs`、`enabled`）。它从不修改根层级或其他插件的块，因为其他插件可能仍在读取；这些由 `honcho doctor` 清理，在清理之前插件会在日志中提示。

插件自身的 `cordis.yml` 配置只包含底层参数：`configPath` 和 `host`。设置 `host` 可以在同一套安装上运行一个凭据隔离的 profile（如 `"dsh_work"`）。

### 与其他集成共享记忆

每个集成默认使用自己的 Honcho `workspace`（本插件为 `dsh`，claude-honcho 为 `claude_code`），而 workspace 是隔离边界，所以**默认情况下它们看不到彼此的记忆**。把它们指向同一个 `workspace` 并使用相同的 `peerName` 即可合并：

```jsonc
"hosts": {
  "dsh":         { "workspace": "shared", "peerName": "your-name" },
  "claude_code": { "workspace": "shared", "peerName": "your-name" }
}
```

## 命令

| 命令                  | 作用                                                                 |
| --------------------- | -------------------------------------------------------------------- |
| `/honcho`             | 状态：peer、workspace、会话、scope、凭据、待上传条数、上次同步时间   |
| `/honcho config`      | 最终生效的设置、设置所在的文件，以及 `honcho doctor` 会修复的问题    |
| `/honcho flush`       | 立即同步                                                             |
| `/honcho login`       | 在浏览器中登录 Honcho 云服务；授权保存在 `hosts.dsh.oauth`            |
| `/honcho peer [name]` | 显示你的 peer 名以及其他 Honcho 插件使用的名字，或保存一个新名字      |

headless profile 会把 `/honcho` 作为文本发送给模型，因此这些命令需在 Web 界面中使用。插件日志写入 stderr 和 `~/.honcho/dsh/honcho.log`，后者上限为 256 KB。

## 环境要求

- Node `^22.19.0 || >=24.0.0`
- 正在运行的 `dsh`，版本不低于 `0.1.2-rc.1`（基于 `0.2.1-rc.2` 通过类型检查，并在 `0.1.2-rc.1` 至 `0.2.2-rc.1` 上测试过）
- Honcho API key 或 `/honcho login` 登录，或位于 `baseUrl` 的自托管 Honcho

## 开发

```sh
bun install
bun test
bun run typecheck
bun run build
```

设计思路以及每个扩展点背后的考量，见 [ARCHITECTURE.md](ARCHITECTURE.md)（英文）。

## 致谢

本插件的初始设计受到 [@nanpaidashi](https://github.com/nanpaidashi) 的
[**dsh-honcho-sync**](https://github.com/nanpaidashi/dsh-honcho-sync)（MIT）启发。

`~/.honcho/config.json` 的配置契约、会话命名规则以及 `src/redact.ts` 来自同系列的 Honcho 集成：[claude-honcho](https://github.com/plastic-labs/claude-honcho)、[codex-honcho](https://github.com/plastic-labs/codex-honcho)
等。

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 采用 MIT 许可证，正是它的 [Cordis](https://github.com/cordiverse/cordis)
插件模型，让原生集成值得一写，而不必用钩子做桥接。

## 许可证

MIT
