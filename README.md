# rclone 存储 · @dyapple/dsh-rclone

把 rclone Web GUI 的 **Explorer** 迁移成 DSH 插件，并补齐日常文件管理与挂载：

- 右侧栏「开始」页的 **rclone 存储** 卡片打开标签页；
- 左侧栏同名入口打开**主面板**：沿用 rclone-gui Explorer 的版式 —— 左侧是收藏夹 + 远程入口，右侧是浏览区；
- 宿主直接调用本机 `rclone` CLI（`listremotes` / `lsjson` / `about` / `copy` 等），不启动独立 Web 服务，也不占额外端口；
- 页面是原生 React，主题、字号跟随 DSH。

## 功能

### 首页与主面板

- 标签页首页列出收藏夹和 rclone 配置里的全部远程（名称、类型、描述；不返回密钥）；
- 主面板左侧常驻收藏夹 + 远程列表，点击即在右侧打开；右侧顶栏保留品牌/面包屑、「路径」直输、↑、「收藏」、刷新；
- **「路径」按钮**接受 `bucket/folder` 或 `remote:bucket/folder`：根目录不能列出时（受限 S3 / Ceph 凭证只能访问 bucket/prefix）仍可直接跳到有权限的目录；错误页也会内联一个预填 `remote:path` 的输入框；
- **收藏夹**星标收藏当前目录，首页/主面板左侧点击即可再进入；保存在宿主 `<DSH_HOME>/rclone/ui-state.json`，与浏览器无关；
- **持久化位置**：侧边栏标签页的当前远程/路径写入 `sidebar`，主面板的写入 `last`；切换会话、关闭重开标签页或重启 DSH 后都会恢复；
- 列表只列直属项，文件夹在前；可按名称 / 大小 / 修改时间排序、筛选当前目录；`Esc` / `Backspace` 或 ↑ 返回上一级；刷新时保留旧列表；后端支持 `rclone about` 时显示配额。

### 文件与文件夹操作（Explorer 内的勾选操作栏）

勾选一项或多项（表头可全选）后出现操作栏：

| 操作 | 说明 |
|---|---|
| 上传 | 可多选本地文件，逐个流式写入当前目录（`rclone rcat`）；上传中按钮禁用 |
| 新建文件夹 | 弹窗输入名称（`rclone mkdir`） |
| 下载 | 只对文件生效，文件夹不能直接下载（`rclone cat` 流式下载，走浏览器下载） |
| 复制 / 移动 | 弹窗选择目标远程与目标目录（保持原 basename）；目录用 `copy`/`move`，文件用 `copyto`/`moveto`，移动目录带 `--delete-empty-src-dirs` |
| 重命名 | 只选中一项时可用，在当前父目录内改名（`rclone moveto`） |
| 删除 | 二次确认后删除；文件 `deletefile`，文件夹 `purge`（不可恢复） |

### 挂载

- Explorer 操作栏的 **挂载** 打开挂载对话框：列出当前活动挂载，可卸载；可填写远程、远程目录、本地挂载点（绝对路径或 `~/…`），可选只读；
- 宿主以 `rclone mount <remote>:<path> <mountPoint> --vfs-cache-mode writes [--read-only]` 启动子进程；挂载点不存在会自动创建，要求为空目录；
- 挂载随 DSH 宿主运行，**重启 DSH 后需要重新挂载**（对话框中也有说明）；
- 卸载前会先确认；卸载时先尝试 `fusermount3 -u` / `fusermount -u` / `umount` 让 rclone 优雅退出并刷新 VFS 缓存，若进程仍未退出再终止它并强制卸载。

### 插件 → rclone 存储 → 设置

在插件面板打开 **rclone 存储** 的 **设置** 页签，远程配置与 OSS 用量上下排在同一页：

