const entrySelector = '.paraflow-settings-navigation > .setting-items > .setting-item';

function moveInGrid(home: HTMLElement, row: HTMLElement, key: string): boolean {
	if (!row.matches(entrySelector)) return false;
	const entries = [...home.querySelectorAll<HTMLElement>(entrySelector)];
	const index = entries.indexOf(row);
	// Both groups share the same responsive layout. Leave single-column navigation to Obsidian.
	const [first, second] = entries;
	if (index < 0 || !first || !second || first.offsetLeft === second.offsetLeft) return false;
	let next: HTMLElement | undefined;
	if (key === 'ArrowLeft' || key === 'ArrowRight') {
		const left = key === 'ArrowLeft';
		const rtl = first.offsetLeft > second.offsetLeft;
		const step = left === rtl ? 1 : -1;
		if (index % 2 === (step > 0 ? 0 : 1)) next = entries[index + step];
	} else {
		const down = key === 'ArrowDown';
		next = entries[index + (down ? 2 : -2)];
		if (!next) {
			// Leave either column through the same full-width setting.
			next = home.querySelector<HTMLElement>(down ? '[data-setting="virtualLineKeyboard"]' : '[data-setting="accentColor"]') ?? undefined;
		}
	}
	next?.focus({ preventScroll: true });
	next?.scrollIntoView({ block: 'nearest' });
	return true;
}

// Mounted on the active settings pane only. A subpage is rendered before the host attaches it.
export class SettingsNavigation {
	private lastPage = -1;

	reset(): void { this.lastPage = -1; }

	mount(anchor: HTMLElement, page: number): () => void {
		let pane: HTMLElement | null = null;
		let disposed = false;
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey ||
				!event.key.startsWith('Arrow') || !anchor.isConnected || !pane) return;
			const target = event.target as HTMLElement;
			if (target !== pane && !target.matches('.setting-item')) return;
			if (event.altKey) {
				if (event.key === 'ArrowLeft') {
					// At home the host would otherwise send focus to the sidebar.
					event.preventDefault();
					if (page >= 0 && !event.repeat) anchor.closest('.setting-page')?.querySelector<HTMLElement>('.setting-page-back-button')?.click();
				} else if (event.key === 'ArrowRight' && page < 0 && this.lastPage >= 0) {
					const entry = pane.querySelectorAll<HTMLElement>(entrySelector)[this.lastPage];
					if (!entry) return;
					event.preventDefault();
					if (event.repeat) return;
					entry.focus({ preventScroll: true });
					entry.click();
				}
			} else if (page < 0 && moveInGrid(pane, target, event.key)) {
				event.preventDefault();
			}
		};
		queueMicrotask(() => {
			if (disposed) return;
			pane = anchor.closest('.vertical-tab-content-container');
			if (page >= 0) this.lastPage = page;
			pane?.addEventListener('keydown', onKey, true);
		});
		return () => {
			disposed = true;
			pane?.removeEventListener('keydown', onKey, true);
		};
	}
}
