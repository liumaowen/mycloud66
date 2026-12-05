# 瞬乐推广页 · 加密构建

页面里所有文字（标题、分区名、分类词、按钮文案、分辨率角标……）和本地封面图都是密文，源码里搜不到任何可读内容。改内容只需要动 `content/` 下的明文 JSON，然后重新构建。

## 目录

```
landing/
├─ xin1_formatted.html      ← 原版落地页（数据源，只读，不参与发布）
├─ content/                 ← 明文源数据（只留本机，不要上传）
│  ├─ texts.json            界面文案
│  ├─ sections.json         分区 + 视频条目 + 封面 + 三个角标
│  ├─ categories.json       分类词（首页九宫格，取原版 #tagAd 的 14 个）
│  └─ site.json             跳转地址 / 版本接口 / APK 兜底地址
├─ favicon.png                 站内 favicon
├─ covers/                  本地封面原图（可选，构建时自动加密）
├─ template/index.html      页面骨架，用 {{brand}} 这类占位符引用文案
├─ scripts/
│  ├─ build.js              构建
│  ├─ verify.js             构建后自检
│  ├─ preview.js            本地 http 预览
│  ├─ import-original.js    从原版页重建 sections.json（含三个角标）
│  └─ import-categories.js  从原版页 #tagAd 重建 categories.json
└─ dist/                    ← 发布产物（整个目录上传）
   ├─ index.html            约 49 KB
   ├─ index.html.gz         预压缩副本（20 KB，给支持 gzip_static 的服务器）
   ├─ index.html.br         预压缩副本（18 KB，给支持 brotli_static 的服务器）
   ├─ favicon.png
   └─ covers/*.js           本地封面的密文（有本地图时才出现）
```

## 常用命令

```powershell
cd E:\my\caoliu\landing

npm run refresh         # 一条龙：重抽数据 → 重抽分类 → 构建 → 自检
npm run build           # 构建（同时同步一份到 ..\shunle_landing_encrypted.html）
npm run build:dist      # 只写 dist，不同步根目录副本
npm run verify          # 自检：无明文、所有密文可解、封面都是有效图片
npm run preview         # http://127.0.0.1:5173/ 本地预览
```

## 四种常见改动

**1. 改文案（按钮、导航、搜索框、Banner…）**

编辑 `content/texts.json`，键名对应模板里的 `{{键名}}`。改完 `npm run build`。
新增一条文案时：在 `texts.json` 加键值，再在 `template/index.html` 里给对应元素写 `data-txt="{{新键名}}"`。

**2. 换视频条目 / 换封面**

编辑 `content/sections.json`：

```json
{
  "sections": [
    {
      "title": "每日放送",
      "videos": [
        {
          "title": "视频标题",
          "cover": "https://xxx/cryptedImg/a1.jpg.js",
          "resolution": "720P",
          "duration": "29:54",
          "likes": "24"
        }
      ]
    }
  ]
}
```

封面上的三个角标就是 `resolution`（右上）、`duration`（右下）、`likes`（左下，带心形图标）。任一项留空或删掉，对应角标就不渲染；三项都空则整条底栏不出现（原版的热播影视、精选短剧、社区本来就没有角标）。`category` 会渲染成标题下方的小字，同样可留空。

`cover` 有两种写法：

- **远端密文（最省事）**：直接写原站的 `https://…/xxx.jpg.js`。浏览器运行时解密，页面不需要带图。
- **本地图片**：把原图（jpg/png/webp）丢进 `covers/`，这里写文件名即可，例如 `"cover": "my-poster.jpg"`。构建时会用同一套 AES 加密成 `dist/covers/<校验和>.js`，产物里同样看不到原图。

**3. 换顶部九宫格分类**

现行 `content/categories.json` 是从原版页 `#tagAd`（分类标签块）解出来的 14 个词，顺序和原版一致，`accent` 对应原版的彩色高亮（1 粉 / 2 橙 / 3 蓝 / 4 红 / 5 绿），没有 `accent` 就是默认深灰。

```json
{
  "categories": [
    { "name": "91大神" },
    { "name": "麻豆女神", "accent": 1 }
  ]
}
```

两种更新方式：

- 原版页换了分类：`node scripts/import-categories.js` 直接覆盖重抽。
- 自己想改词：直接手写这个数组，`npm run build` 即可。注意模板只渲染前 15 个，多写的不会显示；每行 5 个，写 14 个时最后一行是 4 个。

**4. 换 logo / 换跳转地址**

- logo：覆盖 `logo.png`（建议正方形、≥64×64）。
- 跳转：`content/site.json` 里的 `h5Url`（"继续网页版访问"按钮）、`versionApi`（自动取 APK 地址）、`androidUrl`（接口失败时的兜底）。

## 发布

上传 `dist/` **整个目录**（`index.html`、`logo.png` 必传，有本地封面时 `covers/` 一起传），根路径指向 `index.html` 即可。`content/`、`template/`、`scripts/` 都不用上传。

`..\shunle_landing_encrypted.html` 是构建自动同步的副本，方便你继续用原来的文件路径；`landing/dist/index.html` 才是源头产物。

### 打开压缩传输

产物 48.7 KB，gzip 后 20.3 KB、brotli 后 18.1 KB，差 2.5 倍以上，慢服务器上收益比抠代码大得多。构建已经同时生成了 `index.html.gz` 和 `index.html.br`，按你的服务器挑一种：

- **Nginx**（推荐，直接吃预压缩文件）：
  ```
  gzip_static on;
  brotli_static on;
  ```
  没有 brotli 模块就只开 `gzip_static on;`。
