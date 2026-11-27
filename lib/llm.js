/**
 * 模型调用薄封装。
 *
 * 依据：DSH 的 host 插件通过 `ctx.llm.stream(options)` 走流式生成，
 * provider/model 从 `ctx.agentDefaultModel.currentSelection()` 取。
 * 这两句是从宿主里已安装的 dsh-pet 的调用方式核对的，不是猜的（见 devlog 11.1）。
 *
 * 设计约束：
 * - 任何失败都返回结构化原因，**不抛**；调用方自己决定回退。
 * - 有硬超时，不能把会话卡住。
 *
 * @module dsh-starmap/llm
 */

let createUserMessage;
let llmLoadError;
try {
  ({ createUserMessage } = await import('@deepseek-ai/dsh-llm'));
} catch (error) {
  llmLoadError = error instanceof Error ? error.message : String(error);
}

export const CALL_IDENTITY = 'dsh-starmap';

/** 当前会话用的 provider/model。 */
export function currentSelection(ctx) {
  try {
    const sel = ctx?.agentDefaultModel?.currentSelection?.();
    if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model };
  } catch {
    /* 服务不存在就当作没有 */
  }
  return null;
}

/**
 * 调一次模型，拿纯文本。
 *
 * @param {object} ctx 插件上下文
 * @param {{system?:string, user:string, images?:object[], timeoutMs?:number, temperature?:number}} input
 * @returns {Promise<{ok:boolean, text?:string, reason?:string}>}
 */
export async function askModel(ctx, input = {}) {
  const llm = ctx?.llm;
  if (!llm || typeof llm.stream !== 'function') return { ok: false, reason: 'llm-unavailable' };
  if (typeof input.createUserMessage !== 'function' && typeof createUserMessage !== 'function') {
    return { ok: false, reason: `dsh-llm-unavailable:${llmLoadError ?? '?'}` };
  }

  const sel = currentSelection(ctx);
  if (sel === null) return { ok: false, reason: 'no-model-selected' };

  // 测试缝：工作区里没有 @deepseek-ai/dsh-llm，测试可注入等价的消息工厂；生产恒用真实工厂
  const makeUserMessage = typeof input.createUserMessage === 'function' ? input.createUserMessage : createUserMessage;

  const content = [];
  const user = String(input.user ?? '');
  if (user.length > 0) content.push({ type: 'text', text: user });
  for (const image of input.images ?? []) content.push({ type: 'image', attachment: image });
  if (content.length === 0) return { ok: false, reason: 'empty-input' };

  const timeoutMs = Math.max(1000, Math.min(180000, input.timeoutMs ?? 90000));
  const options = {
    provider: sel.provider,
    model: sel.model,
    sessionId: CALL_IDENTITY,
    messages: [makeUserMessage({ content, source: { kind: 'user' } })],
    system: String(input.system ?? ''),
    temperature: Number.isFinite(input.temperature) ? input.temperature : 0.2,
    signal: AbortSignal.timeout(timeoutMs),
  };

  let text = '';
  const seen = new Map();
  let finish = null;
  // 成本口径：宿主在流里回 usage 分片就照实记，没回就留 null——绝不拿字符数冒充 token
  let usage = { input: null, output: null, total: null };
  try {
    for await (const chunk of llm.stream(options)) {
      if (!chunk || typeof chunk !== 'object') continue;
      const kind = typeof chunk.type === 'string' ? chunk.type : `anon:${Object.keys(chunk).join('|')}`;
      seen.set(kind, (seen.get(kind) ?? 0) + 1);
      if (kind === 'finish' || kind === 'done') finish = chunk.finish ?? chunk.reason ?? chunk;
      if (kind === 'usage') {
        const u = chunk.usage ?? chunk;
        const pick = (...keys) => {
          for (const key of keys) {
            const value = u?.[key];
            if (value !== null && value !== undefined && Number.isFinite(Number(value))) return Number(value);
          }
          return null;
        };
        const input = pick('inputTokens', 'promptTokens', 'input_tokens', 'prompt_tokens');
        const output = pick('outputTokens', 'completionTokens', 'output_tokens', 'completion_tokens');
        const total = pick('totalTokens', 'total_tokens');
        usage = { input, output, total: total ?? (input !== null && output !== null ? input + output : null) };
      }
      // 这个宿主版本用的是 text-delta；不同版本可能是 text / content-delta，三种都认
      if (kind === 'text' || kind === 'text-delta' || kind === 'content-delta') {
        const piece = [chunk.delta, chunk.text, chunk.content, chunk.value]
          .find((value) => typeof value === 'string' && value.length > 0) ?? '';
        text += piece;
      }
    }
  } catch (error) {
    return { ok: false, reason: `stream-error:${error instanceof Error ? error.message : String(error)}` };
  }

  const trimmed = text.trim();
  if (trimmed.length === 0) {
    const shape = [...seen.entries()].map(([kind, n]) => `${kind}×${n}`).join(',') || 'no-chunks';
    return { ok: false, reason: `empty-completion[${shape}]${finish ? ` finish=${JSON.stringify(finish).slice(0, 80)}` : ''}` };
  }
  return { ok: true, text: trimmed, provider: sel.provider, model: sel.model, calls: 1, usage };
}
