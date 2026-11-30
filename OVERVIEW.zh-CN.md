TODO 以纯 Markdown 的 `TODO.md` 文件作为任务存储，全部位于 daemon 所在机器上：收件箱在 `~/TODO.md`，每个项目各有一份 `<项目根目录>/TODO.md`。由于任务就是标准的 Markdown 文件，你和你的编程 agent 都可以直接阅读和编辑它们。

需要 Paseo 0.15.4 或更高版本。

## 任务出现在哪里

- **TODO 界面**：聚合收件箱和各项目列表，提供 All、Inbox、Projects 筛选、待办数量、进度条，以及用于添加任务的目标 chips。侧边栏条目显示待办总数。
- **Explorer 的 TODO 标签页**：展示当前 workspace 所属项目的任务列表，并带有添加输入框——即使 `TODO.md` 尚不存在也可用。根目录为 `~` 的 workspace 使用收件箱列表；根目录为 `~/.paseo` 的 workspace 没有列表。
- **输入框 pill**：当项目有待办任务时，在聊天输入框上方显示 `TODO · N`，点击打开 popover 处理任务或跳转到 Explorer 标签页。
- **`/todo [任务]`**：向 workspace 所属项目的列表添加任务并打开 Explorer 标签页（不带参数则仅打开标签页）。
- **Command Center**：提供 "Open TODO" 和 "Open workspace TODO" 命令。

## 任务操作

- 点击圆圈将任务标记完成，点击任务文本可直接行内编辑（Enter 保存，Esc 取消）。
- 点击铅笔图标编辑缩进备注、通过 **Link workspace** 绑定当前 workspace，或 **Delete** 删除任务。
- 已绑定 workspace 的任务会显示 workspace chip，单击即可跳转；workspace 被移除后任务会标记为已归档。
- 长按并拖动任意行，可在列表内重新排序，或移动到其他项目（保留完成状态和备注）。
- 已完成的任务折叠在每个列表底部，界面每隔几秒自动刷新。

## 存储与安全

- 所有数据都以 `- [ ]` Markdown 复选框的形式保存在 daemon 主机本地，不发起任何外部网络请求。
- 任务下方缩进的行存放其备注；绑定的 workspace 保存在备注开头，格式为 `[名称](paseo:workspace:<id>)`。
- 只有当你添加任务时才会创建 `TODO.md`。编辑会保留文件中的其他内容和行尾格式；如果文件在上次刷新后被外部修改，写入会被拒绝。
