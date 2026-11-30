# paseo-todo

**English** | [中文](README.zh-CN.md)

**Plain Markdown `TODO.md` task lists, built right into [Paseo](https://paseo.sh).**  
One Inbox (`~/TODO.md`) plus one list per project (`<project>/TODO.md`) — human-readable, Git-friendly, and directly accessible to your coding agents with zero lock-in.

<p align="center">
  <img src="assets/todo-screen.png" alt="Paseo TODO screen aggregating Inbox and project task lists with filters and progress tracking" width="100%" />
</p>
<p align="center">
  <img src="assets/todo-tab.png" alt="Explorer TODO tab synced side-by-side with plain Markdown TODO.md and workspace linking" width="49%" />
  <img src="assets/composer-pill.png" alt="Composer TODO pill and open popover above the chat input" width="49%" />
</p>

## Install

Requires Paseo `>= 0.18.0`:

```bash
paseo plugin add versun/todo
```

## Highlights

- **Unified TODO screen** — View all lists in one place with `All / Inbox / Projects` filters, progress tracking, and quick-add target chips.
- **Always in flow** — Access the current project's tasks from the **Explorer TODO tab**, the **`TODO · N` composer pill**, `/todo [task]`, or Command Center.
- **Workspace linking** — Bind any task to a Paseo workspace and jump straight back into that session with one click.
- **Effortless editing** — Check off, inline-edit, attach notes, and long-press drag to reorder or move tasks across lists.
- **Reminders that reach you** — Add `!YYYY-MM-DD HH:mm` to any task and get a desktop or mobile push notification when it's due; tasks show clock chips colored by urgency.
- **Zero lock-in** — Reads and writes standard `- [ ]` Markdown checklists while preserving your formatting and guarding against concurrent edits.

See [OVERVIEW.md](OVERVIEW.md) for the complete reference.

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
