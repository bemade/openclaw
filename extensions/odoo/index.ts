import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import { odooPlugin } from "./src/channel.js";
import { setOdooRuntime } from "./src/runtime.js";

export { odooPlugin } from "./src/channel.js";
export { setOdooRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: "odoo",
  name: "Odoo Discuss",
  description: "Odoo Discuss channel plugin — connects to Odoo messaging via WebSocket bus",
  plugin: odooPlugin as ChannelPlugin,
  setRuntime: setOdooRuntime,
});
