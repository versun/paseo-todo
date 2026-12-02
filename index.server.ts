import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  defaultReminderStatePath,
  startReminderScanner,
} from "./server/reminders";
import {
  addTodoHandler,
  editTodoHandler,
  linkTodoHandler,
  listTodosHandler,
  moveTodoHandler,
  noteTodoHandler,
  PASEO_HOME,
  removeTodoHandler,
  toggleTodoHandler,
  type PaseoApi,
} from "./server/todo";
import {
  addTodo,
  editTodo,
  linkTodo,
  listTodos,
  moveTodo,
  noteTodo,
  removeTodo,
  toggleTodo,
} from "./shared/todo";

export default function contribute(server: PluginServerContext) {
  // PluginServerContext does not expose a `paseo` handle; the scanner captures
  // one from the first RPC handler invocation. Until any client uses the
  // plugin, no reminders are armed — and the surfaces a user sets them in are
  // exactly what triggers the first RPC.
  let stopScanner: (() => Promise<void>) | null = null;
  const ensureScanner = (paseo: PaseoApi) => {
    if (stopScanner) return;
    stopScanner = startReminderScanner({
      paseo,
      notifications: server.notifications,
      // Consistent with the classification of `~/.paseo` in server/todo.ts:
      // the plugin runs on the daemon machine, so the daemon home is the
      // local default.
      statePath: defaultReminderStatePath(PASEO_HOME),
    });
  };

  const wrap = <Input, Output>(
    handler: (input: Input, context: { paseo: PaseoApi }) => Output,
  ) =>
    (input: Input, context: { paseo: PaseoApi }): Output => {
      ensureScanner(context.paseo);
      return handler(input, context);
    };

  server.handle(listTodos, wrap(listTodosHandler));
  server.handle(addTodo, wrap(addTodoHandler));
  server.handle(toggleTodo, wrap(toggleTodoHandler));
  server.handle(editTodo, wrap(editTodoHandler));
  server.handle(noteTodo, wrap(noteTodoHandler));
  server.handle(linkTodo, wrap(linkTodoHandler));
  server.handle(removeTodo, wrap(removeTodoHandler));
  server.handle(moveTodo, wrap(moveTodoHandler));
  return async () => {
    await stopScanner?.();
    stopScanner = null;
  };
}
