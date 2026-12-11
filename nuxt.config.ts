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
    localLlmBaseUrl: process.env.LOCAL_LLM_BASE_URL ?? 'http://127.0.0.1:11434',
    localLlmDefaultModel: process.env.LOCAL_LLM_DEFAULT_MODEL ?? 'qwen3.5:4b',
    localChatDatabasePath: process.env.LOCAL_CHAT_DATABASE_PATH ?? 'data/local-chat.sqlite',
    localRagDatabasePath: process.env.LOCAL_RAG_DATABASE_PATH ?? 'data/rag-local/index.sqlite',
    localRagEmbeddingBaseUrl: process.env.LOCAL_RAG_EMBEDDING_BASE_URL ?? '',
    localRagEmbeddingModel: process.env.LOCAL_RAG_EMBEDDING_MODEL ?? 'qwen3-embedding:0.6b',
    localRagMinSimilarity: process.env.LOCAL_RAG_MIN_SIMILARITY ?? '0.55',
    llmLogLevel: process.env.LLM_LOG_LEVEL ?? 'basic',
    llmJudgeModel: process.env.LLM_JUDGE_MODEL ?? '',
    mcpServers: process.env.MCP_SERVERS_JSON ?? '[]',
    schedulerSources: process.env.SCHEDULER_SOURCES_JSON ?? '[{"id":"clock","kind":"clock","allowedQueryKeys":[]}]',
    schedulerMcpServer: process.env.SCHEDULER_MCP_SERVER_JSON ?? '',
    schedulerEnabled: process.env.SCHEDULER_ENABLED !== 'false',
    schedulerDefaultTimezone: process.env.SCHEDULER_DEFAULT_TIMEZONE ?? 'Europe/Moscow',
    ragDatabasePath: process.env.RAG_DATABASE_PATH ?? 'data/rag/index.sqlite',
    ragEmbeddingBaseUrl: process.env.RAG_EMBEDDING_BASE_URL ?? 'https://openrouter.ai/api/v1',
    ragEmbeddingModel: process.env.RAG_EMBEDDING_MODEL ?? 'qwen/qwen3-embedding-8b',
    ragEmbeddingApiKey: process.env.RAG_EMBEDDING_API_KEY ?? '',
    ragVectorTopK: process.env.RAG_VECTOR_TOP_K ?? '20',
    ragLexicalTopK: process.env.RAG_LEXICAL_TOP_K ?? '20',
    ragCandidateTopK: process.env.RAG_CANDIDATE_TOP_K ?? '40',
    ragFinalTopK: process.env.RAG_FINAL_TOP_K ?? '5',
    ragMinSimilarity: process.env.RAG_MIN_SIMILARITY ?? '0.55',
    ragQueryRewriteEnabled: process.env.RAG_QUERY_REWRITE_ENABLED ?? 'true',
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
