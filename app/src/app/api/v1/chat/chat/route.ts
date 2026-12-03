import { queryDb } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { extractProposal } from '@/kernel/proposal';
import { createAuditApi } from '@/kernel/audit';
import { ensureKernelBooted } from '@/scenarios/bootstrap';
import { chatCompletionStream, chatCompletion, type ChatMessage as GatewayChatMessage } from '@/lib/litellm';
import { buildAgentToolSet } from '@/lib/agent-tools';
import {
  UNTRUSTED_SYSTEM_NOTICE,
  createStreamingOutputFilter,
  detectInjection,
  extractCitations,
  filterOutput,
  toolContractFromOpenAiTool,
  validateToolCall,
  wrapToolOutput,
  wrapUntrusted,
  type CitationSource,
} from '@/kernel/security';
import { resolveAccessFromActor } from '@/kernel/retrieval/access';
import {
  defaultRetrievalMode,
  renderRetrievalBlock,
  search as searchRetrieval,
  toCitationSource,
  type RetrievalHit,
  type RetrievalMode,
} from '@/kernel/retrieval';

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

    // 1. 校验会话存在并读取 model + system_prompt（按租户/用户过滤，登录用户之间互不可见）
    const currentUser = await getCurrentUser(request).catch(() => null);
    const sessionRes = await queryDb(
      `SELECT id, title, model, system_prompt, agent_id FROM chat_sessions
        WHERE id = $1
          AND ($2::text IS NULL OR tenant_id = $2)
          AND ($3::text IS NULL OR user_id IS NULL OR user_id = $3)`,
      [sessionId, currentUser?.tenant_id ?? null, currentUser?.id ?? null],
    );
    if (sessionRes.rows.length === 0) {
      return new Response(
        JSON.stringify({ code: 404, msg: '会话不存在', data: null }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const sessionRow = sessionRes.rows[0] as Record<string, unknown>;
    model = body.model || (sessionRow.model as string) || 'default-model';
    let systemPrompt = body.system_prompt !== undefined
      ? body.system_prompt
      : (sessionRow.system_prompt as string) || '';

    // 1.1 会话绑定了智能体时，优先使用智能体提示词
    const agentId = typeof body.agent_id === 'string' && body.agent_id.trim()
      ? body.agent_id.trim()
      : (sessionRow.agent_id as string) || '';
    let agentConfig: {
      prompt?: string;
      mcp_servers?: string[];
      builtin_tools?: string[];
      knowledge_base_ids?: string[];
      memory_enabled?: boolean;
      retrieval_mode?: string;
    } = {};
    if (agentId) {
      const agentRes = await queryDb(
        'SELECT config FROM public.agents WHERE id = $1 LIMIT 1',
        [agentId],
      );
      const agentRow = agentRes.rows[0] as { config?: typeof agentConfig } | undefined;
      agentConfig = agentRow?.config || {};
      const agentPrompt = agentConfig.prompt;
      if (typeof agentPrompt === 'string' && agentPrompt.trim()) {
        systemPrompt = agentPrompt;
      }
    }

    // 2. 写入用户消息
    const userMsgId = genId('msg');
    await queryDb(
      `INSERT INTO chat_messages (id, session_id, role, content, model, tenant_id, user_id)
       VALUES ($1, $2, 'user', $3, $4, $5, $6)`,
      [
        userMsgId,
        sessionId,
        userMessage,
        model,
        currentUser?.tenant_id ?? null,
        currentUser?.id ?? null,
      ],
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
      messages.push({
        role: 'system',
        content: `${systemPrompt.trim()}\n${UNTRUSTED_SYSTEM_NOTICE}`,
      });
    }
    messages.push(
      ...historyMsgs.map((m) => ({
        role: m.role as GatewayChatMessage['role'],
        content: wrapUntrusted({
          source: 'history',
          sourceId: m.role,
          content: m.content,
        }),
      })),
    );
    // 用户消息与检索块在注入检测之后追加（见 4.0 / 4.05）

    // 4. 调用模型（带智能体工具时先做工具决策循环）
    const auditSecurity = async (
      action: string,
      result: 'success' | 'denied',
      payload: Record<string, unknown>,
    ): Promise<void> => {
      try {
        await createAuditApi({
          scenarioKey: 'kernel-chat',
          tenantId: currentUser?.tenant_id ?? 't-default',
        }).append({
          category: result === 'denied' ? 'denied' : 'decision',
          action,
          result,
          payload,
        });
      } catch (err) {
        console.warn('[chat/chat] security audit failed:', action, err instanceof Error ? err.message : err);
      }
    };
    const startTime = Date.now();
    const sseHeaders = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    };

    const persistTurn = async (
      finalModel: string,
      content: string,
      usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number },
      latency: number,
      citations: CitationSource[] = [],
    ) => {
      try {
        if (content) {
          const assistantMsgId = genId('msg');
          await queryDb(
            `INSERT INTO chat_messages
               (id, session_id, role, content, model, prompt_tokens, completion_tokens, total_tokens, latency_ms, citations, tenant_id, user_id)
             VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
            [
              assistantMsgId,
              sessionId,
              content,
              finalModel,
              usage.prompt_tokens ?? null,
              usage.completion_tokens ?? null,
              usage.total_tokens ?? null,
              latency,
              citations.length > 0 ? JSON.stringify(citations) : null,
              currentUser?.tenant_id ?? null,
              currentUser?.id ?? null,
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
    };

    const sseError = (message: string, errorType?: string) =>
      new Response(
        `event: error\ndata: ${JSON.stringify({ message, error_type: errorType })}\n\n`,
        { status: 200, headers: sseHeaders },
      );

    // 4.0 注入防护：高危输入直接拒绝，不进入模型
    const inputGuard = detectInjection(userMessage);
    if (inputGuard.blocked) {
      console.warn(
        '[chat/chat] prompt injection blocked:',
        inputGuard.findings.map((item) => item.rule).join(','),
      );
      await auditSecurity('prompt_injection.blocked', 'denied', {
        rules: inputGuard.findings.map((item) => item.rule),
      });
      return sseError('检测到疑似提示词注入，已拒绝本次请求', 'PROMPT_INJECTION_BLOCKED');
    }

    // 4.05 记忆召回 + 知识检索（开关关闭时整段跳过，行为与旧链路一致）
    const retrievalMode: RetrievalMode =
      agentConfig.retrieval_mode === 'keyword' ||
      agentConfig.retrieval_mode === 'vector' ||
      agentConfig.retrieval_mode === 'hybrid'
        ? agentConfig.retrieval_mode
        : defaultRetrievalMode();
    const chatRetrievalEnabled =
      (process.env.CHAT_RETRIEVAL_ENABLED ?? '').trim().toLowerCase() === 'true';
    const memoryEnabled =
      chatRetrievalEnabled &&
      (process.env.MEMORY_ENABLED ?? '').trim().toLowerCase() === 'true' &&
      agentConfig.memory_enabled !== false;
    const agentKbIds = Array.isArray(agentConfig.knowledge_base_ids)
      ? agentConfig.knowledge_base_ids.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      : [];
    let retrievalHits: RetrievalHit[] = [];
    let citationSources: CitationSource[] = [];
    /** 只落库正文里真正用到的引用标记 */
    const usedCitationsFrom = (text: string): CitationSource[] => {
      if (citationSources.length === 0) return [];
      const used = new Set(extractCitations(text));
      return citationSources.filter((source) => used.has(source.ref));
    };
    if (chatRetrievalEnabled && currentUser && (agentKbIds.length > 0 || memoryEnabled)) {
      try {
        const retrieved = await searchRetrieval({
          access: await resolveAccessFromActor(currentUser),
          mode: retrievalMode,
          query: userMessage,
          kbIds: agentKbIds,
          includeMemory: memoryEnabled,
          topK: 6,
          sessionId,
        });
        retrievalHits = retrieved.hits;
        citationSources = retrievalHits.map(toCitationSource);
      } catch (retrievalErr) {
        // 检索失败不影响正常对话（降级为空结果）
        console.warn(
          '[chat/chat] retrieval failed:',
          retrievalErr instanceof Error ? retrievalErr.message : retrievalErr,
        );
      }
    }
    if (retrievalHits.length > 0) {
      messages.push({
        role: 'system',
        content:
          `${systemPrompt.trim()}\n${UNTRUSTED_SYSTEM_NOTICE}\n` +
          `引用规则：回答知识类问题时，只能使用以下引用标记标注来源：${citationSources
            .map((item) => item.ref)
            .join(', ')}`,
      });
      messages.push({
        role: 'user',
        content: wrapUntrusted({
          source: 'retrieval',
          sourceId: 'kb+mem',
          content: renderRetrievalBlock(retrievalHits),
        }),
      });
    }
    messages.push({
      role: 'user',
      content: wrapUntrusted({
        source: 'user',
        sourceId: sessionId,
        content: userMessage,
      }),
    });

    // 4.1 智能体工具循环：模型可先请求工具，拿到结果后再给出最终答案
    // 只对已登录且非只读用户开放（工具会读写文件 / 执行代码）
    let directContent: string | null = null;
    if (agentId && currentUser && currentUser.role !== 'viewer') {
      try {
        const toolset = await buildAgentToolSet(agentConfig, {
          userId: currentUser?.id ?? null,
          agentId,
          sessionId,
        });
        if (toolset.tools.length > 0) {
          const toolContracts = new Map(
            toolset.tools
              .map((tool) => toolContractFromOpenAiTool(tool))
              .filter((item): item is NonNullable<typeof item> => item !== null)
              .map((item) => [item.name, item] as const),
          );
          const MAX_TOOL_ROUNDS = 4;
          const loopMessages: GatewayChatMessage[] = [...messages];
          for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
            const r = await chatCompletion(model, loopMessages, {
              tools: toolset.tools,
              tool_choice: 'auto',
              source: 'chat',
              userId: currentUser?.id,
              teamId: currentUser?.team_id ?? undefined,
            });
            if (!r.success || !r.data) {
              // 首轮失败（如模型不支持 tools）时退回普通对话，避免整段会话不可用
              if (round === 0) {
                console.warn('[chat/chat] tool round failed, fallback to plain chat:', r.error?.message);
                break;
              }
              return sseError(r.error?.message || '模型服务调用失败', r.error?.type);
            }
            const toolCalls = r.data.tool_calls || [];
            if (toolCalls.length === 0) {
              const content = r.data.content || '';
              if (!content.trim()) {
                return sseError('模型返回空内容，请稍后重试');
              }
              directContent = content;
              break;
            }
            loopMessages.push({
              role: 'assistant',
              content: r.data.content || '',
              tool_calls: toolCalls,
            });
            for (const tc of toolCalls) {
              const contract = toolContracts.get(tc.function.name);
              if (!contract) {
                console.warn('[chat/chat] tool call denied: unknown tool', tc.function.name);
                await auditSecurity('tool_call.denied', 'denied', {
                  tool: tc.function.name,
                  code: 'unknown_tool',
                });
                loopMessages.push({
                  role: 'tool',
                  content: JSON.stringify({
                    error: `工具未注册：${tc.function.name}`,
                    code: 'unknown_tool',
                  }),
                  tool_call_id: tc.id,
                });
                continue;
              }
              const validation = validateToolCall(contract, tc.function.arguments, {
                serverFields: {
                  tenant_id: currentUser?.tenant_id ?? 't-default',
                  actor_id: currentUser?.id ?? null,
                },
              });
              if (!validation.ok) {
                console.warn('[chat/chat] tool call denied:', tc.function.name, validation.code);
                await auditSecurity('tool_call.denied', 'denied', {
                  tool: tc.function.name,
                  code: validation.code,
                });
                loopMessages.push({
                  role: 'tool',
                  content: JSON.stringify({ error: validation.reason, code: validation.code }),
                  tool_call_id: tc.id,
                });
                continue;
              }
              const toolOutput = await toolset.execute(
                tc.function.name,
                JSON.stringify(validation.args),
              );
              const toolGuard = detectInjection(toolOutput);
              if (toolGuard.findings.length > 0) {
                await auditSecurity('tool_output.flagged', 'success', {
                  tool: tc.function.name,
                  rules: Array.from(new Set(toolGuard.findings.map((item) => item.rule))),
                });
              }
              loopMessages.push({
                role: 'tool',
                content: wrapToolOutput({
                  toolName: tc.function.name,
                  content: toolOutput,
                  findings: toolGuard.findings,
                }),
                tool_call_id: tc.id,
              });
            }
            // 轮次用尽：带上全部工具结果再请求一次最终答案（走流式）
            if (round === MAX_TOOL_ROUNDS - 1) {
              messages.splice(0, messages.length, ...loopMessages);
            }
          }
        }
      } catch (toolErr) {
        console.error('[chat/chat] tool loop error:', toolErr);
      }
    }

    // 4.2 工具循环已直接产出答案：不再二次调用模型，按 SSE 语义回放
    if (directContent !== null) {
      const filtered = filterOutput(directContent, {
        tenantId: currentUser?.tenant_id ?? null,
        systemPrompt,
        maxChars: 32000,
        ...(citationSources.length > 0
          ? {
              allowedCitations: citationSources,
              requireCitation: retrievalHits.some((hit) => hit.kind === 'knowledge'),
            }
          : {}),
      });
      const content = filtered.text;
      if (filtered.findings.length > 0) {
        await auditSecurity('output.filtered', 'success', {
          rules: Array.from(new Set(filtered.findings.map((item) => item.rule))),
        });
      }
      const directEncoder = new TextEncoder();
      await persistTurn(
        model,
        content,
        {},
        Date.now() - startTime,
        usedCitationsFrom(content),
      );
      const directCitations = citationSources;
      const directStream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            directEncoder.encode(
              `data: ${JSON.stringify({ model, choices: [{ delta: { content } }] })}\n\n`,
            ),
          );
          if (directCitations.length > 0) {
            controller.enqueue(
              directEncoder.encode(
                `event: citations\ndata: ${JSON.stringify({ citations: directCitations })}\n\n`,
              ),
            );
          }
          controller.enqueue(directEncoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(directStream, { status: 200, headers: sseHeaders });
    }

    const gwResult = await chatCompletionStream(model, messages, {
      source: 'chat',
      userId: currentUser?.id,
      teamId: currentUser?.team_id ?? undefined,
    });

    if (!gwResult.success || !gwResult.stream) {
      return sseError(gwResult.error?.message || '模型服务调用失败', gwResult.error?.type);
    }

    // 5. 透传 SSE 流，同时收集完整内容与 usage
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = gwResult.stream.getReader();
    let fullContent = '';
    const outputFilter = createStreamingOutputFilter({
      tenantId: currentUser?.tenant_id ?? null,
      systemPrompt,
    });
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
                  const tail = outputFilter.flush();
                  if (tail) {
                    controller.enqueue(
                      encoder.encode(
                        `data: ${JSON.stringify({
                          model: finalModel,
                          choices: [{ delta: { content: tail } }],
                        })}\n\n`,
                      ),
                    );
                  }
                  if (citationSources.length > 0) {
                    controller.enqueue(
                      encoder.encode(
                        `event: citations\ndata: ${JSON.stringify({ citations: citationSources })}\n\n`,
                      ),
                    );
                  }
                  controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
                  continue;
                }
                try {
                  const data = JSON.parse(dataStr);
                  const delta = data.choices?.[0]?.delta;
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
                  if (delta?.content && typeof delta.content === 'string') {
                    fullContent += delta.content;
                    const safe = outputFilter.push(delta.content);
                    if (safe) {
                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify({
                            model: data.model ?? finalModel,
                            choices: [{ delta: { content: safe } }],
                          })}\n\n`,
                        ),
                      );
                    }
                    continue;
                  }
                } catch {
                  // 非 JSON 行忽略
                }
                // 非内容事件原样透传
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
          // 6. 流结束后写助手消息 + 更新会话（落库前做敏感内容终审）
          const finalFiltered = filterOutput(fullContent, {
            tenantId: currentUser?.tenant_id ?? null,
            systemPrompt,
            maxChars: 32000,
            ...(citationSources.length > 0
              ? {
                  allowedCitations: citationSources,
                  requireCitation: retrievalHits.some((hit) => hit.kind === 'knowledge'),
                }
              : {}),
          });
          if (finalFiltered.findings.length > 0) {
            await auditSecurity('output.filtered', 'success', {
              rules: Array.from(new Set(finalFiltered.findings.map((item) => item.rule))),
            });
          }
          await persistTurn(
            finalModel,
            finalFiltered.text,
            usage,
            Date.now() - startTime,
            usedCitationsFrom(finalFiltered.text),
          );
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: sseHeaders,
    });
  } catch (err) {
    console.error('[chat/chat POST] error:', err);
    return new Response(
      JSON.stringify({ code: 1, msg: '服务异常，请稍后重试', data: null }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }
}
