import { ColorComponent, Platform, Setting, setIcon, type SliderComponent, type TextComponent } from 'obsidian';
import type ParaFlowPlugin from '../main.js';
import type { ThemeOverrides } from '../themes/appearance.js';
import { ImportTyporaThemeModal } from '../themes/import-modal.js';
import { translate as t, type MessageKey } from './i18n.js';
import { exportTheme, openThemeFolder, reloadThemes } from './theme-actions.js';
import { openThemeLibrary } from './theme-library.js';
import { renderAccentPreview } from './accent-preview.js';

export interface ThemePageHost {
	plugin: ParaFlowPlugin;
	row(key: MessageKey, build: (setting: Setting) => unknown, disabled?: () => boolean): void;
	save(action: () => Promise<void>, refresh?: boolean): Promise<void>;
	refresh(): void;
}

const imports = new WeakMap<ParaFlowPlugin, { mapped: number; approximate: number; skipped: number }>();
const choices = (pairs: Array<[string, MessageKey]>): Record<string, string> => Object.fromEntries(pairs.map(([value, key]) => [value, t(key)]));
const modes = (): Record<string, string> => choices([['', 'preset'], ['host', 'followObsidian'], ['custom', 'custom']]);

function saveOverride(host: ThemePageHost, key: keyof ThemeOverrides, value: string | number | undefined, refresh = false): Promise<void> {
	return host.save(async () => {
		const next = { ...host.plugin.contentThemeOverrides, [key]: value };
		if (value === undefined) delete next[key];
		await host.plugin.setContentThemeOverrides(next);
	}, refresh);
}

function range(host: ThemePageHost, key: 'fontSize' | 'fontWeight' | 'width' | 'lineHeight', min: number, max: number, step: number, fallback: number): void {
	host.row(key, setting => {
		const current = host.plugin.contentThemeOverrides[key];
		const mode = current === undefined ? '' : current === 'host' ? 'host' : 'custom';
		setting.controlEl.classList.add('paraflow-setting-custom');
		let slider: SliderComponent;
		let text: TextComponent;
		const write = (input: string) => {
			const parsed = Number(input);
			const valid = input.trim() !== '' && Number.isFinite(parsed) && parsed >= min && parsed <= max && (key !== 'fontWeight' || [300, 400, 500].includes(parsed));
			const value = valid ? parsed : fallback;
			slider.setValue(value);
			if (!valid) text.setValue('');
			void saveOverride(host, key, value);
		};
		setting.addSlider(control => {
			slider = control;
			control.sliderEl.addEventListener('input', () => { text.setValue(control.sliderEl.value); });
			control.setLimits(min, max, step).setValue(typeof current === 'number' ? current : fallback).setDisabled(mode !== 'custom');
			control.onChange(value => { text.setValue(String(value)); void saveOverride(host, key, value); });
		});
		setting.addText(control => {
			text = control;
			control.inputEl.classList.add('paraflow-setting-number');
			control.inputEl.type = 'number'; control.inputEl.min = String(min); control.inputEl.max = String(max); control.inputEl.step = String(step);
			control.setPlaceholder(String(fallback)).setValue(typeof current === 'number' ? String(current) : '').setDisabled(mode !== 'custom');
			// Commit complete values, rather than resetting a number halfway through typing it.
			control.inputEl.addEventListener('change', () => write(control.inputEl.value));
		});
		setting.addDropdown(dropdown => {
			dropdown.selectEl.classList.add('paraflow-setting-mode');
			dropdown.addOptions(modes()).setValue(mode)
				.onChange(value => saveOverride(host, key, value === '' ? undefined : value === 'host' ? 'host' : fallback, true));
		});
	});
}

export function renderMarker(host: ThemePageHost): void {
	host.row('marker', setting => setting.addDropdown(dropdown => dropdown.addOptions(choices([['', 'preset'], ['layered', 'layered'], ['disc', 'disc'], ['circle', 'circle'], ['square', 'square']]))
		.setValue(host.plugin.contentThemeOverrides.marker ?? '').onChange(value => saveOverride(host, 'marker', value || undefined))));
}

