import { DEFAULT_CHAT_MODEL, validateModelId } from './shared/chat'

const configuredDefaultModel = process.env.LLM_MODEL_DEFAULT?.trim()

export default defineNuxtConfig({
  srcDir: '.',
  modules: ['@nuxt/ui', '@comark/nuxt'],
  css: ['~/app/assets/css/main.css'],
  ui: {
    fonts: false,
    colorMode: false,
  },
  compatibilityDate: '2025-07-15',
  devServer: {
    port: 3535,
  },
  devtools: { enabled: false },
  runtimeConfig: {
    llmApiKey: process.env.LLM_API_KEY ?? '',
    llmBaseUrl: process.env.LLM_BASE_URL ?? '',
    llmLogLevel: process.env.LLM_LOG_LEVEL ?? 'basic',
    mcpServers: process.env.MCP_SERVERS_JSON ?? '[]',
    schedulerSources: process.env.SCHEDULER_SOURCES_JSON ?? '[{"id":"clock","kind":"clock","allowedQueryKeys":[]}]',
    schedulerMcpServer: process.env.SCHEDULER_MCP_SERVER_JSON ?? '',
    schedulerEnabled: process.env.SCHEDULER_ENABLED !== 'false',
    schedulerDefaultTimezone: process.env.SCHEDULER_DEFAULT_TIMEZONE ?? 'Europe/Moscow',
    ragDatabasePath: process.env.RAG_DATABASE_PATH ?? 'data/rag/index.sqlite',
    ragEmbeddingBaseUrl: process.env.RAG_EMBEDDING_BASE_URL ?? 'https://openrouter.ai/api/v1',
    ragEmbeddingModel: process.env.RAG_EMBEDDING_MODEL ?? 'qwen/qwen3-embedding-8b',
    ragEmbeddingApiKey: process.env.RAG_EMBEDDING_API_KEY ?? '',
    public: {
      chatDefaultModel: configuredDefaultModel
        ? validateModelId(configuredDefaultModel)
        : DEFAULT_CHAT_MODEL,
    },
  },
  typescript: {
    strict: true,
    typeCheck: true,
  },
})