- 显示 rclone 配置文件路径、可执行文件、插件数据目录；
- 列出 rclone 配置里的远程：新建、编辑、删除；
- 新建远程可选择后端类型（来自 `rclone config providers`），展示该后端非高级选项及帮助；也可以追加自定义字段；
- 编辑远程时只提交改动过的字段（`rclone config update`），避免无谓改写敏感字段；清空字段会写为空值；
- 保存/删除后 Explorer 会通过事件自动刷新远程列表；
- 需要交互式 OAuth 登录的后端会提示改用终端 `rclone config`；
- 数据库里的密钥值会出现在编辑表单中；页面只在已登录的 DSH 设置里展示。

### OSS 用量（集成自 @dyapple/dsh-oss-usage）

原来独立的 `@dyapple/dsh-oss-usage` 已并入本插件，界面与行为保持一致：

- **左侧栏底部卡片**：在用户名上方列出所有 OSS 账户的实时配额（剩余 / 总计），带已用比例进度条、悬停详情与设置按钮（不提供手动刷新按钮）；每 30 秒自动刷新，窗口重新获得焦点时也会刷新；
- **点击账户打开远程**：整行账户（含下方进度条）都是悬停和点击区域，点击会打开主面板，并跳转到对应的 rclone remote 根目录。账户名与 remote 同名时直接匹配；否则按带分隔符的唯一前缀匹配（例如 `knowledge` → `knowledge-group`）；找不到对应 remote 时在卡片内提示；
- **插件 → rclone 存储 → 设置 →「OSS 用量」区**：OSS 用量设置不再单独占用 DSH 设置导航，与远程配置放在同一页下方，不再分子标签。可修改聚合端点与刷新间隔（5–3600 秒），保存后 Host 按新地址重新读取，卡片自动跟上；下方预览当前端点返回的账户与合计；卡片右上角的设置按钮会直接打开这一页。单个账户失败只影响该行，整体失败时保留上次数据并标记过期；
- 数据由 Host 读取（上游接口没有 CORS），同源路由为 `GET /dsh-rclone/oss-usage/quota` 与 `GET|POST /dsh-rclone/oss-usage/settings`；原来的 `/api/oss-usage/*` 路径不再注册；
- 配置放在本插件的 `rclone` 行里：`ossEndpoint`（默认聚合端点）、`ossRefreshMs`（默认 30000）、`ossTimeoutMs`（默认 20000）；
- 如果 profile 里还装着原来的 `@dyapple/dsh-oss-usage`，请先移除它（否则会出现两份同样的侧栏卡片；本插件的 OSS 设置已并入 rclone 设置页）。

### Serve / 本地浏览

未实现：Serve、本地磁盘（Local）浏览、原 rclone Web GUI 的 Dashboard / Transfers / 旧版 Settings 页面未迁移。

## Agent 工具

页面与工具调用同一组宿主函数：

| 工具 | 参数 | 说明 |
|---|---|---|
| `rclone_remotes` | 无 | 列出远程（name/type/description/source，无密钥） |
| `rclone_list` | `remote`、`path?`、`limit?` | 列直属项，文件夹在前 |
| `rclone_mkdir` | `remote`、`path` | 新建文件夹 |
| `rclone_delete` | `remote`、`path`、`isDir?` | 删除文件或文件夹树（不可恢复） |
| `rclone_rename` | `remote`、`path`、`newName` | 同目录内改名 |
| `rclone_transfer` | `action`（copy/move）、`srcRemote`、`items`（`{path,isDir}` 数组）、`dstRemote`、`dstPath` | 复制/移动，保留 basename |
| `rclone_mounts` | 无 | 列出当前 DSH 宿主的活动挂载 |
| `rclone_mount` | `remote`、`path?`、`mountPoint`、`readOnly?` | 挂载到本地空目录 |
| `rclone_unmount` | `mountPoint` | 卸载 |

> DSH 0.4 起设置页迁移到插件面板：打开「插件 → rclone 存储 → 设置」。

## 安装

```
github:dengnianchen/dsh-rclone#v0.1.4
```

或让 Agent：

```text
plugin_manager action=install_bundle target=github:dengnianchen/dsh-rclone#v0.1.4
```

