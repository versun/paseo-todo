TODO manages task lists backed by plain Markdown `TODO.md` files on the daemon machine, with an Inbox in `~/TODO.md` and one list per project in `<project root>/TODO.md`. Because tasks live in standard Markdown files, both you and your coding agents can read and edit them directly.

Requires Paseo 0.20.0 or later (composer pills use the declarative pill API introduced in 0.20).

## Where tasks appear

- **TODO screen**: Aggregates Inbox and project lists with All, Inbox, Projects, and Reminders filters, open counts, a progress bar, and target chips for adding tasks. The sidebar item displays the total open count.
- **Explorer TODO tab**: Displays the current workspace's project list with an add field, even before `TODO.md` exists. Workspaces rooted at `~` use the Inbox list; workspaces rooted at `~/.paseo` have no list.
- **Composer pill**: Shows `TODO · N` above the chat input whenever the project has open tasks, opening a compact popover for checking tasks off. Double-click a task there to jump to the Explorer tab for editing.
- **`/todo [task]`**: Adds a task to the workspace's project list and opens the Explorer tab (run without an argument to open the tab).
- **Command Center**: Provides "Open TODO" and "Open workspace TODO" actions.

## Working with tasks

- Click the circle to check a task off. In the TODO screen or Explorer tab, click the task text — or double-click the row — to open it as a paper card and edit the title and note in place; changes save automatically.
- The card's left toolbar holds quick actions: the bell opens a floating reminder dropdown at the click position, the link toggles the workspace binding, and the trash button deletes the task (with a second click to confirm). Clicking blank space outside the card closes it (saving your edits); Esc cancels the field you are editing.
- Linked tasks display a workspace chip for one-click navigation and are marked archived once the workspace is removed.
- Long-press and drag any row to reorder it within a list or move it to another project while preserving its completion state and note.
- Completed tasks collapse under each list, and views refresh automatically every few seconds.

## Reminders

- Add `!YYYY-MM-DD HH:mm` (time optional, defaults to 09:00) anywhere in a task, in the daemon's local time: `- [ ] Submit the report !2026-12-05 09:00`.
- When a reminder comes due, the plugin sends a notification to your active desktop or web client, and as a mobile push when you are away. Tapping it opens the TODO screen.
- Tasks with a reminder show a clickable bell chip under the title with relative dates (`Today 18:00`, `Tomorrow 09:00`, `Fri 15:00`), colored red once overdue, amber within 24 hours, and muted otherwise.
- Tap the bell in the composer while adding a task, or tap the bell in an open card's toolbar (or its reminder chip) to open the reminder picker — with one-tap shortcuts (In 1 hour, This evening, Tomorrow, Next week), a month calendar, and quick/custom time controls.
- Use the **Reminders** filter on the TODO screen to review all scheduled tasks grouped into Overdue, Today, and Upcoming.
- Completed tasks never notify. Reminders fire once per task text; editing the text re-arms them. The scanner starts with the plugin (covering Inbox and cached project lists immediately, then refreshing projects once the daemon API is available), and a daemon restart re-fires missed reminders within a 24-hour grace window.

## Storage and safety

- All data stays local on the daemon host as `- [ ]` Markdown checkboxes with no external network requests.
- Indented lines beneath a task store its note; a linked workspace is saved at the top of the note as `[name](paseo:workspace:<id>)`; reminder times live inside the task text as `!YYYY-MM-DD HH:mm` tokens.
- Which reminders already fired and the cached project paths for cold-start scans are tracked in small state files under `~/.paseo/todo-plugin/`; deleting them only clears the project cache until the next sync and re-fires reminders still inside the grace window.
- `TODO.md` is created only when you add a task. Edits preserve surrounding content and line endings, and writes are rejected if the file changed on disk since the last refresh.
