import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";

const { setRuntime: setOdooRuntime, getRuntime: getOdooRuntime } =
  createPluginRuntimeStore<PluginRuntime>("Odoo runtime not initialized");
export { getOdooRuntime, setOdooRuntime };
