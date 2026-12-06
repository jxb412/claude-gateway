# claude-gateway

把本机的 Claude agent（通过 `@anthropic-ai/claude-agent-sdk`）包装成一个兼容 Anthropic Messages 接口的 HTTP 网关。上游按 `POST /v1/messages` 调用，网关在本机启动 Claude，让它用白名单内的工具在指定目录里干活，再把最终回答返回。

## Mac mini 安装版

GitHub Actions 的 **Build macOS client** 工作流会为 Apple 芯片（`arm64`）和 Intel（`x64`）分别生成 PKG、应用 ZIP 和 SHA-256 校验文件。支持 macOS 13.5 及以上，内置 Node 和对应架构的 Claude SDK。选择匹配的构件，安装后从「应用程序」打开 **Claude Gateway**。当前构建使用临时签名，未经过 Apple Developer ID 公证，受组织安全策略管理的 Mac 可能限制安装。

应用会生成独立客户密钥、启动网关，通过系统 SSH 向 localhost.run 申请临时公网 **HTTP** 地址。无需填写域名、映射路由器端口或安装 Node。Mac 需要能出站访问 localhost.run 的 SSH 服务和 Claude。应用会尝试现有上游凭据；首次没有可用凭据时，可在本机输入框中填写自己的 Anthropic API 密钥，保存至当前用户的 macOS 钥匙串。

只有通过分配的公网地址完成以下三步，终端才会显示「公网验证成功」，并给出 Base URL、完整 `/v1/messages` 地址和该客户的密钥。

1. 公网 `GET /healthz` 返回本次 Mac 进程专属的实例标识。
2. 无密钥及错误密钥调用消息接口均收到鉴权失败。
3. 正确密钥从同一公网消息接口获得完整的 Claude 流式响应，回答与本次随机校验文本匹配。验证会消耗一次真实模型调用。

保留运行窗口。免费地址可能在重连或服务商轮换后改变，应用会撤销旧结果、重新验证并显示新地址。客户密钥保存在 `~/Library/Application Support/Claude Gateway/clients.json`，重启可继续使用。给其他人发放独立密钥时，在窗口输入 `client alice`（替换名称）。输入 `retry` 重新验证，`auth` 更新上游凭据，`quit` 关闭服务。

