import type { PluginDataWriter } from "./plugin-data-writer";
import { SwitchSetting } from "./switch-setting";

/** The preference is durable; worker pixels and renderer callbacks are view-owned. */
export class ImageNavigationSettings extends SwitchSetting {
	constructor(writer: PluginDataWriter) { super(writer, "imageNavigation"); }
}
