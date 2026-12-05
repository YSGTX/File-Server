# 本地文件服务器（File-server）

类似 filebrowser 的轻量文件浏览/共享服务。**单文件、零 npm 依赖**，只需系统装有 Node.js（≥16）。

- 针对低带宽高延迟服务器（自建服务器）优化。

- 针对高码率视频优化，自带MSE播放，可自动降级为原始播放。

- 高度适用于个人博客，可使用iframe直接进行资源内联。

## 功能一览

| 能力                                   | 匿名用户 | 登录用户 |
| ------------------------------------ | ---- | ---- |
| 浏览目录、查看文件名/大小/修改时间                   | ✅    | ✅    |
| **点「播放」在新标签页打开 MSE 播放器**             | ✅    | ✅    |
| **文本 / Markdown / JSON 预览页（新标签页渲染）** | ❌    | ✅    |
| 图片：点「查看」直接开原图（raw）                   | ✅    | ✅    |
| 视频/音频/图片直链（raw，完整支持 Range）           | ✅    | ✅    |
| 浏览其他类型文件（txt 等）                      | ❌    | ✅    |
| 下载（attachment）                       | ❌    | ✅    |
| 上传（点击/拖拽，覆盖前询问）                      | ❌    | ✅    |
| 新建文件夹、重命名、删除                         | ❌    | ✅    |
| **切换根目录（可点「浏览…」弹系统选择框）**             | ❌    | ✅    |

- 默认只监听 `127.0.0.1:8787`，外部无法直连，需经反向代理对外开放。
- 删除默认送入**系统回收站**（可恢复）；
- 登录会话保持 7 天（Cookie，HttpOnly）。
- 服务自身文件（脚本/配置/日志）在浏览与 API 中均不可见、不可读写。

## MSE 播放器（v1.5 起）

点列表里的「播放」会**在新标签页**打开 `/play?path=...`，不再使用主页内嵌弹窗：

- **服务端重封装**：读出 MP4 的 `moov` 样本表（偏移/大小/解码时间/合成时间/关键帧），
  按需生成 fragmented MP4（`init` 段 + `moof/mdat` 分片），前端用 **MediaSource (MSE)** 播放。
  于是 1GB+、`moov` 在文件尾的 MP4 也不用让浏览器自己疯狂发 Range 请求探测，
  拖动进度条是直接跳到最近关键帧重新拉片，秒开秒跳。
- **分片自适应**：片长按体积封顶（一片约 12MB，高码率如 77 Mbps 会自动缩到 1–1.5 秒），
  避免一次 append 几十 MB 导致某些浏览器媒体线程卡顿；前端再按实测下载耗时动态加减片长。
  首片只有 2 秒，尽量先出画面；缓冲目标约 48MB（4–20 秒），超出后自动淘汰老数据。
- **支持范围**：MP4 / MOV / M4V 容器内的 H.264、H.265(HEVC)、AAC 等；
  会自动清洗 QuickTime 风格的 `colr/nclc`、`wave` 包装的 `esds` 等「浏览器不认」的写法。
- **默认 MSE**：点「播放」一律进 MSE；想用浏览器原生播放器，在地址后加 **`&player=ori`** 显式声明
  （例如 `/play?path=Movies/demo.mp4&player=ori`，`mse-player.html` 同样支持）。
- **自动回退**：MKV / AVI / FLV 等容器，或浏览器/系统确实不支持该编码时，同一页面自动切换成
  浏览器原生 `<video>` 播放，并在顶部黄条提示原因（可点「诊断」看具体缺哪一环）。
- **界面**：没有顶部栏（不显示文件名/关闭/切换按钮）。底部只有：进度条 + 图标化的播放/暂停、
  快退 10 秒、快进 10 秒、时间，右侧是图标化的画中画、全屏；**进度条下方只保留 MSE / 原生播放 徽标**
  （缓冲、码率等小字已去掉）。
- **快捷键**：空格/K 播放暂停，←/→ ±5 秒（Shift ±30 秒），↑/↓ 音量，F 全屏，J/L ±10 秒。
- **拖动**：拖到哪就停在哪——即使目标位置还没缓冲，进度条和计时也不会先跳回开头，
  而是停在目标处显示「正在跳转到 xx:xx…」，随后从最近关键帧续播。

> 说明：MSE 只能播放浏览器能解码的编码。HEVC 需要系统装有「HEVC 视频扩展」等解码器；
> 首次打开时 Windows 的硬解可能还没初始化，播放器会自动等几百毫秒重试，无需手动刷新。

## 预览页（文本 / Markdown / JSON / 图片）

列表里对可预览的文件会多一个入口（新标签页打开）：

| 类型                                              | 入口  | 效果                                        |
| ----------------------------------------------- | --- | ----------------------------------------- |
| `.md` / `.markdown`                             | 预览  | 渲染标题、列表、代码块、表格、引用、链接、图片                   |
| `.json`                                         | 预览  | 格式化 + 语法上色（键/字符串/数字/布尔/null），解析失败会提示并显示原文 |
| `.txt .log .csv .ini .yml .xml .html .js .py …` | 预览  | 等宽字体显示，HTML 已转义；自动识别 UTF-8 / GBK          |
| 图片（`.png .jpg .webp …`）                         | 查看  | 直接打开原图（`raw`）                             |

