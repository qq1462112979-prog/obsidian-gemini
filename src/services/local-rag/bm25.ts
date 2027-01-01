/**
 * Pure-TypeScript Okapi BM25 index with incremental add/remove and JSON
 * serialization. Defaults to k1 = 1.5, b = 0.75 and the bilingual tokenizer.
 */

import { tokenize } from './tokenizer';

export const BM25_DEFAULT_K1 = 1.5;
export const BM25_DEFAULT_B = 0.75;
export const BM25_INDEX_VERSION = 1;

export type Tokenizer = (text: string) => string[];

export interface BM25Options {
	k1?: number;
	b?: number;
	tokenizer?: Tokenizer;
}

export interface BM25Document<T = unknown> {
	id: string;
	text: string;
	metadata?: T;
}

export interface BM25SearchResult<T = unknown> {
	id: string;
	score: number;
	metadata?: T;
}

export interface SerializedBM25Index<T = unknown> {
	version: number;
	k1: number;
	b: number;
	documents: Array<{ id: string; text: string; metadata?: T }>;
}

interface InternalDocument<T> {
	id: string;
	text: string;
	metadata?: T;
	length: number;
	termFreqs: Map<string, number>;
}

export class BM25Index<T = unknown> {
	private readonly k1: number;
	private readonly b: number;
	private readonly tokenizer: Tokenizer;
	private readonly documents = new Map<string, InternalDocument<T>>();
	/** token -> (document id -> term frequency) */
	private readonly postings = new Map<string, Map<string, number>>();
	private totalTokens = 0;

	constructor(options: BM25Options = {}) {
		this.k1 = options.k1 ?? BM25_DEFAULT_K1;
		this.b = options.b ?? BM25_DEFAULT_B;
		this.tokenizer = options.tokenizer ?? tokenize;
	}

	/** Number of indexed documents. */
	get size(): number {
		return this.documents.size;
	}

	/** Number of distinct terms in the vocabulary. */
	get vocabularySize(): number {
		return this.postings.size;
	}

	/** Add a document, replacing any existing document with the same id. */
	addDocument(doc: BM25Document<T>): void {
		if (this.documents.has(doc.id)) {
			this.removeDocument(doc.id);
		}
		const tokens = this.tokenizer(doc.text);
		const termFreqs = new Map<string, number>();
		for (const token of tokens) {
			termFreqs.set(token, (termFreqs.get(token) ?? 0) + 1);
		}
		termFreqs.forEach((tf, term) => {
			let posting = this.postings.get(term);
			if (!posting) {
				posting = new Map<string, number>();
				this.postings.set(term, posting);
			}
			posting.set(doc.id, tf);
		});
		this.documents.set(doc.id, {
			id: doc.id,
			text: doc.text,
			metadata: doc.metadata,
			length: tokens.length,
			termFreqs,
		});
		this.totalTokens += tokens.length;
	}

	/** Remove a document by id. Returns true when the document existed. */
	removeDocument(id: string): boolean {
		const existing = this.documents.get(id);
		if (!existing) {
			return false;
		}
		existing.termFreqs.forEach((_tf, term) => {
			const posting = this.postings.get(term);
			if (!posting) {
				return;
			}
			posting.delete(id);
			if (posting.size === 0) {
				this.postings.delete(term);
			}
		});
		this.documents.delete(id);
		this.totalTokens -= existing.length;
		return true;
	}

	hasDocument(id: string): boolean {
		return this.documents.has(id);
	}

	getDocument(id: string): BM25Document<T> | undefined {
		const doc = this.documents.get(id);
		if (!doc) {
			return undefined;
		}
		return { id: doc.id, text: doc.text, metadata: doc.metadata };
	}

	/** Snapshot of all documents in insertion order. */
	getDocuments(): BM25Document<T>[] {
		const out: BM25Document<T>[] = [];
		this.documents.forEach((doc) => {
			out.push({ id: doc.id, text: doc.text, metadata: doc.metadata });
		});
		return out;
	}

	clear(): void {
		this.documents.clear();
		this.postings.clear();
		this.totalTokens = 0;
	}

	/** Rank documents for `query`, highest BM25 score first. */
	search(query: string, topK = 10, filter?: (doc: BM25Document<T>) => boolean): BM25SearchResult<T>[] {
		const limit = Math.max(0, Math.floor(topK));
		if (limit === 0 || this.documents.size === 0 || this.totalTokens === 0) {
			return [];
		}
		const queryTokens = this.tokenizer(query);
		if (queryTokens.length === 0) {
			return [];
		}
		const uniqueQueryTerms = Array.from(new Set(queryTokens));
		const avgLength = this.totalTokens / this.documents.size;
		const scores = new Map<string, number>();

		for (const term of uniqueQueryTerms) {
			const posting = this.postings.get(term);
			if (!posting || posting.size === 0) {
				continue;
			}
			const df = posting.size;
			const idf = Math.log(1 + (this.documents.size - df + 0.5) / (df + 0.5));
			posting.forEach((tf, docId) => {
				const doc = this.documents.get(docId);
				if (!doc) {
					return;
				}
				if (filter && !filter({ id: doc.id, text: doc.text, metadata: doc.metadata })) {
					return;
				}
				const lengthNorm = 1 - this.b + this.b * (doc.length / avgLength);
				const denominator = tf + this.k1 * lengthNorm;
				if (denominator === 0) {
					return;
				}
				const termScore = idf * ((tf * (this.k1 + 1)) / denominator);
				scores.set(docId, (scores.get(docId) ?? 0) + termScore);
			});
		}

		const results: BM25SearchResult<T>[] = [];
		scores.forEach((score, id) => {
			if (score > 0) {
				const doc = this.documents.get(id);
				if (doc) {
					results.push({ id, score, metadata: doc.metadata });
				}
			}
		});
		results.sort((a, b) => {
			if (b.score !== a.score) {
				return b.score - a.score;
			}
			return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
		});
		return results.slice(0, limit);
	}

	toJSON(): SerializedBM25Index<T> {
		return {
			version: BM25_INDEX_VERSION,
			k1: this.k1,
			b: this.b,
			documents: this.getDocuments(),
		};
	}

	serialize(): string {
		return JSON.stringify(this.toJSON());
	}

	static fromJSON<T = unknown>(data: SerializedBM25Index<T>, options: { tokenizer?: Tokenizer } = {}): BM25Index<T> {
		if (!data || typeof data !== 'object' || !Array.isArray(data.documents)) {
			throw new Error('Invalid serialized BM25 index: missing documents array');
		}
		const index = new BM25Index<T>({
			k1: typeof data.k1 === 'number' && Number.isFinite(data.k1) ? data.k1 : BM25_DEFAULT_K1,
			b: typeof data.b === 'number' && Number.isFinite(data.b) ? data.b : BM25_DEFAULT_B,
			tokenizer: options.tokenizer,
		});
		for (const doc of data.documents) {
			if (!doc || typeof doc !== 'object' || typeof doc.id !== 'string' || typeof doc.text !== 'string') {
				throw new Error('Invalid serialized BM25 index: malformed document entry');
			}
			index.addDocument({ id: doc.id, text: doc.text, metadata: doc.metadata });
		}
		return index;
	}

	static deserialize<T = unknown>(json: string, options: { tokenizer?: Tokenizer } = {}): BM25Index<T> {
		let parsed: SerializedBM25Index<T>;
		try {
			parsed = JSON.parse(json) as SerializedBM25Index<T>;
		} catch (error) {
			throw new Error(
				`Failed to parse serialized BM25 index: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		return BM25Index.fromJSON<T>(parsed, options);
	}
}