export function renderThemeManagement(host: ThemePageHost): void {
	const plugin = host.plugin;
	host.row('contentTheme', setting => setting.addButton(button => {
		setIcon(button.buttonEl, 'refresh-cw');
		button.buttonEl.classList.add('clickable-icon');
		button.buttonEl.setAttribute('aria-label', t('refreshThemes'));
		button.buttonEl.title = t('refreshThemes');
		button.onClick(() => host.save(() => reloadThemes(plugin), true));
	}).addDropdown(dropdown => {
		dropdown.addOption('', t('followObsidian'));
		const nameCounts = new Map<string, number>();
		for (const theme of plugin.contentThemes) nameCounts.set(theme.name, (nameCounts.get(theme.name) ?? 0) + 1);
		for (const theme of plugin.contentThemes) {
			const duplicate = (nameCounts.get(theme.name) ?? 0) > 1;
			dropdown.addOption(theme.id, duplicate ? `${theme.name} (${theme.id.slice(-8)})` : theme.name);
		}
		dropdown.setValue(plugin.contentThemeId ?? '').onChange(id => host.save(() => plugin.setContentTheme(id || null), true));
	}).addButton(button => {
		setIcon(button.buttonEl, 'settings');
		button.buttonEl.createSpan({ text: t('themeLibrary') });
		button.buttonEl.classList.add('paraflow-theme-manager-button');
		button.onClick(() => host.save(() => openThemeLibrary(plugin)));
	}));
	host.row('importTheme', setting => {
		const summary = imports.get(plugin);
		if (summary) setting.setDesc(t('conversionSummary').replace('{mapped}', String(summary.mapped)).replace('{approximate}', String(summary.approximate)).replace('{skipped}', String(summary.skipped)));
		setting.addButton(button => button.setButtonText(t('importTheme')).onClick(() => {
			new ImportTyporaThemeModal(plugin.app, async (theme, overrides) => {
				await plugin.importContentTheme(theme, overrides);
				const counts = { mapped: 0, approximate: 0, skipped: 0 };
				for (const item of theme.diagnostics) if (item.status !== 'error') counts[item.status]++;
				imports.set(plugin, counts); host.refresh();
			}, () => plugin.contentThemes.map(theme => theme.id), async files => {
				await plugin.importContentThemePackage(files);
				host.refresh();
			}).open();
		}));
	});
	host.row('themeFiles', setting => setting
		.addButton(button => button.setButtonText(t('openThemeFolder')).setDisabled(!Platform.isDesktop).onClick(() => host.save(() => openThemeFolder(plugin))))
		.addButton(button => button.setButtonText(t('export')).setDisabled(!plugin.contentThemeId || plugin.contentThemeId === 'builtin-classic').onClick(() => host.save(async () => {
			await exportTheme(plugin, setting.settingEl.ownerDocument, plugin.contentThemeId!);
		}))));
	host.row('accentColor', setting => {
		const value = plugin.contentThemeOverrides.accentColor; const mode = value === undefined ? '' : value === 'host' ? 'host' : 'custom';
		setting.controlEl.classList.add('paraflow-setting-custom');
		const preview = renderAccentPreview(setting.controlEl, mode === '' ? 'theme' : mode, t('accentColor'));
		if (mode === 'custom') {
			preview.setCssProps({ '--paraflow-accent-preview-color': value! });
			new ColorComponent(preview).setValue(value!).onChange(input => {
				preview.setCssProps({ '--paraflow-accent-preview-color': input });
				return saveOverride(host, 'accentColor', input);
			});
		}
		setting.addDropdown(dropdown => {
			dropdown.selectEl.classList.add('paraflow-setting-mode');
			dropdown.addOptions(modes()).setValue(mode)
				.onChange(source => saveOverride(host, 'accentColor', source === '' ? undefined : source === 'host' ? 'host' : '#428bca', true));
		});
		return mode === '' ? plugin.mountAccentPreview(setting.controlEl) : undefined;
	});
}

export function renderTextAndLayout(host: ThemePageHost): void {
	const plugin = host.plugin;
	host.row('fontFamily', setting => {
		const value = plugin.contentThemeOverrides.fontFamily; const mode = value === undefined ? '' : value === 'host' ? 'host' : 'custom';
		setting.controlEl.classList.add('paraflow-setting-custom');
		setting.addText(text => {
			text.setPlaceholder('Georgia, serif').setValue(mode === 'custom' ? value! : '').setDisabled(mode !== 'custom');
			text.inputEl.addEventListener('change', () => {
				const input = text.inputEl.value.trim();
				const valid = input !== '' && input.length <= 300 && !/[;{}<>\\\r\n]|\/\*/u.test(input);
				if (!valid) text.setValue('');
				void saveOverride(host, 'fontFamily', valid ? input : 'Georgia, serif');
			});
		});
		setting.addDropdown(dropdown => {
			dropdown.selectEl.classList.add('paraflow-setting-mode');
			dropdown.addOptions(modes()).setValue(mode)
				.onChange(source => saveOverride(host, 'fontFamily', source === '' ? undefined : source === 'host' ? 'host' : 'Georgia, serif', true));
		});
	});
	range(host, 'fontSize', 10, 48, 1, 16);
	range(host, 'fontWeight', 300, 500, 100, 400);
	range(host, 'lineHeight', 1, 2.5, 0.05, 1.6);
	range(host, 'width', 320, 1600, 10, 800);
}