预览页还带「下载」「关闭」，超过 8MB 的文件只显示前 2MB 并提示下载。

## 使用步骤

1. 使用`node.exe`打开` file-server.js`
   首次运行会在脚本旁生成 `file-server.config.json`。

2. 浏览器打开 `http://localhost:8787`，用默认账号登录：
   
   - 用户名：`admin`
   - 密码：`zcy200710`

3. **强烈建议**登录后点右上角「修改密码」改掉默认密码（页面上也会一直提示，直到你改掉为止；改密后其他已登录设备自动下线）。

4. 登录后点工具栏「切换根目录」可随时修改共享目录：点 **「浏览…」** 会直接在运行服务的这台电脑上弹出
   Windows 的文件夹选择框（选完自动填好路径），也可以手动输入绝对路径或从历史下拉选择。
   **切换立即对所有用户（含匿名访客）生效并写入配置文件，重启后保持**。
   
   > 对话框弹在**服务器那台电脑**上；如果服务是以服务/后台方式运行（不在桌面会话里），对话框可能弹不出来，
   > 这时直接手输路径即可。

5. 也可以直接编辑 `file-server.config.json` 中的 `root` 改成你要共享的目录，重启服务生效。

## 配置说明（file-server.config.json）

```json
{
  "root": "C:\\Users\\YSGTX",     // 对外共享的根目录（改这里）
  "host": "127.0.0.1",            // 仅本机回环，供 nginx 转发
  "port": 8787,
  "username": "admin",            // 登录用户名（默认 admin / zcy200710）
  "sessionDays": 7,               // 会话有效期
  "anonymousMedia": true,         // 匿名是否可直链播放媒体 / 使用 MSE 播放器
  "deleteToRecycleBin": true,     // 删除进回收站（false=永久删除）
  "mediaExts": [ ... ]            // 视为媒体、可匿名播放的扩展名
}
```

> 网页里「修改密码」会自动更新配置文件；密码不存明文，存 SHA-256 加盐哈希。

## 接口一览（新增/变化）

| 接口                                                 | 说明                                              |
| -------------------------------------------------- | ----------------------------------------------- |
| `GET /play?path=...`                               | 独立播放页（默认 MSE 播放器，失败自动回退原生；加 `&player=ori` 强制原生） |
| `GET /view?path=...`                               | 预览页：Markdown 渲染、JSON 上色、纯文本转义显示（图片直接走 `raw`）    |
| `GET /api/media?path=...`                          | 媒体信息：时长/码率/轨道/编码/分片时长；非 MP4 返回 `mse:false`      |
| `GET /api/mse/init?path=...&t=<轨道>`                | 单轨 fMP4 初始化段（ftyp+moov）                         |
| `GET /api/mse/seg?path=...&t=&from=&key=&si=&dur=` | 单轨媒体分片（moof+mdat），带 `X-Seg-Start/End/Next` 头    |
| `POST /api/pickfolder`                             | 在运行服务的电脑上弹出「选择文件夹」对话框，返回选中的绝对路径                 |
| `GET /raw?path=...`                                | 原文件直链（Range，供原生回退/下载/图片）                        |

> 访问策略与 `/raw` 一致：登录用户全部放行；匿名只放行媒体扩展名（`anonymousMedia: true` 时）。
> 旧的 `/api/seekindex` 已并入新的分片逻辑，接口移除。
> 
> **安全提示**：为方便跨域使用，已移除原先「Origin 必须与 Host 一致」的 CSRF 校验，
> 现在只靠登录密码保护写操作（登录 Cookie 仍是 HttpOnly + SameSite=Lax）。
> 如果要把服务直接暴露在公网，建议配合 nginx 的 HTTPS 与访问控制。

## nginx 反向代理配置片段（例）

```nginx
server {
    listen 80;
    server_name files.example.com;          # 换成你的域名/IP

    client_max_body_size 0;                 # 上传大文件不限大小（按需调整）

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # 视频流关键：关闭缓冲，分段即时转发
        proxy_buffering off;
        proxy_request_buffering off;        # 上传直通，大文件不落盘
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
    }
}
```

> 注意：`proxy_buffering off` 保证拖动进度条时分片即时响应；`client_max_body_size 0` 允许大文件上传（也可设为如 `4g` 上限）。

## 独立播放页 mse-player.html（可放到任意站点）

`mse-player.html` 是**自包含**的 MSE 播放页（零外部依赖，单文件 HTML），可以放在博客 / 任意静态站点 /
甚至本地双击打开，通过 URL 参数连到 file-server 播放：

```
mse-player.html?server=http://192.168.1.10:8787&path=Movies/demo.mp4
```

参数：

