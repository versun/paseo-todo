# paseo-todo

[English](README.md) | **中文**

**原生融入 [Paseo](https://paseo.sh) 的纯 Markdown 任务清单。**  
一个全局收件箱（`~/TODO.md`）加每个项目独立的 `TODO.md` —— 人类可读、Git 友好、AI Agent 也能直接读写，零厂商锁定。

<p align="center">
  <img src="assets/todo-screen.png" alt="Paseo TODO 主界面汇总收件箱与各项目任务列表，支持筛选与进度条" width="100%" />
</p>
<p align="center">
  <img src="assets/todo-tab.png" alt="Explorer TODO 标签页与纯 Markdown TODO.md 双向同步及工作区绑定视图" width="49%" />
  <img src="assets/composer-pill.png" alt="聊天输入框上方的 TODO composer pill 及快捷任务浮层" width="49%" />
</p>

## 安装

需要 Paseo `>= 0.18.0`：

```bash
paseo plugin add versun/todo
```

## 核心特性

- **统一 TODO 视图** — 在一个页面汇总所有清单，支持 `All / Inbox / Projects / Reminders` 筛选、进度条与快速切换目标列表添加任务。
- **随时触手可及** — 在 **Explorer TODO 标签页**、聊天框上方 **`TODO · N` 胶囊**、`/todo [任务]` 斜杠命令和 Command Center 中无缝操作。
- **工作区一键直达** — 将任务绑定到对应 Paseo 工作区，随时一键跳转回原会话上下文。
- **顺滑编辑体验** — 支持勾选、行内编辑、多行备注，以及长按拖拽排序或跨项目移动任务。
- **提醒送达到人** — 在新建框或任务卡片中通过快捷预设、月历和时间选择器轻松设置提醒（以纯文本 `!YYYY-MM-DD HH:mm` 保存），到期自动推送桌面或移动端通知。
- **纯 Markdown 存储** — 基于标准 `- [ ]` 复选框语法，保留原文件格式与换行风格，并在并发修改时防止误写。

完整功能说明见 [OVERVIEW.md](OVERVIEW.md)。

## 开发

```bash
npm install
npm run typecheck
npm test
```

## 许可证

MIT