export function renderMetadata(host: ThemePageHost): void {
	const plugin = host.plugin;
	host.row('metadataGap', setting => {
		setting.controlEl.classList.add('paraflow-setting-custom');
		let slider: SliderComponent;
		let text: TextComponent;
		const currentGap = plugin.metadataGap ?? -6;
		setting.addSlider(control => {
			slider = control;
			control.setLimits(-150, 200, 1).setValue(currentGap);
			control.sliderEl.addEventListener('input', () => { text.setValue(control.sliderEl.value); });
			control.onChange(value => { text.setValue(String(value)); void host.save(() => plugin.setMetadataGap(value)); });
		});
		setting.addText(control => {
			text = control;
			control.inputEl.classList.add('paraflow-setting-number');
			control.inputEl.type = 'number'; control.inputEl.min = '-150'; control.inputEl.max = '200'; control.inputEl.step = '1';
			control.setPlaceholder('-6').setValue(String(currentGap));
			control.inputEl.addEventListener('change', () => {
				const parsed = Number(control.inputEl.value);
				const valid = control.inputEl.value.trim() !== '' && Number.isFinite(parsed) && parsed >= -150 && parsed <= 200;
				const value = valid ? parsed : -6;
				control.setValue(String(value)); slider.setValue(value);
				void host.save(() => plugin.setMetadataGap(value));
			});
		});
	});
	host.row('metadataLayout', setting => setting.addDropdown(dropdown => dropdown.addOptions(choices([['content', 'content'], ['native', 'native']]))
		.setValue(plugin.contentThemeOverrides.metadataLayout ?? 'content').onChange(value => saveOverride(host, 'metadataLayout', value))));
	for (const [key, max] of [['metadataPadding', 100]] as const) {
		host.row(key, setting => {
			const current = plugin.contentThemeOverrides;
			setting.controlEl.classList.add('paraflow-setting-custom');
			let slider: SliderComponent;
			let text: TextComponent;
			const setSlider = (value: number | undefined) => {
				slider.setValue(value ?? 0);
				if (value === undefined) slider.sliderEl.setAttribute('aria-valuetext', t('followObsidian'));
				else slider.sliderEl.removeAttribute('aria-valuetext');
			};
			setting.addSlider(control => {
				slider = control; control.setLimits(0, max, 1); setSlider(current[key]);
				control.sliderEl.addEventListener('input', () => {
					text.setValue(control.sliderEl.value);
					control.sliderEl.removeAttribute('aria-valuetext');
				});
				control.onChange(value => { text.setValue(String(value)); setSlider(value); void saveOverride(host, key, value); });
			});
			setting.addText(control => {
				text = control;
				control.inputEl.type = 'number'; control.inputEl.min = '0'; control.inputEl.max = String(max); control.inputEl.step = '1';
				control.inputEl.classList.add('paraflow-setting-number');
				control.setPlaceholder(t('followObsidian')).setValue(current[key]?.toString() ?? '');
				control.inputEl.addEventListener('change', () => {
					const input = control.inputEl.value; const value = Number(input);
					const valid = input.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= max;
					if (!valid) control.setValue('');
					setSlider(valid ? value : undefined);
					void saveOverride(host, key, valid ? value : undefined);
				});
			});
		});
	}
	host.row('resetAdjustments', setting => setting
		.addButton(button => button.setButtonText(t('reset'))
			.onClick(() => host.save(async () => {
				await plugin.setContentThemeOverrides(resetThemeValues(plugin.contentThemeOverrides));
				await plugin.setMetadataGap(-6);
			}, true)))
		.addButton(button => button.setButtonText(t('followObsidianAll'))
			.onClick(() => host.save(() => plugin.setContentThemeOverrides({
				...(plugin.contentThemeOverrides.marker ? { marker: plugin.contentThemeOverrides.marker } : {}),
				accentColor: 'host', fontFamily: 'host', fontSize: 'host', fontWeight: 'host',
				width: 'host', lineHeight: 'host', metadataLayout: 'native',
			}), true)))
		.addButton(button => button.setButtonText(t('followThemeAll'))
			.onClick(() => host.save(() => plugin.setContentThemeOverrides(plugin.contentThemeOverrides.marker
				? { marker: plugin.contentThemeOverrides.marker } : {}), true))));
}

function resetThemeValues(current: ThemeOverrides): ThemeOverrides {
	const next = { ...current };
	const defaults = { fontFamily: 'Georgia, serif', fontSize: 16, fontWeight: 400, width: 800, lineHeight: 1.6, accentColor: '#428bca' } as const;
	for (const key of Object.keys(defaults) as Array<keyof typeof defaults>) {
		if (current[key] !== undefined && current[key] !== 'host') Object.assign(next, { [key]: defaults[key] });
	}
	delete next.metadataLayout;
	delete next.metadataPadding;
	return next;
}
