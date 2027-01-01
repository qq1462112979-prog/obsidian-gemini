import { Notice } from 'obsidian';
import type { SettingDefinitionPage, SettingDefinitionRender } from 'obsidian';
import { getErrorMessage } from '../../utils/error-utils';
import { t } from '../../i18n';
import { localRagModeOf, localRagProviderOf } from '../../api/feature-routing';
import { DEFAULT_RAG_MAX_FILE_SIZE_KB } from '../../types/settings';
import type { SettingsContext } from './context';
import type { SettingWriter } from './writer-types';

function isLocalRag(ctx: SettingsContext): boolean {
	return localRagProviderOf(ctx.plugin.settings) !== null;
}

function localModeLabel(ctx: SettingsContext): string {
	return localRagModeOf(ctx.plugin.settings) === 'hybrid'
		? t('settings.rag.localModeHybrid')
		: t('settings.rag.localModeBm25');
}

/**
 * Vault search index settings sub-page (settings-redesign design doc
 * §5.4/§5.5). Ex-`settings-rag.ts`, rebuilt as declarative definitions; the
 * preset/custom-shaped imperative logic (the enable-toggle confirmation flow,
 * the exclude-folders textarea round-trip) moves into `RAG_WRITERS`, which
 * WP2 registers alongside its own `SETTING_WRITERS` (design doc §5.2/§10.2).
 */
export function vaultIndexPage(ctx: SettingsContext): SettingDefinitionPage {
	const { plugin } = ctx;

	return {
		type: 'page',
		name: t('settings.main.vaultSearchIndexName'),
		displayValue: () => {
			if (!plugin.settings.ragIndexing.enabled) return t('settings.rag.summaryOff');
			if (isLocalRag(ctx)) {
				const stats = plugin.localRagIndexing?.getStats();
				return t('settings.rag.localSummaryOn', {
					files: stats?.fileCount ?? 0,
					chunks: stats?.chunkCount ?? 0,
				});
			}
			const count = plugin.ragIndexing?.getIndexedFileCount() ?? 0;
			return t('settings.rag.summaryOn', { count });
		},
		items: [
			{
				name: t('settings.rag.privacyNoticeName'),
				desc: isLocalRag(ctx) ? t('settings.rag.localPrivacyNotice') : t('settings.rag.privacyNotice'),
			},
			{
				name: t('settings.rag.enableName'),
				desc: isLocalRag(ctx) ? t('settings.rag.localEnableDesc') : t('settings.rag.enableDesc'),
				control: { type: 'toggle', key: 'ragIndexing.enabled' },
			},
			statusRow(ctx),
			indexNameRow(ctx),
			{
				type: 'group',
				heading: t('settings.rag.whatGetsIndexedHeading'),
				visible: () => plugin.settings.ragIndexing.enabled,
				items: [
					{
						name: t('settings.rag.autoSyncName'),
						desc: t('settings.rag.autoSyncDesc'),
						control: { type: 'toggle', key: 'ragIndexing.autoSync' },
					},
					{
						name: t('settings.rag.includeAttachmentsName'),
						desc: t('settings.rag.includeAttachmentsDesc'),
						visible: () => !isLocalRag(ctx),
						control: { type: 'toggle', key: 'ragIndexing.includeAttachments' },
					},
					{
						name: t('settings.rag.excludeFoldersName'),
						desc: t('settings.rag.excludeFoldersDesc', { folders: systemFolders(ctx).join(', ') }),
						control: {
							type: 'textarea',
							key: 'ragIndexing.excludeFolders',
							placeholder: t('settings.rag.excludeFoldersPlaceholder'),
							rows: 4,
						},
					},
					{
						name: t('settings.rag.includeFoldersName'),
						desc: t('settings.rag.includeFoldersDesc'),
						visible: () => isLocalRag(ctx),
						control: {
							type: 'textarea',
							key: 'ragIndexing.includeFolders',
							placeholder: t('settings.rag.includeFoldersPlaceholder'),
							rows: 3,
						},
					},
					{
						name: t('settings.rag.excludePatternsName'),
						desc: t('settings.rag.excludePatternsDesc'),
						visible: () => isLocalRag(ctx),
						control: {
							type: 'textarea',
							key: 'ragIndexing.excludePatterns',
							placeholder: t('settings.rag.excludePatternsPlaceholder'),
							rows: 3,
						},
					},
					{
						name: t('settings.rag.excludeTagsName'),
						desc: t('settings.rag.excludeTagsDesc'),
						visible: () => isLocalRag(ctx),
						control: {
							type: 'textarea',
							key: 'ragIndexing.excludeTags',
							placeholder: t('settings.rag.excludeTagsPlaceholder'),
							rows: 2,
						},
					},
					{
						name: t('settings.rag.maxFileSizeKBName'),
						desc: t('settings.rag.maxFileSizeKBDesc'),
						visible: () => isLocalRag(ctx),
						control: {
							type: 'text',
							key: 'ragIndexing.maxFileSizeKB',
							placeholder: String(DEFAULT_RAG_MAX_FILE_SIZE_KB),
							validate: (value: string) => {
								const cleaned = value.trim().replace(/[,\s_]/g, '');
								if (!cleaned) return undefined;
								if (!/^\d+$/.test(cleaned)) return t('settings.rag.maxFileSizeKBError');
								const parsed = Number.parseInt(cleaned, 10);
								if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
									return t('settings.rag.maxFileSizeKBError');
								}
								return undefined;
							},
						},
					},
				],
			},
		],
	};
}

