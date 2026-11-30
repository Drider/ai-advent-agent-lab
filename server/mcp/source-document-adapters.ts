import type { SourceDocumentAdapter } from './source-documents'

/**
 * Add tool-specific result adapters here when a server returns data that the
 * generic MCP result normalizer cannot safely turn into text documents.
 */
export const MCP_SOURCE_DOCUMENT_ADAPTERS: readonly SourceDocumentAdapter[] = []