- **自己写的 Node 服务**（`server.mjs` 这类）：读取时优先发 `index.html.br`/`.gz`，并在响应头带 `Content-Encoding: br` 或 `gzip`、`Vary: Accept-Encoding`；或者用 `zlib.gzipSync` 现压。
- **Cloudflare Pages / Netlify 等**：自动 brotli，`.gz`/`.br` 文件传上去放着不用也没关系，不占带宽。

如果服务器完全不做压缩，那就直接让静态目录把 `index.html.gz` 当文件下载：浏览器不会自动解。这种情况只能改服务器，或者换成会压缩的平台。

## 加密方式

| 内容 | 算法 | 页面里的样子 |
| --- | --- | --- |
| 文案 / 标题 / 分类 / 分辨率 | AES-256-CBC，每次构建随机 IV | 元素上只有 `data-txt="t9c1f3"`，密文集中在 `__MAP__`，解密后才写进 DOM |
| 本地封面图 | AES-128-CBC（key/iv 与原站一致） | `dist/covers/<hash>.js`，运行时 fetch → 解密 → Blob URL |
| 远端封面图 | 沿用原站密文 | `https://…/a1.jpg.js` |

- 解密全部用浏览器原生 **WebCrypto**（`crypto.subtle`），不再内联 crypto-js，产物里没有第三方库，体积从 96 KB 降到 48.7 KB。
- token 名由 `sha1(盐 + 明文)` 取 6 位十六进制，不含语义；相同文案共用一个 token，跨次构建保持稳定。
- 解密前 `[data-txt]{visibility:hidden}`，所以不会出现"先明文后密文"的闪烁。
- `build.js` 结束时会自检：产物里出现任何中文、未替换的 `{{占位符}}`、或 `data-txt` 找不到密文，直接构建失败（退出码 1）。

## 注意事项

- **必须 https（或 localhost）访问**。WebCrypto 只在安全上下文可用，纯 http 域名下 `crypto.subtle` 是 `undefined`，页面会只剩骨架、控制台出现 `E_ENV`。
- **必须用 http(s) 预览**。直接双击 `dist/index.html`（`file://`）时 `fetch` 会被浏览器拦，封面和文案都出不来。用 `npm run preview`。
- `content/` 是敏感明文，别提交到公开仓库、别上传到服务器。
- 换掉 `content/sections.json` 里某一项的封面后，旧的 `dist/covers/*.js` 会残留；构建不会自动清理，想要干净产物就先清空 `dist/covers/`。
- 加新分区时保持 `sections[0]` 是横滑样式（首个区块），其余走两列网格，这是模板的固定行为。
- 真正占流量的是 68 张封面图（每张解密后几十 KB，懒加载），HTML 已经不是瓶颈了。

## 排错

| 现象 | 排查 |
| --- | --- |
| 封面空白 | 控制台找 `E_IMG` / `E_HTTP_404` / `E_FMT`：地址失效，或文件不是 JPEG/PNG/WebP/GIF |
| 页面只剩骨架、文字全空 | 多半是 https 没开：控制台有 `E_ENV` 就是 `crypto.subtle` 不可用（纯 http 域名），换成 https 或 localhost |
| 文字一片空白 | `npm run verify` 会指出哪个 token 没密文；多半是模板里写了 `data-txt` 但 `texts.json` 没这个键 |
| 页面能开但按钮没反应 | `site.json` 的 `h5Url` / `versionApi` 是否为空 |
| 构建报 cover not found | `covers/` 里没有对应文件名，大小写要对 |
| 某一区块封面没有角标 | 原版这几个区块本来就不带角标（热播影视 / 精选短剧 / 社区），要显示就在 `sections.json` 里手填 `resolution` / `duration` / `likes` |

## 刷新数据（原版页更新后的标准流程）

原版页已放在 `landing\xin1_formatted.html`，脚本默认就读这个文件，不用传参数。

```powershell
cd E:\my\caoliu\landing

# 1. 覆盖原版页（网站更新后，把新的 HTML 存成这个文件名）
#    注意保留原版本身的加密，不要去解密改写它

# 2. 重抽分区/视频/封面/三个角标 -> content\sections.json
node scripts/import-original.js --apply

# 3. 重抽九宫格分类 -> content\categories.json
node scripts/import-categories.js

# 4. 构建 + 自检
node scripts/build.js
node scripts/verify.js

# 5. 本地看效果（必须走 http，file:// 会解密失败）
node scripts/preview.js
```

第 2、3、4 步可以直接用一条命令：`npm run refresh`。

想看差异再应用时，去掉 `--apply`：`node scripts/import-original.js` 只写 `content\sections.imported.json`，用编辑器对比两份 JSON，确认后再 `--apply`。

**脚本做了什么**

- `import-original.js`：解密原版 `var i` 里的标题数组和 `var t` 里的文案表；按区块切 DOM，每个区块只取自己那一组卡片，所以封面不会串区；每张卡片同时读出 `resolution` / `duration` / `likes` 三个角标。标题按区块内顺序与卡片配对，卡片比标题多时多余卡片丢弃，标题比卡片多时多余标题丢弃。
- `import-categories.js`：解密原版 `#tagAd` 那段 HTML，按顺序取标签文字和 `sc1~sc5` 高亮级别（对应 accent 1~5）。
- 两个脚本都会覆盖各自的明文 JSON；`texts.json`、`site.json`、`logo.png`、`template/` 不受影响，手工改过的文案和跳转地址不会被冲掉。

**抽完要肉眼确认的几处**

- 控制台输出的每行 `cards x titles y -> n`：`n` 就是该区块最终条数，掉落过多说明原版结构变了。
- `badges res/dur/likes`：热播影视、精选短剧、社区本来就没有角标（整图卡片 / 小列表 / 图文贴），出现 0 是正常。
- 预览页顶部九宫格词序、底部按钮跳转是否还对。

