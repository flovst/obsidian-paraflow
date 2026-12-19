export interface MathPreviewOwner { readonly from: number; readonly to: number }
export interface MathPreviewOwnerBox { current: MathPreviewOwner | undefined }

const previewOwners = new WeakMap<HTMLElement, MathPreviewOwner | MathPreviewOwnerBox>();

export function setMathPreviewReplacementOwner(dom: HTMLElement, owner: MathPreviewOwner | MathPreviewOwnerBox | undefined): void {
	if (owner) previewOwners.set(dom, owner);
	else previewOwners.delete(dom);
}

/** Only a replacement owns source; the active-source companion is a point widget. */
export function mathPreviewReplacementOwner(dom: HTMLElement): MathPreviewOwner | undefined {
	const entry = previewOwners.get(dom);
	if (!entry) return undefined;
	return 'current' in entry ? entry.current : entry;
}
