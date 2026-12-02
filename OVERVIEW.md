TODO manages task lists backed by plain Markdown `TODO.md` files on the daemon machine, with an Inbox in `~/TODO.md` and one list per project in `<project root>/TODO.md`. Because tasks live in standard Markdown files, both you and your coding agents can read and edit them directly.

Requires Paseo 0.18.0 or later (reminders use the plugin notification API introduced in 0.18).

## Where tasks appear

- **TODO screen**: Aggregates Inbox and project lists with All, Inbox, Projects, and Reminders filters, open counts, a progress bar, and target chips for adding tasks. The sidebar item displays the total open count.
- **Explorer TODO tab**: Displays the current workspace's project list with an add field, even before `TODO.md` exists. Workspaces rooted at `~` use the Inbox list; workspaces rooted at `~/.paseo` have no list.
- **Composer pill**: Shows `TODO · N` above the chat input whenever the project has open tasks, opening a popover to work through tasks or jump to the Explorer tab.
- **`/todo [task]`**: Adds a task to the workspace's project list and opens the Explorer tab (run without an argument to open the tab).
- **Command Center**: Provides "Open TODO" and "Open workspace TODO" actions.

## Working with tasks

- Click the circle to check a task off, or click the text to edit it inline (Enter saves, Esc cancels).
- Click the pencil icon to edit indented notes, bind the current workspace with **Link workspace**, or **Delete** the task.
- Linked tasks display a workspace chip for one-click navigation and are marked archived once the workspace is removed.
- Long-press and drag any row to reorder it within a list or move it to another project while preserving its completion state and note.
- Completed tasks collapse under each list, and views refresh automatically every few seconds.

## Reminders

- Add `!YYYY-MM-DD HH:mm` (time optional, defaults to 09:00) anywhere in a task, in the daemon's local time: `- [ ] Submit the report !2026-12-05 09:00`.
- When a reminder comes due, the plugin sends a notification to your active desktop or web client, and as a mobile push when you are away. Tapping it opens the TODO screen.
- Tasks with a reminder show a clickable bell chip under the title with relative dates (`Today 18:00`, `Tomorrow 09:00`, `Fri 15:00`), colored red once overdue, amber within 24 hours, and muted otherwise.
- Tap the bell in the composer while adding a task, tap an existing reminder chip, or use **Remind** in the expanded details to open the reminder modal — with one-tap shortcuts (In 1 hour, This evening, Tomorrow, Next week), a month calendar, and quick/custom time controls.
- Use the **Reminders** filter on the TODO screen to review all scheduled tasks grouped into Overdue, Today, and Upcoming.
- Completed tasks never notify. Reminders fire once per task text; editing the text re-arms them. A daemon restart re-fires missed reminders within a 24-hour grace window, and the scanner starts once any client uses the plugin.

## Storage and safety

- All data stays local on the daemon host as `- [ ]` Markdown checkboxes with no external network requests.
- Indented lines beneath a task store its note; a linked workspace is saved at the top of the note as `[name](paseo:workspace:<id>)`; reminder times live inside the task text as `!YYYY-MM-DD HH:mm` tokens.
- Which reminders already fired is tracked in a small state file under `~/.paseo/todo-plugin/`; deleting it only re-fires reminders still inside the grace window.
- `TODO.md` is created only when you add a task. Edits preserve surrounding content and line endings, and writes are rejected if the file changed on disk since the last refresh.
