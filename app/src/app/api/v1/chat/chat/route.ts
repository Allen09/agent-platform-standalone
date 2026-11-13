import { queryDb } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { extractProposal } from '@/kernel/proposal';
import { ensureKernelBooted } from '@/scenarios/bootstrap';
import { chatCompletionStream, type ChatMessage as GatewayChatMessage } from '@/lib/litellm';

export const runtime = 'nodejs';

interface GatewayMessage {
  role: string;
  content: string;
}

// 生成短 ID
function genId(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

// POST /api/v1/chat/chat - 流式对话（SSE）
export async function POST(request: Request) {
  let sessionId = '';
  let model = 'default-model';
  let userMessage = '';

  try {
    const body = await request.json();
    sessionId = body.session_id;
    userMessage = body.message || '';
    const proposalScenarioKey =
      typeof body.proposal_scenario_key === 'string' ? body.proposal_scenario_key.trim() : '';
    const proposalAutoArbitrate = body.proposal_auto_arbitrate !== false;

    if (!sessionId) {
      return new Response(
        JSON.stringify({ code: 1, msg: 'session_id 不能为空', data: null }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (!userMessage.trim()) {
      return new Response(
        JSON.stringify({ code: 1, msg: '消息内容不能为空', data: null }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // 1. 校验会话存在并读取 model + system_prompt
    const sessionRes = await queryDb(
      'SELECT id, title, model, system_prompt FROM chat_sessions WHERE id = $1',
      [sessionId],
    );
    if (sessionRes.rows.length === 0) {
      return new Response(
        JSON.stringify({ code: 404, msg: '会话不存在', data: null }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const sessionRow = sessionRes.rows[0] as Record<string, unknown>;
    model = body.model || (sessionRow.model as string) || 'default-model';
    const systemPrompt = body.system_prompt !== undefined
      ? body.system_prompt
      : (sessionRow.system_prompt as string) || '';

    // 2. 写入用户消息
    const userMsgId = genId('msg');
    await queryDb(
      `INSERT INTO chat_messages (id, session_id, role, content, model)
       VALUES ($1, $2, 'user', $3, $4)`,
      [userMsgId, sessionId, userMessage, model],
    );

    // 3. 读取历史消息（最近 20 条，不含当前用户消息）
    const historyRes = await queryDb(
      `SELECT role, content FROM (
         SELECT role, content, created_at FROM chat_messages
         WHERE session_id = $1 AND id != $2
         ORDER BY created_at DESC LIMIT 19
       ) t ORDER BY created_at ASC`,
      [sessionId, userMsgId],
    );
    const historyMsgs = (historyRes.rows as GatewayMessage[]);

    const messages: GatewayChatMessage[] = [];
    if (systemPrompt.trim()) {
      messages.push({ role: 'system', content: systemPrompt.trim() });
    }
    messages.push(...historyMsgs.map((m) => ({ role: m.role as GatewayChatMessage['role'], content: m.content })));
    messages.push({ role: 'user', content: userMessage });

    // 4. 调用流式接口（记账时带上调用人/团队）
    const currentUser = await getCurrentUser(request).catch(() => null);
    const startTime = Date.now();
    const gwResult = await chatCompletionStream(model, messages, {
      source: 'chat',
      userId: currentUser?.id,
      teamId: currentUser?.team_id ?? undefined,
    });

    if (!gwResult.success || !gwResult.stream) {
      const errMsg = gwResult.error?.message || '模型服务调用失败';
      return new Response(
        `event: error\ndata: ${JSON.stringify({ message: errMsg, error_type: gwResult.error?.type })}\n\n`,
        {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          },
        },
      );
    }

    // 5. 透传 SSE 流，同时收集完整内容与 usage
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = gwResult.stream.getReader();
    let fullContent = '';
    let usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } = {};
    let finalModel = model;
    let buffer = '';

    const stream = new ReadableStream({
      async start(controller) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value, { stream: true });
            buffer += chunk;

            // 按行解析 SSE
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith(':')) continue;

              if (trimmed.startsWith('data: ')) {
                const dataStr = trimmed.slice(6).trim();
                if (dataStr === '[DONE]') {
                  controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
                  continue;
                }
                try {
                  const data = JSON.parse(dataStr);
                  const delta = data.choices?.[0]?.delta;
                  if (delta?.content && typeof delta.content === 'string') {
                    fullContent += delta.content;
                  }
                  if (data.model) {
                    finalModel = data.model;
                  }
                  if (data.usage) {
                    usage = {
                      prompt_tokens: data.usage.prompt_tokens ?? usage.prompt_tokens,
                      completion_tokens: data.usage.completion_tokens ?? usage.completion_tokens,
                      total_tokens: data.usage.total_tokens ?? usage.total_tokens,
                    };
                  }
                } catch {
                  // 非 JSON 行忽略
                }
                // 原样透传
                controller.enqueue(encoder.encode(`data: ${dataStr}\n\n`));
              }
            }
          }

          // 提议通道：请求带 proposal_scenario_key 时，把用户消息转成结构化提议并落库
          if (proposalScenarioKey && currentUser && currentUser.role !== 'viewer') {
            try {
              await ensureKernelBooted();
              const proposal = await extractProposal({
                actor: {
                  id: currentUser.id,
                  role: currentUser.role as 'admin' | 'member' | 'viewer',
                  teamId: currentUser.team_id,
                  tenantId: currentUser.tenant_id,
                  email: currentUser.email,
                },
                scenarioKey: proposalScenarioKey,
                message: userMessage,
                model,
                submit: proposalAutoArbitrate,
              });
              controller.enqueue(
                encoder.encode(`event: proposal\ndata: ${JSON.stringify({ proposal })}\n\n`),
              );
            } catch (proposalErr) {
              controller.enqueue(
                encoder.encode(
                  `event: proposal_error\ndata: ${JSON.stringify({
                    message: proposalErr instanceof Error ? proposalErr.message : String(proposalErr),
                  })}\n\n`,
                ),
              );
            }
          }

          controller.close();
        } catch (e) {
          console.error('[chat/chat] stream error:', e);
          try {
            controller.enqueue(
              encoder.encode(`event: error\ndata: ${JSON.stringify({ message: '流式传输中断' })}\n\n`),
            );
          } catch { /* noop */ }
          controller.close();
        } finally {
          // 6. 流结束后写助手消息 + 更新会话
          try {
            const latency = Date.now() - startTime;
            const assistantMsgId = genId('msg');
            if (fullContent) {
              await queryDb(
                `INSERT INTO chat_messages
                   (id, session_id, role, content, model, prompt_tokens, completion_tokens, total_tokens, latency_ms)
                 VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7, $8)`,
                [
                  assistantMsgId,
                  sessionId,
                  fullContent,
                  finalModel,
                  usage.prompt_tokens ?? null,
                  usage.completion_tokens ?? null,
                  usage.total_tokens ?? null,
                  latency,
                ],
              );
            }

            // 首条用户消息自动命名（标题仍是"新会话"时）
            const title = (sessionRow.title as string) || '';
            if (title === '新会话' || title === '') {
              const autoTitle = userMessage.slice(0, 20) + (userMessage.length > 20 ? '...' : '');
              await queryDb(
                `UPDATE chat_sessions SET title = $1, updated_at = NOW() WHERE id = $2`,
                [autoTitle, sessionId],
              );
            } else {
              await queryDb(
                `UPDATE chat_sessions SET updated_at = NOW() WHERE id = $1`,
                [sessionId],
              );
            }
          } catch (dbErr) {
            console.error('[chat/chat] save message error:', dbErr);
          }
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  } catch (err) {
    console.error('[chat/chat POST] error:', err);
    return new Response(
      JSON.stringify({ code: 1, msg: '服务异常，请稍后重试', data: null }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }
}
