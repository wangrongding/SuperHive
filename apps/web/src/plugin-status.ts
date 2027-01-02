import type { LocalPlugin } from "@superhive/protocol";

export type PluginStatusSource = Pick<LocalPlugin, "state" | "builtin" | "grant" | "pendingRooms"> &
  Partial<Pick<LocalPlugin, "id">>;

export function isBuiltinTesting(plugin: PluginStatusSource) {
  // 用户目录里的同名插件会覆盖内置插件，不能只看 id。
  return plugin.builtin === true && plugin.id === "testing";
}

/** 只影响展示。未配置的内置测试面板无需提醒，曾经批准过的房间仍要提示重审。 */
export function pluginDisplayState(plugin: PluginStatusSource) {
  return isBuiltinTesting(plugin) &&
    plugin.state === "needs-approval" &&
    !plugin.grant &&
    !plugin.pendingRooms?.length
    ? "optional"
    : plugin.state;
}
