# 2027-01-01 根锁 87 条依赖告警清零，最低 Node 版本提到 22

方向：**维护**（依赖安全修复和运行时基线，不加功能）。运行提交 `68cd27df`，上一版 `ce5660c1`。两个代码提交：

| 提交 | 内容 |
|---|---|
| `dc53c9bc` | 23 条有支持 Node 20 的修复版，先修 |
| `ef745bb9` | 其余 64 条的修复版只支持 Node 22 以上，同时把最低版本提到 22 |

## 用户指令

- 2027-01-01：「修主项目的87条，跑全量测试后推送」。
- 剩下 64 条怎么处理，用户在三个选项里选了「最低版本提到 Node 22」。
- 推送后：「部署到生产服务器」。
- `shell/` 的 42 条告警不在这次范围内，没有动。

## 为什么提到 Node 22

- `tar` 占 62 条，修复都在 8.x，而 8.x 全系声明要求 Node 22 以上。
- `minimatch` 2 条只在 11.x 修复。verdaccio 6.8 不能配 11.x，能配的 6.11 要求 Node 22 以上。
  这也是 2026-11-02 那条 #126 当时修不了的原因。
- Node 20 在 2026 年 4 月停止官方维护，生产服务器本来就是 Node 22。

**影响**：以后发布的版本不再支持 Node 20。已经发布到 npm 的 4.0.0 不受影响。

## 改了什么

| 包 | 之前 → 现在 | 生产会加载吗 |
|---|---|---|
| `tar` | 7.5.22 → 8.2.3 | 只在运行 `gotong backup` / `gotong restore` 时 |
| `ws` | 8.21.1 → 8.23.4 | 会 |
| `axios` | 1.20.0 → 1.23.0 | 会，飞书 SDK 用 |
| `protobufjs` | 7.6.5 → 7.6.6 | 会，飞书 SDK 用 |
| `cross-spawn` | 7.0.6 → 7.1.2 | 会，MCP SDK 用；漏洞只影响 Windows |
| `@hono/node-server`（带 `hono`） | 2.1.5 → 2.1.13（4.13.13 → 4.13.28） | 会，MCP SDK 的 HTTP 服务端用，记忆出口走这里 |
| `vite` | 8.3.5 → 8.4.6 | 不会，只在开发时 |
| `verdaccio`（带 `minimatch`、`js-yaml`） | 6.8.0 → 6.11.6（7.4.9 → 11.0.33，4.3.2 → 5.5.0） | 不会，只在发包彩排时 |

`semver` 没有开放告警，是 `pnpm audit` 多查出来的，一起升到 7.8.6。

`pnpm.overrides` 的变动：

- 新增 `cross-spawn`、`protobufjs`、`semver@7`、`minimatch`。verdaccio 精确依赖 `minimatch` 11.0.10，
  那个版本又落进了更新的公告，所以抬到 `^11.0.25`。
- 删除 `js-yaml`、`uuid`、`brace-expansion@2`：新的依赖树里没有别的包用到它们。`js-yaml` 那条必须删，
  留着会把新版 verdaccio 需要的 5.x 压回 4.x。
- `postcss` 抬到 `^8.5.35`：原来的下限让 vite 拿到了比它声明范围更旧的版本。
- `@hono/node-server` 钉在 `~2.1.13`：2.2 要求 Node 22.12 以上，比仓库声明的 22 高。

跟着改的地方：根 `engines`、新增 `.nvmrc`、`Dockerfile`、`deploy/cloud-quickstart.sh`、CI 矩阵、
`gotong doctor` 的版本检查（Node 20 现在报 ✖）、`@types/node` 升到 22，以及各处写着 Node 20 的安装文档。

## 验证

- 全量测试跑了两遍：第一批改动在 Node 20 上、最终依赖在 Node 22 上，都是 11030 项通过、0 失败、9 项跳过。
- 构建、`pnpm -r typecheck`、四门、发布门、`pnpm check:first-result` 都通过；`pnpm audit` 为 0。
- 逐条拿 87 条告警的受影响范围比对新锁，没有一条还在范围内。
- **发包彩排**（`pnpm check:npx-smoke`）：36 个包逐一发布核验，`npx` 冷装 4.0.0，host healthz 正常。
  第一次因为从上游下载第三方包时连接中断而失败，用已有缓存重跑后通过。
- **备份和恢复（`tar` 8）**：`tar` 8、`tar` 7 和系统 `tar` 打的归档都能恢复，内容逐文件一致，含中文长路径。
  五种恶意归档（上级路径、绝对路径、两种符号链接、硬链接）都被拒绝，没有文件逃出临时目录，恢复目标没被动过。
- **飞书 SDK（`axios` 1.23）**：对本地假服务器走通了取令牌、发消息、500KB 文件上传，500 响应正常报错。

推送后 GitHub 把这 87 条全部标为已修复。

## 部署（2027-01-01 CST）

- 16:53 预部署数据快照：`~/backups/gotong-data-predeploy-68cd27df-20270101-165301.tar.gz`（12MB，3272 条目）。
- thin bundle `ce5660c1..68cd27df` 快进；工作区干净。`pnpm install --frozen-lockfile --prefer-offline` RC=0。
- 构建 RC=0，内存峰值 498MB，没用 swap，没有新增 root 属主文件。
- 16:55:27 重启，约 10 秒后 healthz 200；没有 error，唯一 warn 是早已存在的「workflow-assistant 无 API key
  跳过注册」；三个 agent 拉起；8 个扫描器和推送闸全部 armed，和上次启动一致；自愈台账 boot 行
  `prev:"clean"`、downMs 1275；看门狗定时器 active；飞书长连接已建立（`ws client ready`）。常驻内存 186MB。
- 生产上实际解析到：`ws` 8.23.4、`tar` 8.2.3、`cross-spawn` 7.1.2、`@hono/node-server` 2.1.13、`hono` 4.13.28、
  `axios` 1.23.0、`protobufjs` 7.6.6；Node 22.22.1，sqlite 原生模块能加载。
- 生产上的 `tar` 8 以严格模式读完了刚打的数据快照，条目数一致（只列目录，没有解压）。

**回滚**：停服务 → `git checkout ce5660c1` → `pnpm install --frozen-lockfile --prefer-offline` → 重新构建 → 重启。
不涉及数据结构和配置，快照只作保险。

## 尚未验证

- **Docker 镜像**：`Dockerfile` 换成了 `node:22-bookworm`，本机没有 `docker` 命令，没有实际构建过。
- **真实飞书收发**：生产上长连接已建立，发消息和传文件只对本地假服务器验证过。

## 开发时要注意

- 在本仓库里工作要先切到 Node 22：`nvm use` 会读 `.nvmrc`。电脑的全局默认版本没有改。
- 换 Node 大版本后，`better-sqlite3` 要重新编译：`pnpm -r rebuild better-sqlite3`。
  单独的 `pnpm rebuild better-sqlite3` 在根目录什么都不做，因为根没有直接依赖它。
