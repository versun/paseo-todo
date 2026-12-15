import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  createReminderScanner,
  defaultReminderStatePath,
  defaultReminderTargetsPath,
  extractCachedTargets,
  nextReminderTargetsRevision,
  syncReminderTargets,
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
  const targetsPath = defaultReminderTargetsPath(PASEO_HOME);
  // Start immediately on plugin load: before any RPC or hook supplies a
  // `paseo` handle, the scanner covers Inbox plus cached project paths, then
  // upgrades to live project enumeration as soon as `paseo` arrives.
  const scanner = createReminderScanner({
    notifications: server.notifications,
    // Consistent with the classification of `~/.paseo` in server/todo.ts:
    // the plugin runs on the daemon machine, so the daemon home is the
    // local default.
    statePath: defaultReminderStatePath(PASEO_HOME),
    targetsPath,
  });

  const stopHooks: (() => void)[] = [];
  const clearHooks = () => {
    while (stopHooks.length > 0) stopHooks.pop()?.();
  };
  const capturePaseo = (paseo: PaseoApi) => {
    clearHooks();
    scanner.setPaseo(paseo);
  };
  const observePaseo = async (_payload: unknown, context: { paseo: PaseoApi }) => {
    capturePaseo(context.paseo);
  };
  // Non-blocking observation hooks let background daemon activity upgrade the
  // scanner before any client opens the plugin UI, then unregister once captured.
  stopHooks.push(
    server.addHook("workspace.create.after", observePaseo),
    server.addHook("agent.turn.before", observePaseo),
  );

  const wrap = <Input, Output>(
    handler: (input: Input, context: { paseo: PaseoApi }) => Output,
  ) =>
    (input: Input, context: { paseo: PaseoApi }): Output => {
      capturePaseo(context.paseo);
      return handler(input, context);
    };

  server.handle(listTodos, async (input, context) => {
    capturePaseo(context.paseo);
    const targetsRevision = nextReminderTargetsRevision();
    const result = await listTodosHandler(input, context);
    await syncReminderTargets(
      targetsPath,
      extractCachedTargets(result.projects, result.inbox.canonicalPath),
      targetsRevision,
    );
    return result;
  });
  server.handle(addTodo, wrap(addTodoHandler));
  server.handle(toggleTodo, wrap(toggleTodoHandler));
  server.handle(editTodo, wrap(editTodoHandler));
  server.handle(noteTodo, wrap(noteTodoHandler));
  server.handle(linkTodo, wrap(linkTodoHandler));
  server.handle(removeTodo, wrap(removeTodoHandler));
  server.handle(moveTodo, wrap(moveTodoHandler));
  return async () => {
    clearHooks();
    await scanner.stop();
  };
}