公网 HTTP 会明文传输客户密钥和对话内容，SSH 保护隧道服务商与 Mac 之间的连接。[localhost.run 公网端口说明](https://localhost.run/docs/cli/)

## 从源码启动

需要 Node 24+，以及这台机器上可用的 Claude 凭据（已登录的 `claude`，或 `ANTHROPIC_API_KEY`）。

```bash
cp .env.example .env   # 填管理员密钥 GATEWAY_API_KEY 和已创建的工作目录 GATEWAY_CWD
npm ci
npm run init:clients -- alice bob   # 首次生成两把独立密钥，已有 clients.json 时停止
npm start
```

网关默认只监听 `127.0.0.1:8787`。公网访问由你自己的穿透工具（frp、cloudflared 等）把流量转到这个端口。

**查看接入信息。** 把隧道实际提供的 HTTP 或 HTTPS 基础地址填入 `.env` 的 `GATEWAY_PUBLIC_URL`。从源码启动时，终端显示监听地址和配置的公网地址，密钥保留在本机配置文件中。在 Mac 的另一个终端，从项目目录运行 `npm run connection -- alice`，即可查看该用户的基础地址、完整 Messages 地址及密钥。未配置公网地址时会显示配置提示。该设置只用于展示，隧道需要另外启动。

Mac 应用验证公网入口时，按地址给出的协议检查本机实例、无效密钥是否得到 401，以及一次真实 Claude 流式回复是否正常结束。若服务将 HTTP 自动重定向到 HTTPS，应用会报告 HTTP 直连验证失败，验证过程不会向跳转地址发送客户密钥。

**每人使用一个 ID 和一把密钥。** `clients.json` 是从客户端 ID 到密钥的 JSON 对象。添加或换钥时，使用新生成的随机密钥（例如 `openssl rand -hex 32`），编辑文件后重启节点；使用路由时同步配置并重启路由及节点。为同一人换钥保留其 ID，换人使用新 ID。每个 ID 首次发消息时会在 `GATEWAY_CWD` 下建立独立目录。不同人共用同一把密钥会被当作同一身份。配置文件应由服务账户管理并位于客户工作目录之外。

**从旧版本升级。** 旧的全局会话索引无法可靠判断归属，新版本从客户端提交的历史重新开始，旧 SDK 会话和旧工作目录的文件不会自动分配给用户。如仅供本人使用，可显式设置 `GATEWAY_SINGLE_USER=true` 并移除 `GATEWAY_CLIENT_KEYS_FILE` 配置，沿用原来的工作目录和单把节点密钥。已有部署若希望并发从 2 升至 3，可通过管理接口设置，之前保存的上限优先于环境变量。

## 调用

```bash
curl -N http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: $CLIENT_API_KEY" \
  -H "content-type: application/json" \
  -d '{"model":"claude-opus-5-5","stream":true,"messages":[{"role":"user","content":"这个目录里有什么？"}]}'
```

示例中的 `CLIENT_API_KEY` 填该用户的调用密钥。用 Anthropic 官方 SDK 时，把 `baseURL` 指向网关基础地址，`apiKey` 填同一把调用密钥。

| 路径 | 说明 |
| --- | --- |
| `POST /v1/messages` | 流式（`stream: true`）和非流式。密钥放 `x-api-key` 或 `Authorization: Bearer` |
| `GET /healthz` | 健康检查，不需要密钥 |
| `PUT /config` | 修改并发上限，请求体 `{"max_concurrency": 3}`，需要管理员密钥。只能改这一项 |
| `GET /quota` | 查询这台机器 Claude 套餐各窗口的已用百分比和重置时间，需要管理员密钥 |

`/quota` 不发送任何提示词，不消耗额度；结果缓存 1 分钟。用 API Key 计费的机器没有套餐额度，返回 `available: false`。它依赖 Agent SDK 里一个标注为实验性的接口，升级 SDK 后如果失效，只影响额度显示，不影响请求。

## 配置

全部通过环境变量，见 `.env.example`。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `GATEWAY_API_KEY` | 无，必填 | 管理员密钥，至少 24 个字符 |
| `GATEWAY_CLIENT_KEYS_FILE` | `clients.json` | 客户端凭据文件，默认多人模式启动时读取 |
| `GATEWAY_PUBLIC_URL` | 空 | 可选，用于显示已有的公网基础地址 |
| `GATEWAY_CWD` | 启动目录 | 多人模式下各用户工作目录的父目录，单人模式下为 agent 的工作目录 |
| `GATEWAY_ALLOWED_TOOLS` | `Read,Glob,Grep` | 工具白名单，其余工具对模型不可见 |
| `GATEWAY_HOST` / `GATEWAY_PORT` | `127.0.0.1` / `8787` | 监听地址 |
| `GATEWAY_MODEL` | 不设置 | 设置后忽略上游传的 `model` |
| `GATEWAY_MAX_CONCURRENCY` | `3` | 全节点共享。三个请求占满时，第四个返回 429。也可以在路由面板上改 |
| `GATEWAY_TIMEOUT_MS` | `600000` | 单次请求上限，超时中止 agent |
| `GATEWAY_MAX_TURNS` | `30` | agent 单次请求内的最大轮数 |
| `GATEWAY_SETTING_SOURCES` | 空 | 逗号分隔的 `user,project,local`，决定是否加载本机 Claude 配置和 `CLAUDE.md` |
| `GATEWAY_STATE_DIR` | `.gateway-state` | 对话到会话的映射存放目录，重启后据此续接 |

多人模式只接受工作目录内的文件工具 Read、Glob、Grep、Write、Edit、NotebookEdit，且要求 `GATEWAY_SETTING_SOURCES` 为空。个人模式可以通过白名单启用 Bash 或子 agent。`GET /healthz` 返回 `running` 和 `max_concurrency`，供路由选节点。

## 多节点：汇总路由

多台机器各跑一个节点网关时，再起一个路由作为唯一对外入口。它对上游暴露同样的 `POST /v1/messages`。

```bash
cp .env.router.example .env.router   # 填 ROUTER_API_KEY
cp nodes.example.json nodes.json     # 填各节点的内网地址和它们各自的 GATEWAY_API_KEY
npm run start:router
```

在路由和所有参与节点上配置同一份客户端 ID 和密钥映射。路由由 `ROUTER_CLIENT_KEYS_FILE` 读取，默认 `clients.json`。客户端调用消息使用自己的密钥，管理面板使用 `ROUTER_API_KEY`。多人路由只向确认支持身份隔离的节点转发；节点会再次验证该用户密钥。跨机器转发使用 HTTPS 或加密专网。个人模式的路由使用 `ROUTER_SINGLE_USER=true` 并移除 `ROUTER_CLIENT_KEYS_FILE`。

节点要把 `GATEWAY_HOST` 改成路由可达的内网地址。穿透只做在路由这一台。

- **新对话**：发给当前最空闲的健康节点，同样空闲时轮流。
- **后续轮次**：路由按对话内容认出它之前落在哪个节点，固定发回那里，节点续接原会话。上游不需要传会话 ID。
- **原节点满载**：等它空出来（`ROUTER_BUSY_WAIT_MS`，默认 60 秒），不换节点，超时才返回 429。
- **原节点挂了**：换到别的节点，由它重放历史继续，不报错。agent 在原节点上改过的文件不会跟过去。
- **额度用满**：节点的 Claude 套餐额度到 100% 后，路由不再往它上面发请求，到重置时间自动恢复。
  - 5 小时或 7 天额度用满：整个节点暂停。
  - 某个模型的 7 天额度用满：只暂停 `model` 名里带该模型名的请求。
  - 固定在该节点上的对话换到别的节点并重放历史。
  - 所有健康节点都用满时返回 429。
  - 额度每分钟向节点问一次，节点自己也缓存一分钟，所以最多滞后两分钟左右；这期间发过去的请求由节点上的 Claude 自己报错。
  - 不区分节点是否开了额外用量（超额付费），用满就暂停。不想要这个行为可以在面板的设置里关掉，或设 `ROUTER_SKIP_EXHAUSTED=false`。
  - 用 API Key 计费的节点没有套餐额度，不受影响。
- **全部节点不可用**：返回 503。
- **重启**：路由的对话归属存在 `ROUTER_STATE_DIR`（默认 `.router-state`），重启后仍然有效。

响应头 `x-gateway-node` 标明是哪个节点回答的。不要给节点改名，对话是按节点名固定的。

### 面板

浏览器打开路由地址的根路径（如 `http://127.0.0.1:8080/`），输入 `ROUTER_API_KEY` 后可以看到：各节点的健康、负载和 Claude 额度，已固定的对话数，最近 200 条已结束的请求（时间、节点、新对话/续接/换节点重放、耗时、结果）。每 3 秒刷新一次，额度每分钟向节点问一次。

也可以在面板上直接改配置，改完立即生效，不用重启：

- **节点**：添加、改地址或密钥、删除，结果写回 `nodes.json`。节点名不能改；把节点换到别的地址时必须重新填它的密钥。最后一个节点不能删。
- **健康检查间隔、原节点满载时的等待时间、额度用满后是否停止调度**：保存到 `ROUTER_STATE_DIR/settings.json`，之后优先于 `.env.router`；删掉这个文件即恢复。
- **路由密钥**：可以显示、复制当前密钥，也可以更换（支持随机生成）。更换后旧密钥立即失效，新密钥同样存在 `settings.json`，优先于 `.env.router` 里的 `ROUTER_API_KEY`。忘了新密钥就删掉 `settings.json` 再重启。
- **监听地址、端口、文件路径**：只读，仍然在 `.env.router` 里改并重启。

- **节点的并发上限**：在"编辑"节点里改。上限保存在节点自己的 `GATEWAY_STATE_DIR/settings.json`，由节点执行，之后优先于节点 `.env` 里的 `GATEWAY_MAX_CONCURRENCY`；删掉该文件即恢复。范围 1 到 64。调低时已经在跑的请求不会被打断。

节点的其他配置（工具白名单、工作目录、超时等）不能从面板改，仍然在节点机器的 `.env` 里：否则路由密钥一旦泄露，就能远程给所有节点打开 `Bash`。

- 页面本身不含任何数据，数据来自 `GET /stats`，必须带密钥。密钥只存在浏览器当前标签页里，关掉就没了。
- 请求记录只在内存里，路由重启后清空；只记元信息，不记对话内容。
- 进行中的请求只体现在节点的"运行中"数字上，结束后才进入列表。

| 路径 | 说明 |
| --- | --- |
| `GET /` | 面板页面，不需要密钥 |
| `GET /stats` | 面板用的数据，需密钥 |
| `GET /nodes` | 各节点的地址、健康、负载和额度，需密钥 |
| `PUT /nodes/<名称>` | 添加或修改节点，请求体 `{"url": "...", "apiKey": "...", "max_concurrency": 4}`，后两项可省，需密钥 |
| `DELETE /nodes/<名称>` | 删除节点，需密钥 |
| `GET /config` / `PUT /config` | 读取、修改路由设置（`health_interval_ms`、`busy_wait_ms`、`skip_exhausted`、`api_key`），需密钥 |
| `GET /healthz` | 健康节点数量，不需要密钥 |

## 回归测试

```bash
npm test                  # 工作目录、会话索引、鉴权、并发和路由回归，不调用真实 Claude
python3 scripts/smoke.py  # 端到端
```

脚本自己在空闲端口上起节点和路由，用随机密钥和临时工作目录，不影响正在运行的网关。每一项都调用真实的 Claude，完整跑一遍大约 30 次短请求、三分钟。参数可以按名称筛选，例如 `python3 scripts/smoke.py router`。

## 和真正的 Messages API 的差别

- **它是 agent，不是模型**：一次请求内部可能读文件、搜索、多轮思考后才回答。工具调用过程不会透传，上游只收到一条合并后的文本回答。
- **被忽略的参数**：`tools`、`tool_choice`、`max_tokens`、`temperature`、`thinking` 等不生效。
- **文本、图片、文档**：最后一条用户消息支持 `text`、`image`、`document` 块，其他类型（如 `tool_result`）返回 400。历史消息只保留文本；续接会话时，之前发过的图片仍在 agent 的会话里。
- **多轮对话**：上游每次带全量历史，包含之前发送的附件。网关按已认证用户、系统提示和完整消息块（包括附件、顺序和文本空白）定位会话。匹配到有效索引即可续接；没有对应记录时使用客户端提交的文本历史重新开始。
- **`usage`**：是 agent 主循环的累计值，仅供参考。

## 安全

- **文件工具限制在工作目录内**：`Read`、`Glob`、`Grep`、`Write`、`Edit`、`NotebookEdit` 只能碰 `GATEWAY_CWD` 之内的路径，绝对路径、`..`、`~`、指向外面的符号链接都会被拒绝，子 agent 同样受限。被拒绝的调用会记在节点日志里。所以不要把网关自己的目录（里面有 `.env`）设成或放进 `GATEWAY_CWD`。
- **agent 拿不到网关的配置**：启动 Claude 时去掉了所有 `GATEWAY_*`、`ROUTER_*` 环境变量，agent 读不到节点密钥。
- **`Bash` 不受上面两条保护**：命令行没法靠检查参数来限制。加入 `Bash` 后，任何拿到密钥的人都能在这台机器上以当前用户身份执行任意命令、读写任意文件（包括网关的 `.env`），等于交出这个用户的全部权限。需要 `Bash` 时请用单独的低权限用户或容器来跑节点。
- HTTPS 加密客户端到公网入口的通信。HTTP 直连会明文传输客户密钥、对话和回复，链路上的旁观者可能读取这些内容。
- 拿到路由密钥的人可以在面板上改节点列表和更换密钥，也就能把后续对话引到别的地址。接口不会返回任何节点密钥，`nodes.json` 和 `settings.json` 以仅本人可读的权限写入。
- MCP 服务器和登录账号的 claude.ai 连接器已被禁用，不会绕过白名单。
- 会话记录写在 `~/.claude/projects/` 下，不会自动清理。
- 开了 `Bash` 时，agent 可以把命令放到后台运行，这类进程在请求结束后可能还在。
- 网关用的是这台机器上 Claude 的凭据。给其他人使用时请配置 `ANTHROPIC_API_KEY` 走 API 计费。

## 代码结构

| 文件 | 内容 |
| --- | --- |
| `src/server.ts` | HTTP 服务、鉴权、并发与超时、SSE 输出 |
| `src/agent-run.ts` | 调用 Agent SDK 的 `query()`，把多轮输出合并成一段文本流 |
| `src/messages-request.ts` | 解析校验 Messages 请求，计算对话指纹 |
| `src/conversation-index.ts` | 对话指纹的落盘映射：节点上指向 agent 会话，路由上指向节点 |
| `src/anthropic-http.ts` | 节点和路由共用的鉴权、请求读取、错误格式 |
| `src/router.ts` | 汇总路由：选节点、粘性、透传、故障转移 |
| `src/router-config.ts` | 路由的环境变量和节点列表 |
| `src/router-dashboard.html` | 路由的面板页面，单文件，无外部依赖 |
| `src/workspace-boundary.ts` | 把文件工具限制在工作目录内的钩子（`npm test` 有单元测试） |
| `src/agent-environment.ts` | 启动 Claude 时用的、去掉网关配置的环境变量 |
| `src/claude-quota.ts` | 节点读取本机 Claude 套餐额度 |
| `src/atomic-file.ts` | 原子写文件，状态和配置落盘共用 |
| `scripts/smoke.py` | 端到端回归脚本 |
| `src/gateway-config.ts` | 读取并校验环境变量 |
