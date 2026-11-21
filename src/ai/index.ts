// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The AI layer: embedders, chat models, tools, db.ask, MCP. Self-contained: the core loads the
 * engine on demand (dynamic import), so a database that never uses AI never loads it.
 */
export { embedders, toEmbedder, basicVector } from './embedders.js';
export type { Embedder, EmbedderInput, EmbedKind } from './embedders.js';
export { chatModels } from './chat.js';
export type { ChatModel, ChatMessage, ChatReply, ChatRequest, ToolCall, ToolSpec } from './chat.js';
export { AiError } from './errors.js';
export type { AiErrorCode } from './errors.js';
export type { HttpOptions } from './http.js';
export type { AiOptions, AiStatus, IndexStatus, GraphSearchQuery } from './engine.js';
export type { AskOptions, AskResult, AskStep } from './ask.js';
export type { ToolOptions, ToolResult, ToolSet } from './tools.js';
export { readOnlyStatement, TOOL_NAMES } from './tools.js';
export { McpServer, serveStdio, serveHttp, checkProduction, MCP_PROTOCOL_VERSION } from './mcp.js';
export type { McpOptions, HttpServeOptions } from './mcp.js';
export { installMcpConfig, mergeServer, findProjectRoot, claudeDesktopConfigPath } from './mcp-config.js';
export type { InstallResult, ProjectInstallOptions } from './mcp-config.js';
