import { NextResponse } from 'next/server';
import { apiError, apiSuccess } from '@/lib/db';
import { chatCompletion, chatCompletionStream, type ChatMessage } from '@/lib/litellm';

export const runtime = 'nodejs';

// POST /api/v1/gateway/chat - 网关调试接口（转发到 LiteLLM）
// Body: { model: string, message?: string, messages?: ChatMessage[], stream?: boolean, max_tokens?: number, temperature?: number }
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { model, message, messages, stream = false, max_tokens, temperature } = body;

    if (!model) {
      return apiError('model 必填', 400, 400);
    }

    let chatMessages: ChatMessage[];
    if (messages && Array.isArray(messages)) {
      chatMessages = messages as ChatMessage[];
    } else if (message && typeof message === 'string') {
      chatMessages = [{ role: 'user', content: message }];
    } else {
      return apiError('message 或 messages 必填其一', 400, 400);
    }

    if (stream) {
      // 流式：SSE 透传
      const result = await chatCompletionStream(model, chatMessages, {
        max_tokens,
        temperature,
      });

      if (!result.success || !result.stream) {
        return apiError(result.error?.message || '流式请求失败', 1, 502);
      }

      return new NextResponse(result.stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      });
    }

    // 非流式
    const result = await chatCompletion(model, chatMessages, {
      max_tokens,
      temperature,
    });

    if (!result.success || !result.data) {
      return apiSuccess(
        {
          success: false,
          error: result.error?.message || '请求失败',
          error_type: result.error?.type,
        },
        '调用失败',
      );
    }

    return apiSuccess(
      {
        success: true,
        id: result.data.id,
        model: result.data.model,
        content: result.data.content,
        usage: result.data.usage,
        latency_ms: result.data.latency_ms,
      },
      '调用成功',
    );
  } catch (err) {
    console.error('[gateway/chat POST] error:', err);
    return apiError('网关调用失败', 1, 500);
  }
}