要求：DSH `>=0.4.0-rc.1 <0.5.0-0`，Node ≥ 20，本机有可用的 `rclone`（默认从 PATH 查找 `rclone`）；Mount 需要系统有 FUSE（Linux）或等价的 rclone mount 支持。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `rclone` 行的 `config`（整体替换，插件补齐缺失项）：

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `<DSH_HOME>/rclone` | 收藏夹与最近访问位置的持久化目录 |
| `rclonePath` | `rclone` | rclone 可执行文件名或绝对路径 |
| `timeoutMs` | `60000` | 列举/配额等单次 rclone 命令超时毫秒数，1000–600000 |
| `transferTimeoutMs` | `600000` | 上传、下载、复制、移动、删除、挂载启动的超时毫秒数，10000–3600000 |
| `maxOutputBytes` | `33554432` | 单次命令保留的 stdout 上限（字节） |
| `ossEndpoint` | 内置聚合端点 | OSS 用量端点地址（http/https），也可在「插件 → rclone 存储 → 设置 → OSS 用量」区里改 |
| `ossRefreshMs` | `30000` | OSS 用量卡片刷新间隔，5000–3600000 |
| `ossTimeoutMs` | `20000` | OSS 用量端点读取超时，2000–120000 |

## 状态与持久化

- `<DSH_HOME>/rclone/ui-state.json`：`favorites`、`last`（主面板）、`sidebar`（侧边栏标签页）；
- 挂载只在宿主内存里；宿主重启后子进程结束，挂载消失；
- 上传是请求体流式转发给 `rclone rcat`，没有额外的临时文件；下载是 `rclone cat` 流式响应。

## 开发

源码直接可运行，无构建步骤：

```
index.js        宿主：rclone CLI、文件操作、挂载、配置编辑、路由、工具
lib/oss-usage.mjs  宿主：OSS 用量端点读取、解析归一化、OSS 用量路由
client.js       客户端：侧边栏标签页、主面板、对话框、设置页、OSS 用量卡片与设置页
locale/         显示元数据（zh / en）
icon.svg        插件图标
```

本地检查：

```sh
cd ~/projects/dsh-plugins-dev/dsh-rclone
node --check index.js && node --check client.js
```

沙箱联调（不要重启主 DSH）：把插件 link 安装到 sandbox profile、登记 bundles 与 `cordis.patch.yml` 行后按 PID 重启宿主；重点回归：主面板左右分栏、上传/下载/新建目录/重命名/复制/移动/删除、真实挂载与卸载、设置页新建/编辑/删除远程、切换会话与重启宿主后侧边栏目录恢复、Agent 的 `rclone_*` 工具。

## 0.1.4

- 编辑现有 remote 时，编辑表单在该 remote 所在行原地展开，不再跳到列表顶部；新建 remote 的表单仍显示在列表上方。

## 0.1.3

- 设置页合并为一页：移除「远程配置 / OSS 用量」两个子标签，远程配置列表在上、OSS 用量设置在下同页展示；OSS 用量卡片设置按钮直接打开该页。

## 0.1.2

- 设置页迁移到插件面板「rclone 存储 → 设置」页签（`plugins.bundle.settings`，移除 `settings.section` 与设置图标）；OSS 用量仍作为其子标签，卡片设置按钮直达插件面板并切到该子标签；要求 DSH `>=0.4.0-rc.1`。

## 0.1.1

- 去掉左侧栏 OSS 用量卡片右上角的手动刷新（更新）按钮，保留自动刷新、窗口聚焦刷新与设置入口。

## 0.1.0

首个正式版：rclone Explorer（主面板与右侧栏）、文件与文件夹操作、挂载管理、DSH 设置内的远程配置编辑、OSS 用量集成（账户点击跳转 remote、OSS 设置并入 rclone 设置页），并适配 DSH `0.3.0-rc.3` 的 WebServer 路由鉴权。此前 alpha.1–alpha.11 的修复与交互调整均已包含。

## License

MIT
