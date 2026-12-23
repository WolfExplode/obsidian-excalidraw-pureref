import type { PluginDataSection, PluginDataWriter } from "./plugin-data-writer";

/** An on/off preference with its own section in data.json. On until switched off. */
export class SwitchSetting {
	private enabled = true;
	private listeners = new Set<() => void>();
	constructor(private readonly writer: PluginDataWriter, private readonly section: PluginDataSection) {}
	async load(): Promise<void> {
		const stored = await this.writer.readSection<{ enabled?: unknown }>(this.section);
		this.enabled = typeof stored?.enabled === "boolean" ? stored.enabled : true;
	}
	getEnabled(): boolean { return this.enabled; }
	async setEnabled(enabled: boolean): Promise<void> {
		await this.writer.mutateSection(this.section, () => ({ enabled }));
		this.enabled = enabled;
		for (const listener of this.listeners) listener();
	}
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}
