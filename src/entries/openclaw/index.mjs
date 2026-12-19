// OpenClaw supplies the session and working directory on each call. A Gateway can serve many chats.
import { basename } from "node:path";
import { z } from "zod/v4";
import {
  READ_RANGE_KEYS, REPLACE_CHUNK_BYTES, REPLACE_HANDLE_LINE, REPLACE_RETURN_BYTES,
  REPLACE_TRIGGER_BYTES, SHAPE_RETURN_BYTES,
} from "../../core/contracts/constants.ts";
import { chunkText } from "../../core/index/chunk.ts";
import { selectChunksInMemory } from "../../core/index/select.ts";
import { shapeDigest } from "../../core/index/shape.ts";
import { indexText } from "../../core/index/text.ts";
import { resolveMcpProject } from "../../core/project/resolve.ts";
import { closeDb, openDb } from "../../core/store/db.ts";
import { sourceHandle } from "../../core/store/fts.ts";
import { ctxSearch } from "../../core/tools/search.ts";

const searchInput = ctxSearch.schema.pick({ queries: true, source: true, offset: true })
  .extend({ queries: ctxSearch.schema.shape.queries.min(1), source: z.string().min(1), scope: z.literal("session").optional() });

function context(cwd, ctx) {
  const project = resolveMcpProject({ cwd, env: process.env, argv: [] });
  const sessionId = JSON.stringify(["openclaw", ctx.agentId, ctx.sessionId]);
  return { project, sessionId };
}

async function compact(event, ctx) {
  const { args, cwd, result, toolName } = event;
  if (!cwd || !ctx.sessionId || event.isError || result.content.length !== 1) return;
  const { status, exitCode } = result.details ?? {};
  if ((status && status !== "completed") || (exitCode != null && exitCode !== 0)) return;
  const block = result.content[0];
  if (block.type !== "text") return;
  const bytes = Buffer.byteLength(block.text);
  if (bytes <= REPLACE_TRIGGER_BYTES) return;
  if (toolName === "read") {
    if (READ_RANGE_KEYS.some((k) => args[k] != null)) return;
    if (["SKILL.md", "AGENTS.md"].includes(basename(args.path ?? args.file_path ?? ""))) return;
  }

  const { project, sessionId } = context(cwd, ctx);
  const chunks = chunkText(block.text, "text", REPLACE_CHUNK_BYTES);
  if (!chunks.length) return;
  const intent = args.description || args.command || args.path || args.file_path || toolName;
  const preview = shapeDigest(block.text, intent, SHAPE_RETURN_BYTES)
    ?? selectChunksInMemory(chunks, intent, REPLACE_RETURN_BYTES).text;
  const db = await openDb(project);
  try {
    const label = toolName + "#" + event.toolCallId;
    const { sourceId } = indexText(db, project, sessionId, label, block.text, "text", chunks);
    const pointer = REPLACE_HANDLE_LINE("", sourceHandle(sourceId), bytes);
    const text = preview ? preview + "\n" + pointer : pointer;
    return { result: { ...result, content: [{ ...block, text }] } };
  } finally {
    closeDb(db);
  }
}

export default {
  id: "context-mode",
  register(api) {
    api.registerTool((ctx) => {
      if (!ctx.workspaceDir || !ctx.sessionId) return null;
      return {
        name: ctxSearch.name,
        label: "Search tool output",
        description: 'Search an earlier shortened result in this chat by its source ID. Use queries:[""] for the original in order and offset to continue.',
        parameters: z.toJSONSchema(searchInput, { io: "input" }),
        async execute(_id, params, signal) {
          const input = searchInput.parse(params);
          const reply = await ctxSearch.handler({ ...input, scope: "session" }, {
            ...context(ctx.workspaceDir, ctx), turn: 0, signal, protocolVersion: "",
          });
          return { content: [{ type: "text", text: reply.text }], isError: reply.isError, details: {} };
        },
      };
    }, { name: ctxSearch.name });

    api.registerAgentToolResultMiddleware(async (event, ctx) => {
      try {
        return await compact(event, ctx);
      } catch {
        // OpenClaw replaces a thrown middleware error with an error result. Keep the original instead.
        api.logger.warn("Context Mode could not index this result. Keeping the original output.");
      }
    }, { matcher: ["exec", "read"] });
  },
};