function systemFolders(ctx: SettingsContext): string[] {
	return [ctx.plugin.settings.historyFolder, ctx.plugin.app.vault.configDir];
}

function statusRow(ctx: SettingsContext): SettingDefinitionRender {
	const { plugin, app } = ctx;
	return {
		name: t('settings.rag.statusName'),
		visible: () => plugin.settings.ragIndexing.enabled,
		render: (setting) => {
			setting.setName(t('settings.rag.statusName'));
			if (localRagProviderOf(plugin.settings)) {
				renderLocalStatus(setting);
				return;
			}

			const hasStore = !!plugin.settings.ragIndexing.fileSearchStoreName;
			const indexCount = plugin.ragIndexing?.getIndexedFileCount() ?? 0;
			setting.setDesc(
				hasStore ? t('settings.rag.filesIndexed', { count: indexCount }) : t('settings.rag.notYetIndexed')
			);

			setting.addButton((button) => {
				button.setButtonText(t('settings.rag.reindexButton')).onClick(async () => {
					const ragIndexing = plugin.ragIndexing;
					if (!ragIndexing) {
						new Notice(t('settings.rag.serviceNotInitialized'));
						return;
					}
					button.setButtonText(t('settings.rag.indexingButton'));
					button.setDisabled(true);
					try {
						const result = await ragIndexing.indexVault((progress) => {
							button.setButtonText(`${progress.current}/${progress.total}`);
						});
						new Notice(
							t('settings.rag.indexResult', {
								indexed: result.indexed,
								skipped: result.skipped,
								failed: result.failed,
							})
						);
						ctx.tab.update();
					} catch (error) {
						new Notice(t('settings.rag.indexingFailed', { error: getErrorMessage(error) }));
					} finally {
						button.setButtonText(t('settings.rag.reindexButton'));
						button.setDisabled(false);
					}
				});
			});

			setting.addButton((button) => {
				button
					.setButtonText(t('settings.rag.deleteIndexButton'))
					.setDestructive()
					.onClick(async () => {
						const ragIndexing = plugin.ragIndexing;
						if (!ragIndexing) {
							new Notice(t('settings.rag.serviceNotInitialized'));
							return;
						}
						try {
							const { RagCleanupModal } = await import('../rag-cleanup-modal');
							const modal = new RagCleanupModal(app, (deleteData) => {
								void (async () => {
									if (!deleteData) return;
									button.setButtonText(t('settings.rag.deletingButton'));
									button.setDisabled(true);
									try {
										await ragIndexing.deleteFileSearchStore();
										new Notice(t('settings.rag.indexDeletedNotice'));
										ctx.tab.update();
									} catch (error) {
										new Notice(t('settings.rag.deleteIndexFailed', { error: getErrorMessage(error) }));
									} finally {
										button.setButtonText(t('settings.rag.deleteIndexButton'));
										button.setDisabled(false);
									}
								})();
							});
							modal.open();
						} catch (error) {
							plugin.logger.error('Failed to load RAG cleanup modal:', error);
							new Notice(t('settings.rag.openDeleteConfirmFailed', { error: getErrorMessage(error) }));
						}
					});
			});
		},
	};

	function renderLocalStatus(setting: Parameters<SettingDefinitionRender['render']>[0]): void {
		const local = plugin.localRagIndexing;
		const stats = local?.getStats();
		const mode = localModeLabel(ctx);
		if (!local) {
			setting.setDesc(t('settings.rag.serviceNotInitialized'));
		} else if (!stats || stats.fileCount === 0) {
			setting.setDesc(t('settings.rag.localStatusEmpty', { mode }));
		} else {
			setting.setDesc(
				t('settings.rag.localStatus', {
					mode,
					files: stats.fileCount,
					chunks: stats.chunkCount,
					vectors: stats.vectorCount,
				})
			);
		}

		setting.addButton((button) => {
			button.setButtonText(t('settings.rag.syncButton')).onClick(async () => {
				const service = plugin.localRagIndexing;
				if (!service) {
					new Notice(t('settings.rag.serviceNotInitialized'));
					return;
				}
				button.setButtonText(t('settings.rag.syncingButton'));
				button.setDisabled(true);
				try {
					const result = await service.syncChanges((progress) => {
						button.setButtonText(`${progress.current}/${progress.total}`);
					});
					new Notice(
						t('settings.rag.syncResult', {
							indexed: result.indexed,
							skipped: result.skipped,
							failed: result.failed,
						})
					);
					ctx.tab.update();
				} catch (error) {
					new Notice(t('settings.rag.indexingFailed', { error: getErrorMessage(error) }));
				} finally {
					button.setButtonText(t('settings.rag.syncButton'));
					button.setDisabled(false);
				}
			});
		});

		setting.addButton((button) => {
			button.setButtonText(t('settings.rag.rebuildButton')).onClick(async () => {
				const service = plugin.localRagIndexing;
				if (!service) {
					new Notice(t('settings.rag.serviceNotInitialized'));
					return;
				}
				button.setButtonText(t('settings.rag.indexingButton'));
				button.setDisabled(true);
				try {
					await service.clearIndex();
					const result = await service.indexVault((progress) => {
						button.setButtonText(`${progress.current}/${progress.total}`);
					});
					new Notice(
						t('settings.rag.indexResult', {
							indexed: result.indexed,
							skipped: result.skipped,
							failed: result.failed,
						})
					);
					ctx.tab.update();
				} catch (error) {
					new Notice(t('settings.rag.indexingFailed', { error: getErrorMessage(error) }));
				} finally {
					button.setButtonText(t('settings.rag.rebuildButton'));
					button.setDisabled(false);
				}
			});
		});

		setting.addButton((button) => {
			button
				.setButtonText(t('settings.rag.clearIndexButton'))
				.setDestructive()
				.onClick(async () => {
					const service = plugin.localRagIndexing;
					if (!service) {
						new Notice(t('settings.rag.serviceNotInitialized'));
						return;
					}
					button.setButtonText(t('settings.rag.clearingButton'));
					button.setDisabled(true);
					try {
						await service.clearIndex();
						new Notice(t('settings.rag.indexClearedNotice'));
						ctx.tab.update();
					} catch (error) {
						new Notice(t('settings.rag.deleteIndexFailed', { error: getErrorMessage(error) }));
					} finally {
						button.setButtonText(t('settings.rag.clearIndexButton'));
						button.setDisabled(false);
					}
				});
		});
	}
}

