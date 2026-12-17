# rclone 存储 · @dyapple/dsh-rclone

把 rclone Web GUI 的 **Explorer**（包含「直输路径」和「收藏夹」）迁移成 DSH 插件：

- 右侧栏「开始」页多一张 **rclone 存储** 卡片，点开是一个可多开的标签页；
- 左侧栏同名入口打开**主面板**（宽屏列表）；
- 宿主进程直接调用本机 `rclone` CLI（`listremotes` / `lsjson` / `about`），不再启动 `rclone gui` 的 Web 服务，也不占额外端口；
- 页面是原生 React，主题、字号跟随 DSH。


## 功能

### 首页：收藏夹 + 远程列表

打开标签页/主面板先看到当前 rclone 配置里的全部远程（名称、类型、描述；不含任何密钥），以及已收藏的目录。点远程进入它的根目录，点收藏直接跳到对应路径。

### Explorer

- **路径按钮（直输路径）**：输入 `bucket/folder` 或 `remote:bucket/folder` 回车直达。即使根目录不能列出（典型场景：受限 S3 / Ceph 凭证只能访问 bucket/prefix），顶栏仍保留路径按钮、面包屑和收藏按钮，可以直接跳到有权限的目录；
- **收藏夹**：星标收藏当前目录，首页「收藏夹」里点击即可再次进入，悬停出现 `×` 移除；收藏保存在宿主的 `<DSH_HOME>/rclone/ui-state.json`，换浏览器、重启宿主都还在；
- **列表**：只列当前目录直属项，文件夹在前；可按名称 / 大小 / 修改时间点表头排序，支持筛选当前目录；点文件夹下钻，顶栏 **↑** 或 `Esc` / `Backspace` 返回上一级；刷新时保留旧列表；
- **错误恢复**：根目录或路径列不出来时，错误页会直接给出预填当前 `remote:path` 的输入框（自动聚焦）和「返回首页」按钮，顶栏的路径 / 收藏 / 刷新也仍在；
- **配额**：后端支持 `rclone about` 时在工具栏显示已用 / 总计进度条（S3 等不支持的远程不显示，不阻塞列表）；
- **主面板**：标签页右上角「在主面板打开」打开主面板并跳到当前远程/路径；主面板默认回到上次访问的位置（`ui-state.json` 的 `last`）。

### 只读边界

这一版只迁移 **浏览** 这一半：

- 不上传、不下载、不删除、不重命名、不复制/移动；
- 不包含远程配置编辑、Mounts、Serves、Transfers、Settings 页面；
- 不支持本地磁盘浏览（原 rclone GUI 的 Local 分区）；需要本地目录请用 DSH 的「文件」标签页或 `dsh-duw`。

Agent 仍然可以用 Bash 工具直接跑完整的 `rclone` 命令做写操作。

## 安装

发布后可以从 GitHub tag 安装：

```
github:dengnianchen/dsh-rclone#v0.1.0-alpha.1
```

或者让 Agent：

```text
plugin_manager action=install_bundle target=github:dengnianchen/dsh-rclone#v0.1.0-alpha.1
```

要求：DSH `0.2.2-rc.3` 或兼容版本，Node ≥ 20，本机有可用的 `rclone`（默认从 PATH 查找 `rclone`，也可在配置里改 `rclonePath`）。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `rclone` 行的 `config`（整体替换，插件补齐缺失项）：

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `<DSH_HOME>/rclone` | 收藏夹与最近访问位置的持久化目录 |
| `rclonePath` | `rclone` | rclone 可执行文件名或绝对路径 |
| `timeoutMs` | `60000` | 单次 rclone 命令超时毫秒数，1000–600000 |
| `maxOutputBytes` | `33554432` | 单次命令保留的 stdout 上限（字节） |

```yaml
- id: rclone
  name: "@dyapple/dsh-rclone"
  config:
    rclonePath: /usr/bin/rclone
    timeoutMs: 120000
```

## Agent 工具

工具和页面调用的是宿主里的同一组函数：

| 工具 | 参数 | 返回 |
|---|---|---|
| `rclone_remotes` | 无 | `remotes[]`：`name`、`type`、`description`、`source`，从不含密钥 |
| `rclone_list` | `remote`（必填）、`path`（可选，默认根目录）、`limit`（1–1000，默认 200） | `remote`、`path`、`count`、`returned`、`truncated`、`items[]`（`name`/`path`/`isDir`/`size`/`modTime`，文件夹在前） |

典型用法：`rclone_remotes` 看有哪些远程 → `rclone_list` 用受限凭证也能列出的 `bucket/prefix` 路径直接列目录；根目录报错时 `rclone_list` 会返回 rclone 的错误摘要，换 `path` 重试即可。

## 与 rclone GUI 的对应关系

| rclone GUI（rclone-web 1.2.x） | 本插件 |
|---|---|
| 独立 `rclone gui` 进程 + 两个随机端口 + 登录页 | 无额外进程/端口，走 DSH 同源路由 `/dsh-rclone/*` 与登录态 |
| 左侧 LOCAL / REMOTES 列表 | 首页「收藏夹 + 远程列表」 |
| Explorer 面包屑、逐层点击 | 面包屑 + **路径按钮直输**（`bucket/folder` 或 `remote:bucket/folder`） |
| 收藏夹（localStorage，随端口 origin 丢失） | 收藏夹持久化在宿主 `ui-state.json`，与浏览器无关 |
| 上传 / 新建目录 / 下载 / 重命名 / 删除 / 复制移动 | 未迁移（当前只读） |
| Remotes 配置、Dashboard、Mounts、Serves、Transfers、Settings | 未迁移；继续用 `rclone config`、`rclone mount` 等 CLI |

## 开发

源码直接可运行，无构建步骤：

```
index.js        宿主：rclone CLI 调用、收藏夹/最近位置持久化、路由、工具
client.js       客户端：右侧栏标签页 + 主面板
locale/         显示元数据（zh / en）
icon.svg        插件图标
```

本地检查：

```sh
cd ~/projects/dsh-plugins-dev/dsh-rclone
node --check index.js && node --check client.js
```

沙箱联调（不要重启主 DSH）：

```sh
SB=/home/dengnianchen/projects/test/dsh-sandbox
cd "$SB" && DSH_HOME="$PWD" dsh plugin --profile web install /home/dengnianchen/projects/dsh-plugins-dev/dsh-rclone
# 再把 @dyapple/dsh-rclone 加进 profiles/web/package.json 的 dsh.profile.bundles，
# 并在 cordis.patch.yml 末尾加一行 - id: rclone / name: "@dyapple/dsh-rclone" / config: {}
# 按 PID 杀掉 3098 宿主后重启，在右侧栏「开始」页的「rclone 存储」卡片试用
```

发版前检查：`node --check index.js client.js`，并在 3098 沙箱验证「首页 → 打开远程 → 路径直输 → 收藏 → 重启宿主后仍在 → 主面板跳到上次路径」；Agent 工具用一次 `rclone_remotes` + `rclone_list` 核对。

## License

MIT
