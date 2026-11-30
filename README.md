# 个人健康管理档案（Health）

本目录用于集中管理日常饮食、身体指标、苹果健康同步数据及体检报告，形成可持续追踪的个人健康数据库。

## 目录结构

```text
Health/
├── index.html                             # 动态健康与营养仪表盘首页（GitHub Pages 入口）
├── styles.css                             # 仪表盘样式（适配电脑端 + 手机端底部导航）
├── app.js                                 # 目标体重/体脂率动态测算与双页交互逻辑
├── data/
│   └── health_data.json                   # 页面单一数据源（后续只需更新此文件并推送即上线）
├── .github/workflows/deploy-pages.yml     # GitHub Actions 自动部署 GitHub Pages 配置
├── README.md                              # 本说明文档
├── profile.md                             # 个人基础档案、核心目标与复查清单
├── diet/                                  # 日常饮食与营养热量记录（按月归档）
│   └── 2026-11.md
├── metrics/                               # 身体指标与 Apple Health 同步数据
│   ├── body_metrics.csv                   # 体重/体脂/腰围/血压等周期追踪表
│   └── apple_health/                      # 苹果健康自动导出的 JSON/CSV 文件
├── reports/                               # 体检报告与医院检查资料（原始 PDF 已 gitignore 保护隐私）
│   ├── 2026/
│   │   └── 2026-07-16_华西医院体检报告.pdf   # 仅保存在本地，不推送至 GitHub
│   └── 2026-07-16_体检报告解读.md          # 结构化解读、异常项分级与建议
├── inbox/                                 # iCloud 新上传的待归档文件中转区（已 gitignore）
└── scripts/
    ├── sync_icloud.sh                     # 从 iCloud Drive/Health 同步到本地脚本
    ├── publish.sh                         # 一键提交并推送到 GitHub 自动上线
    └── .sync_exclude                      # 已归档至正式目录的文件清单
```

## 动态页面与 GitHub 自动上线

- **在线架构**：`index.html` + `styles.css` + `app.js` 动态读取 `data/health_data.json`。
- **自动部署**：`.github/workflows/deploy-pages.yml` 已配置在每次推送 `main` 分支时自动构建并发布到 GitHub Pages（仅打包网页与脱敏后的 `data/health_data.json`）。
- **日常更新推送**：每次记录饮食或身体指标后，运行 `./scripts/publish.sh "更新说明"`（或由 AI 助手直接提交推送），1 分钟内自动上线更新。

## iCloud 自动同步约定

- **iCloud 源目录**：`iCloud Drive / Health`（本机路径：`~/Library/Mobile Documents/com~apple~CloudDocs/Health`）
- 以后你可以直接把文件丢进 `iCloud Drive/Health`（或在其下建 `apple_health/`、`reports/` 子文件夹）：
  - `*.json`、`*.csv` 或 `apple_health/` 里的文件会自动同步到 `metrics/apple_health/`
  - `reports/` 里的文件会自动同步到 `reports/`
  - 其他新上传的 PDF / 图片等会先拉取到 `inbox/`，由我帮你阅读、解读并有序归档到对应年份目录
- **已配置 macOS 后台自动同步（LaunchAgent）**：
  - 配置文件：`~/Library/LaunchAgents/com.xt.health.icloud-sync.plist`（项目备份：[com.xt.health.icloud-sync.plist](file:///Users/XT/Project/Health/scripts/com.xt.health.icloud-sync.plist)）
  - 触发方式：监听 `iCloud Drive/Health` 目录变动（`WatchPaths`）+ 每 10 分钟兜底检查一次（`StartInterval: 600`）
  - 同步日志：[sync_icloud.log](file:///Users/XT/Project/Health/scripts/sync_icloud.log)
  - 常用命令：
    - 手动立即同步：`./scripts/sync_icloud.sh`
    - 立即触发一次后台任务：`launchctl kickstart -k gui/501/com.xt.health.icloud-sync`
    - 停用后台同步：`launchctl bootout gui/501/com.xt.health.icloud-sync`