function indexNameRow(ctx: SettingsContext): SettingDefinitionRender {
	const { plugin } = ctx;
	return {
		name: t('settings.rag.storeNameName'),
		visible: () => plugin.settings.ragIndexing.enabled && localRagProviderOf(plugin.settings) === null,
		render: (setting) => {
			const storeName = plugin.settings.ragIndexing.fileSearchStoreName;
			setting.setName(t('settings.rag.storeNameName'));
			setting.setDesc(storeName ? t('settings.rag.storeNameDescAssigned') : t('settings.rag.storeNameDescPending'));
			if (!storeName) return;

			setting.addText((text) => {
				text.setValue(storeName);
				text.setDisabled(true);
			});
			setting.addButton((button) => {
				button
					.setButtonText(t('settings.rag.copyButton'))
					.setTooltip(t('settings.rag.copyTooltip'))
					.onClick(async () => {
						await navigator.clipboard.writeText(storeName);
						new Notice(t('settings.rag.storeNameCopiedNotice'));
					});
			});
		},
	};
}

/**
 * Writers for `ragIndexing.*` paths that need more than a plain assignment
 * (settings-redesign design doc §5.2). WP2 merges these into its own
 * `SETTING_WRITERS` map alongside the longest-prefix matching rule.
 */
export const RAG_WRITERS: Record<string, SettingWriter> = {
	'ragIndexing.enabled': async (plugin, _key, value) => {
		if (value === true) {
			plugin.settings.ragIndexing.enabled = true;
			return { needsUpdate: true };
		}
		if (localRagProviderOf(plugin.settings) !== null || !plugin.settings.ragIndexing.fileSearchStoreName) {
			plugin.settings.ragIndexing.enabled = false;
			return { needsUpdate: true };
		}
		// An existing store: ask whether to delete the remote data before
		// disabling. The promise resolves only when the user picks one of the
		// modal's two buttons — closing without choosing leaves the write
		// pending, i.e. rejected, exactly like the pre-redesign toggle revert.
		const deleteData = await new Promise<boolean>((resolve) => {
			void (async () => {
				try {
					const { RagCleanupModal } = await import('../rag-cleanup-modal');
					new RagCleanupModal(plugin.app, resolve).open();
				} catch (error) {
					plugin.logger.error('Failed to load RAG cleanup modal:', error);
					// The modal itself failed to load; nothing was confirmed, so
					// leave ragIndexing.enabled untouched and never resolve here —
					// the write stays rejected rather than silently disabling.
				}
			})();
		});

		try {
			if (deleteData && plugin.ragIndexing) {
				await plugin.ragIndexing.deleteFileSearchStore();
			}
			plugin.settings.ragIndexing.enabled = false;
			return { needsUpdate: true };
		} catch (error) {
			plugin.logger.error('Failed to disable RAG indexing:', error);
			return { needsUpdate: true };
		}
	},

	'ragIndexing.excludeFolders': async (plugin, _key, value) => {
		if (typeof value !== 'string') return { needsUpdate: false };
		const systemFoldersList = [plugin.settings.historyFolder, plugin.app.vault.configDir];
		plugin.settings.ragIndexing.excludeFolders = value
			.split('\n')
			.map((f) => f.trim())
			.filter((f) => f.length > 0 && !systemFoldersList.includes(f));
		return { needsUpdate: false };
	},

	'ragIndexing.includeFolders': async (plugin, _key, value) => {
		if (typeof value !== 'string') return { needsUpdate: false };
		const systemFoldersList = [plugin.settings.historyFolder, plugin.app.vault.configDir];
		plugin.settings.ragIndexing.includeFolders = value
			.split('\n')
			.map((f) => f.trim())
			.filter((f) => f.length > 0 && !systemFoldersList.includes(f));
		return { needsUpdate: false };
	},

	'ragIndexing.excludePatterns': async (plugin, _key, value) => {
		if (typeof value !== 'string') return { needsUpdate: false };
		plugin.settings.ragIndexing.excludePatterns = value
			.split('\n')
			.map((p) => p.trim())
			.filter((p) => p.length > 0);
		return { needsUpdate: false };
	},

	'ragIndexing.excludeTags': async (plugin, _key, value) => {
		if (typeof value !== 'string') return { needsUpdate: false };
		plugin.settings.ragIndexing.excludeTags = value
			.split('\n')
			.map((tag) => tag.trim())
			.filter((tag) => tag.length > 0);
		return { needsUpdate: false };
	},

	'ragIndexing.maxFileSizeKB': async (plugin, _key, value) => {
		if (typeof value === 'number') {
			if (Number.isFinite(value) && value >= 0 && value <= 100_000) {
				plugin.settings.ragIndexing.maxFileSizeKB = Math.floor(value);
			}
			return { needsUpdate: false };
		}
		if (typeof value !== 'string') return { needsUpdate: false };
		const cleaned = value.trim().replace(/[,\s_]/g, '');
		if (!cleaned) {
			plugin.settings.ragIndexing.maxFileSizeKB = DEFAULT_RAG_MAX_FILE_SIZE_KB;
			return { needsUpdate: false };
		}
		if (!/^\d+$/.test(cleaned)) return { needsUpdate: false };
		const parsed = Number.parseInt(cleaned, 10);
		if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100_000) {
			plugin.settings.ragIndexing.maxFileSizeKB = parsed;
		}
		return { needsUpdate: false };
	},
};
