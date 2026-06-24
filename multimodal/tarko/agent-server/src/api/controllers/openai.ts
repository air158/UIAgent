import { Request, Response } from 'express';
import { nanoid } from 'nanoid';
import { AgentSession } from '../../core';
import { AgentModel } from '../../types';
import { getAvailableModels } from '../../utils/model-utils';

const SESSION_TTL = 30 * 60 * 1000;
const sessionCache = new Map<string, { session: AgentSession; sessionId: string; timer: NodeJS.Timeout }>();

function cleanupConversation(convId: string, server: any) {
  const entry = sessionCache.get(convId);
  if (entry) {
    clearTimeout(entry.timer);
    entry.session.cleanup().catch(() => {});
    delete server.sessions[entry.sessionId];
    sessionCache.delete(convId);
  }
}

async function getOrCreateConversationSession(server: any, convId: string): Promise<AgentSession> {
  const existing = sessionCache.get(convId);
  if (existing) {
    clearTimeout(existing.timer);
    const timer = setTimeout(() => cleanupConversation(convId, server), SESSION_TTL);
    existing.timer = timer;
    return existing.session;
  }

  const sessionId = nanoid();
  const agioProvider = server.getCustomAgioProvider?.();
  const session = new AgentSession(server, sessionId, agioProvider);
  server.sessions[sessionId] = session;

  await session.initialize();

  const timer = setTimeout(() => cleanupConversation(convId, server), SESSION_TTL);
  sessionCache.set(convId, { session, sessionId, timer });

  return session;
}

function extractUserQuery(messages: any[]): string {
  const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUserMsg) return '';
  if (typeof lastUserMsg.content === 'string') return lastUserMsg.content;
  if (Array.isArray(lastUserMsg.content)) {
    return lastUserMsg.content
      .filter((p: any) => p.type === 'text')
      .map((p: any) => p.text)
      .join('\n');
  }
  return String(lastUserMsg.content || '');
}

export async function chatCompletions(req: Request, res: Response) {
  const server = req.app.locals.server;
  const { model, messages, stream, user, max_tokens, temperature } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages is required' });
  }

  const convId = user || `anon-${nanoid(8)}`;
  const query = extractUserQuery(messages);

  if (!query) {
    return res.status(400).json({ error: 'No user message found' });
  }

  try {
    const session = await getOrCreateConversationSession(server, convId);
    const response = await session.runQuery({ input: query });

    const completionId = `chatcmpl-${nanoid(12)}`;
    const created = Math.floor(Date.now() / 1000);

    if (!response.success) {
      return res.status(500).json({
        error: response.error?.message || 'Agent execution failed',
      });
    }

    const resultText = typeof response.result === 'string'
      ? response.result
      : JSON.stringify(response.result);

    return res.json({
      id: completionId,
      object: 'chat.completion',
      created,
      model: model || 'agent',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: resultText,
          },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      error: error.message || 'Internal server error',
    });
  }
}

export async function streamingChatCompletions(req: Request, res: Response) {
  const server = req.app.locals.server;
  const { model, messages, user } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages is required' });
  }

  const convId = user || `anon-${nanoid(8)}`;
  const query = extractUserQuery(messages);

  if (!query) {
    return res.status(400).json({ error: 'No user message found' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const completionId = `chatcmpl-${nanoid(12)}`;
  const created = Math.floor(Date.now() / 1000);

  try {
    const session = await getOrCreateConversationSession(server, convId);

    res.write(`data: ${JSON.stringify({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: model || 'agent',
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    })}\n\n`);

    const eventStream = await session.runQueryStreaming({ input: query });

    for await (const event of eventStream) {
      if (res.closed) break;

      if (
        event.type === 'assistant_streaming_message' ||
        event.type === 'assistant_streaming_thinking_message'
      ) {
        const content = (event as any).message || (event as any).delta || '';
        if (content) {
          res.write(`data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: model || 'agent',
            choices: [{ index: 0, delta: { content }, finish_reason: null }],
          })}\n\n`);
        }
      } else if (event.type === 'final_answer' || event.type === 'final_answer_streaming') {
        const content = (event as any).message || (event as any).text || '';
        if (content) {
          res.write(`data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: model || 'agent',
            choices: [{ index: 0, delta: { content }, finish_reason: null }],
          })}\n\n`);
        }
      } else if (event.type === 'assistant_message') {
        const content = (event as any).message?.content || (event as any).content || '';
        if (content) {
          res.write(`data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: model || 'agent',
            choices: [{ index: 0, delta: { content }, finish_reason: null }],
          })}\n\n`);
        }
      }
    }

    res.write(`data: ${JSON.stringify({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: model || 'agent',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`);

    res.write('data: [DONE]\n\n');
  } catch (error: any) {
    if (!res.headersSent) {
      return res.status(500).json({ error: error.message || 'Streaming failed' });
    }
    res.write(`data: ${JSON.stringify({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: model || 'agent',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`);
    res.write('data: [DONE]\n\n');
  }

  if (!res.closed) {
    res.end();
  }
}

export function listModels(req: Request, res: Response) {
  const server = req.app.locals.server;
  const models: AgentModel[] = getAvailableModels(server.appConfig);

  const data = models.map((m) => ({
    id: m.id,
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: m.provider || 'agent',
    permission: [],
    root: m.id,
    parent: null,
  }));

  if (data.length === 0) {
    data.push({
      id: 'agent',
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'agent',
      permission: [],
      root: 'agent',
      parent: null,
    });
  }

  return res.json({ object: 'list', data });
}

export async function completions(req: Request, res: Response) {
  const { model, prompt, stream, max_tokens, temperature } = req.body;

  if (!prompt) {
    return res.status(400).json({ error: 'prompt is required' });
  }

  const chatReq = {
    ...req,
    body: {
      model,
      messages: [{ role: 'user' as const, content: prompt }],
      stream,
      max_tokens,
      temperature,
      user: req.body.user,
    },
  } as unknown as Request;

  if (stream) {
    return streamingChatCompletions(chatReq, res);
  }
  return chatCompletions(chatReq, res);
}
