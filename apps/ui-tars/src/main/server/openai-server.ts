import http from 'node:http';
import crypto from 'node:crypto';
import { logger } from '@main/logger';
import { SettingStore } from '@main/store/setting';
import { store } from '@main/store/create';
import { runAgent } from '@main/services/runAgent';

function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(12).toString('hex')}`;
}

const OPENAI_SERVER_PORT = Number(process.env.OPENAI_SERVER_PORT) || 5801;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | any[];
}

function extractText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') return msg.content;
      if (Array.isArray(msg.content)) {
        const texts = msg.content.filter((p: any) => p.type === 'text').map((p: any) => p.text);
        if (texts.length > 0) return texts.join('\n');
      }
    }
  }
  return '';
}

function json(res: http.ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(body);
}

function writeSSE(res: http.ServerResponse, data: unknown) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function checkAuth(req: http.IncomingMessage): boolean {
  if (!OPENAI_API_KEY) return true;
  const auth = req.headers['authorization'];
  if (!auth || !auth.startsWith('Bearer ')) return false;
  return auth.slice(7) === OPENAI_API_KEY;
}

export function startOpenAIServer(): http.Server {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!checkAuth(req)) {
      json(res, 401, { error: 'Invalid API key. Set OPENAI_API_KEY env var.' });
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const path = url.pathname;

    try {
      if (req.method === 'GET' && path === '/v1/models') {
        const settings = SettingStore.getStore();
        const data = [
          {
            id: settings.vlmModelName || 'ui-tars-agent',
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: settings.vlmProvider || 'local',
            permission: [],
            root: settings.vlmModelName || 'ui-tars-agent',
            parent: null,
          },
        ];
        json(res, 200, { object: 'list', data });
        return;
      }

      if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/v1/completions')) {
        let body = '';
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body);

        let messages: ChatMessage[];
        if (path === '/v1/completions') {
          messages = [{ role: 'user', content: parsed.prompt || '' }];
        } else {
          messages = parsed.messages || [];
        }

        if (!messages.length) {
          json(res, 400, { error: 'messages is required' });
          return;
        }

        const query = extractText(messages);
        if (!query) {
          json(res, 400, { error: 'No user message found' });
          return;
        }

        const isStream = parsed.stream === true;
        const completionId = generateId('chatcmpl');
        const created = Math.floor(Date.now() / 1000);
        const modelId = parsed.model || SettingStore.getStore().vlmModelName || 'ui-tars-agent';

        if (isStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
            'Access-Control-Allow-Origin': '*',
          });

          writeSSE(res, {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          });

          store.setState({
            abortController: new AbortController(),
            instructions: query,
            thinking: true,
            errorMsg: null,
          });

          let agentError: unknown = null;
          await runAgent(store.setState, () => store.getState()).catch((err) => {
            agentError = err;
            logger.error('[OpenAI Server] Agent error:', err);
          });

          const finalState = store.getState();
          const lastMessages = finalState.messages || [];
          const lastContent = lastMessages.length > 0
            ? lastMessages[lastMessages.length - 1]?.value || ''
            : '';

          if (agentError) {
            const errMsg = agentError instanceof Error ? agentError.message : String(agentError);
            writeSSE(res, {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelId,
              choices: [{ index: 0, delta: { content: `Agent error: ${errMsg}` }, finish_reason: null }],
            });
          } else if (lastContent && lastContent !== '<image>') {
            writeSSE(res, {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelId,
              choices: [{ index: 0, delta: { content: String(lastContent) }, finish_reason: null }],
            });
          }

          writeSSE(res, {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          });

          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          store.setState({
            abortController: new AbortController(),
            instructions: query,
            thinking: true,
            errorMsg: null,
          });

          let agentError: unknown = null;
          await runAgent(store.setState, () => store.getState()).catch((err) => {
            agentError = err;
            logger.error('[OpenAI Server] Agent error:', err);
          });

          const finalState = store.getState();
          const lastMessages = finalState.messages || [];
          let resultText = '';

          if (agentError) {
            const errMsg = agentError instanceof Error ? agentError.message : String(agentError);
            json(res, 500, { error: `Agent execution failed: ${errMsg}` });
            return;
          }

          if (lastMessages.length > 0) {
            const last = lastMessages[lastMessages.length - 1];
            resultText = last.from === 'gpt' ? last.value : '';
          }

          json(res, 200, {
            id: completionId,
            object: 'chat.completion',
            created,
            model: modelId,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: resultText || 'Task completed' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          });
        }
        return;
      }

      json(res, 404, { error: 'Not Found' });
    } catch (err: any) {
      logger.error('[OpenAI Server] Error:', err);
      if (!res.headersSent) {
        json(res, 500, { error: err.message || 'Internal server error' });
      }
    }
  });

  server.listen(OPENAI_SERVER_PORT, () => {
    logger.info(`[OpenAI Server] OpenAI-compatible API server running on http://localhost:${OPENAI_SERVER_PORT}`);
    logger.info(`[OpenAI Server] Endpoints:`);
    logger.info(`  GET  http://localhost:${OPENAI_SERVER_PORT}/v1/models`);
    logger.info(`  POST http://localhost:${OPENAI_SERVER_PORT}/v1/chat/completions`);
    logger.info(`  POST http://localhost:${OPENAI_SERVER_PORT}/v1/completions`);
  });

  return server;
}
