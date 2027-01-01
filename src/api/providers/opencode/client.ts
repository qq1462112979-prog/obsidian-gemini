/**
 * OpenCode inference implementation of the ModelApi interface.
 *
 * OpenCode speaks the OpenAI Chat Completions dialect, so this is a thin
 * subclass of `OpenAIClient` pointed at OpenCode's inference gateway. It
 * always routes requests through the CORS-free streaming Node transport and
 * tags every request with an `x-opencode-session` header.
 */

import type { GeminiPrompts } from '../../../prompts';
import type { ObsidianGemini } from '../../../types/plugin';
import { t } from '../../../i18n';
import { OpenAIClient } from '../openai/client';
import {
	OPENCODE_SESSION_HEADER,
	createOpenCodeSessionId,
	normalizeOpenCodeBaseUrl,
	type OpenCodeClientConfig,
} from './config';

export class OpenCodeClient extends OpenAIClient {
	constructor(config: OpenCodeClientConfig, prompts?: GeminiPrompts, plugin?: ObsidianGemini) {
		super(
			{
				apiKey: config.apiKey,
				baseUrl: normalizeOpenCodeBaseUrl(config.baseUrl),
				model: config.model,
				useProxyFetch: true,
				defaultHeaders: {
					...config.defaultHeaders,
					[OPENCODE_SESSION_HEADER]:
						config.defaultHeaders?.[OPENCODE_SESSION_HEADER] ?? config.sessionId ?? createOpenCodeSessionId(),
				},
			},
			prompts,
			plugin
		);
	}

	protected override get providerName(): string {
		return 'OpenCode';
	}

	protected override noModelSelectedMessage(): string {
		return t('provider.opencode.noModelSelected');
	}
}
