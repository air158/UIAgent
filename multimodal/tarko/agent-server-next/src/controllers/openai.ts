import { Context } from 'hono';
import { nanoid } from 'nanoid';
import type { ContextVariables } from '../types';

const SESSION_TTL = 30 * 60 * 1000;
const sessionCache = new Map<string, { session: any; sessionId: string; timer: NodeJS.Timeout }>();

function cleanupConversation(convId: string, server: any) {
  const entry = sessionCache.get(convId);
  if (entry) {
    clearTimeout(entry.timer);
    entry.session.cleanup().catch(() => {});
    server.getSessionPool().delete(entry.sessionId);
    sessionCache.delete(convId);
  }
}

async function getOrCreateConversationSession(server: any, convId: string): Promise<any> {
  const existing = sessionCache.get(convId);
  if (existing) {
    clearTimeout(existing.timer);
    const timer = setTimeout(() => cleanupConversation(convId, server), SESSION_TTL);
    existing.timer = timer;
    return existing.session;
  }

  const sessionFactory = server.getSessionFactory();
  const session = await sessionFactory.createSession({});
  const sessionId = session.id;

  const timer = setTimeout(() => cleanupConversation(convId, server), SESSION_TTL);
  sessionCache.set(convId, { session, sessionId, timer });

  return session;
}

function extractUserQuery(messages: any[]): string {
  const lastUserMsg = [...messages].reverse().find((m: any) => m.role === 'user');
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

export async function chatCompletions(c: Context<{ Variables: ContextVariables }>) {
  const server = c.get('server');
  const { model, messages, stream, user } = await c.req.json();

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return c.json({ error: 'messages is required' }, 400);
  }

  const convId = user || `anon-${nanoid(8)}`;
  const query = extractUserQuery(messages);

  if (!query) {
    return c.json({ error: 'No user message found' }, 400);
  }

  try {
    const session = await getOrCreateConversationSession(server, convId);

    if (stream) {
      return handleStreamingResponse(c, session, model, query, convId);
    }

    const response = await session.runQuery({ input: query });
    const completionId = `chatcmpl-${nanoid(12)}`;
    const created = Math.floor(Date.now() / 1000);

    if (!response.success) {
      return c.json({ error: response.error?.message || 'Agent execution failed' }, 500);
    }

    const resultText = typeof response.result === 'string'
      ? response.result
      : JSON.stringify(response.result);

    return c.json({
      id: completionId,
      object: 'chat.completion',
      created,
      model: model || 'agent',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: resultText },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  } catch (error: any) {
    return c.json({ error: error.message || 'Internal server error' }, 500);
  }
}

async function handleStreamingResponse(
  c: Context<{ Variables: ContextVariables }>,
  session: any,
  model: string | undefined,
  query: string,
  convId: string,
) {
  const completionId = `chatcmpl-${nanoid(12)}`;
  const created = Math.floor(Date.now() / 1000);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (data: any) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };

      send({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: model || 'agent',
        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
      });

      try {
        const eventStream = await session.runQueryStreaming({ input: query });

        for await (const event of eventStream) {
          if (
            event.type === 'assistant_streaming_message' ||
            event.type === 'assistant_streaming_thinking_message'
          ) {
            const content = (event as any).message || (event as any).delta || '';
            if (content) {
              send({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: model || 'agent',
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
              });
            }
          } else if (event.type === 'final_answer' || event.type === 'final_answer_streaming') {
            const content = (event as any).message || (event as any).text || '';
            if (content) {
              send({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: model || 'agent',
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
              });
            }
          } else if (event.type === 'assistant_message') {
            const content = (event as any).message?.content || (event as any).content || '';
            if (content) {
              send({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: model || 'agent',
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
              });
            }
          }
        }
      } catch (error: any) {
        console.error('Streaming error:', error);
      }

      send({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: model || 'agent',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      });

      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

export function listModels(c: Context<{ Variables: ContextVariables }>) {
  const server = c.get('server');

  const models = [
    ...(server.appConfig?.model ? [server.appConfig.model] : []),
    ...(server.appConfig?.server?.models || []),
  ].filter(
    (m: any, i: number, arr: any[]) => arr.findIndex((x: any) => x.id === m.id) === i,
  );

  const data = models.map((m: any) => ({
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

  return c.json({ object: 'list', data });
}