| 参数       | 说明                                                                                   |
| -------- | ------------------------------------------------------------------------------------ |
| `server` | 文件服务地址（如 `http://127.0.0.1:8787`）。省略时用当前站点同源；`file://` 打开时默认 `http://127.0.0.1:8787` |
| `path`   | 文件在共享目录里的相对路径，含中文时请 `encodeURIComponent`                                             |
| `file`   | `path` 的别名                                                                           |
| `player` | 默认走 MSE；传 `player=ori` 时强制用浏览器原生播放器                                                  |
| `diag`   | 传 `diag=1` 直接展开诊断面板                                                                  |

调用方式：

```html
<!-- 1) iframe 嵌入（推荐，自带控件与全屏/画中画） -->
<iframe src="mse-player.html?server=http://127.0.0.1:8787&path=Movies/demo.mp4"
        style="width:100%;aspect-ratio:16/9;border:0"
        allow="autoplay; fullscreen; picture-in-picture"></iframe>

<!-- 2) 新标签页打开 -->
<a href="mse-player.html?server=http://127.0.0.1:8787&path=Movies/demo.mp4" target="_blank" rel="noopener">播放</a>

<!-- 3) 用 JS 动态拼地址 -->
<script>
  var src = 'mse-player.html?server=' + encodeURIComponent('http://127.0.0.1:8787') +
            '&path=' + encodeURIComponent(filePath);
  // location.href = src;  或塞进 iframe
</script>
```

- 跨域可以正常工作：`/api/media`、`/api/mse/init`、`/api/mse/seg` 都带
  `Access-Control-Allow-Origin: *`，并暴露了 `X-Seg-*` 响应头。
- 跨域时是**匿名身份**（不带 Cookie），只能播放 `mediaExts` 里的媒体文件；
  需要登录才能看的文件请在 file-server 同源下用 `/play?path=...` 打开。
- 播放页和 `/play` 是同一套代码，同样支持自动回退原生播放器、限速自适应分片。
- **iframe 必须带 `allow` 属性**：`allow="autoplay; fullscreen; picture-in-picture"`。
  缺 `autoplay` 会显示「点击播放」遮罩，缺 `fullscreen` / `picture-in-picture` 对应按钮无效
  （这些只影响权限，不会让播放器变成原生模式）。
  
## 常见问题：

### 关于播放器回退

页面逻辑是「默认先试 MSE，不行才回退原生」，回退后顶部会出现**常驻黄条**写明原因
（没有切换按钮，想强制原生就在地址后加 `&player=ori`）。常见的三种情况：

| 现象                           | 原因                                                                   | 怎么办                                                      |
| ---------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| 黄条：「该文件不是标准 MP4/MOV…」        | 文件是 MKV/AVI/FLV/TS 等非 MP4 容器（服务端 `mse:false`），没有 MSE 分片可用            | 只能原生播放或下载；要 MSE 得先转封装成 MP4                               |
| 黄条：「当前浏览器没有 MediaSource…」    | iPhone Safari 17.1 以下、部分 App 内置浏览器 / WebView / 老旧内核                  | 换 Chrome/Edge/系统浏览器；iOS 17.1+ 已自动使用 `ManagedMediaSource` |
| 黄条：「MSE 无法解码该编码（hvc1/av01…）」 | 浏览器不支持该编码的 MSE：Firefox 不支持 HEVC、Chrome/Edge 需系统 HEVC 扩展、老版本不支持 AV1 等 | 换支持的浏览器，或把文件转成 H.264                                     |

自查办法：**点进度条下方那个 `MSE` / `原生播放` 徽标**（或在地址后加 `&diag=1`），会弹出实时诊断面板，
列出 UA、是否支持 MediaSource/ManagedMediaSource、每条轨道的 `isTypeSupported`、
以及**实时缓冲余量 / 区间 / 已拉分片数 / 最后一片大小和耗时 / waiting 次数 / 掉帧**，
再点一次面板关闭。平板上没有开发者工具时，直接截图这个面板即可。

## 文件说明

| 文件                        | 作用                                                         |
| ------------------------- | ---------------------------------------------------------- |
| `file-server.js`          | 服务主程序（唯一必需文件）                                              |
| `mse-player.html`         | 独立 MSE 播放页（可放到任意站点/本地双击，用 `?server=&path=` 连接 file-server） |
| `file-server.config.json` | 运行后自动生成的配置                                                 |
| `file-server.log`         | 运行日志（自动生成）                                                 |

> **请求日志格式**（排查远程卡顿用）：
> 
> ```
> → #12 GET /api/mse/seg?path=Hun.mp4&t=0&from=0&key=1&dur=1  [1.2.3.4]
> ← #12 200 · 23ms · 9.70MB
> ```
> 
> `→` 是**收到请求时立刻记录**（含完整查询参数和来源 IP，能看到请求到底有没有到）；
> `←` 是响应写出后记录（状态码 / 耗时 / 字节数）；超过 5 秒还没写完的大响应每 5 秒多记一行
> `… #12 传输中 3.2MB / 9.7MB`；客户端提前断开记 `✕ #12 中断…`。
> 注意：`←` 表示服务端已把数据写出（进入套接字缓冲），**不代表对端已经收完**——远程慢时数据仍在路上，
> 所以「日志显示 23ms 完成、对方还在转圈」说明瓶颈在链路，不在服务端。
