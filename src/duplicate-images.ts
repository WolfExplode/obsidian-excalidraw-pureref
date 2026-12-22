/** Media identity fields; geometry and placement do not affect source identity. */
export interface DuplicateMediaCandidate {
	id: string;
	type: string;
	isDeleted?: boolean;
	fileId?: string | null;
	crop?: { width: number; height: number } | null;
	customData?: Record<string, unknown>;
}

export function imageDuplicateSignature(
	element: DuplicateMediaCandidate, cropKey: string, treatCropsAsDuplicates: boolean,
): string | null {
	if (element.type !== "image" || !element.fileId) return null;
	if (treatCropsAsDuplicates) {
		const crop = element.customData?.[cropKey];
		const source = crop && typeof crop === "object" ? (crop as { sourceFileId?: unknown }).sourceFileId : undefined;
		return `image:${typeof source === "string" && source ? source : element.fileId}`;
	}
	const round = (value: number | undefined) => value === undefined ? "" : String(Math.round(value * 100) / 100);
	return `image:${element.fileId}:${round(element.crop?.width)}x${round(element.crop?.height)}`;
}

/** Embeds have no `fileId`; `mediaKeys` (embeddedMediaKeys) says what each one shows. */
function mediaDuplicateSignature(
	element: DuplicateMediaCandidate, cropKey: string, treatCropsAsDuplicates: boolean, mediaKeys: ReadonlyMap<string, string>,
): string | null {
	if (element.type !== "embeddable") return imageDuplicateSignature(element, cropKey, treatCropsAsDuplicates);
	const key = mediaKeys.get(element.id);
	return key ? `embeddable:${key}` : null;
}

/** Keep every member of repeated source groups inside the current selection only. */
export function selectedMediaWithDuplicates(
	elements: readonly DuplicateMediaCandidate[], selectedIds: Readonly<Record<string, boolean>>,
	cropKey: string, treatCropsAsDuplicates: boolean, mediaKeys: ReadonlyMap<string, string>,
): string[] {
	const selected = elements.filter(element => !element.isDeleted && selectedIds[element.id]);
	const keyed = selected.map(element => ({
		id: element.id, signature: mediaDuplicateSignature(element, cropKey, treatCropsAsDuplicates, mediaKeys),
	}));
	const counts = new Map<string, number>();
	for (const { signature } of keyed) {
		if (signature) counts.set(signature, (counts.get(signature) ?? 0) + 1);
	}
	return keyed.filter(({ signature }) => signature && counts.get(signature)! > 1).map(({ id }) => id);
}

/** Delete later selected copies, keeping the first live element of each source in Board order. */
export function selectedDuplicateMediaIdsToDelete(
	elements: readonly DuplicateMediaCandidate[], selectedIds: Readonly<Record<string, boolean>>,
	cropKey: string, treatCropsAsDuplicates: boolean, mediaKeys: ReadonlyMap<string, string>,
): string[] {
	const seen = new Set<string>();
	const duplicates: string[] = [];
	for (const element of elements) {
		if (element.isDeleted || !selectedIds[element.id]) continue;
		const signature = mediaDuplicateSignature(element, cropKey, treatCropsAsDuplicates, mediaKeys);
		if (!signature) continue;
		if (seen.has(signature)) duplicates.push(element.id);
		else seen.add(signature);
	}
	return duplicates;
}
