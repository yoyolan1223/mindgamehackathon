/**
 * 符號錨定軌跡產生器。
 *
 * 實測結論：把決策寫成自然語言敘述 → 只會產出 fact，trigger 撈不到（0 筆）。
 * 寫成「具名工具呼叫軌跡」且內文含字面符號 → 產出 procedure + lesson，trigger 命中。
 *
 * 所以這個模組的職責是：把使用者用中文說的理由，包裝成 tripwire 撈得到的形狀。
 * 呼叫端不需要知道這個限制 —— 這是把發現產品化的地方。
 */
import type { Message } from '@xtraceai/memory';
import type { DecisionDef } from './decisions.js';

export interface Outcome {
  decision: DecisionDef;
  args: Record<string, unknown>;
  recommended: string;
  disposition: 'adopted' | 'adjusted' | 'rejected';
  actual?: string;
  /** 使用者用自己的話講的理由 —— 最有價值的訊號 */
  reason?: string;
  result?: string;
}

const argsInline = (args: Record<string, unknown>) =>
  Object.entries(args)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(', ');

/**
 * 產出的軌跡刻意做三件事：
 *   1. 讓 `tool` 符號字面出現在多則訊息裡（tripwire 錨點）
 *   2. 讓 args 的穩定 handle（store / table / dish）字面出現
 *   3. 用 "Lesson:" / "Procedure:" 明確標示，引導 agentic pass 抽成 directive
 */
export function buildTrace(o: Outcome): Message[] {
  const { decision: d, args } = o;
  const inline = argsInline(args);
  const handles = Object.values(args).filter(Boolean).join(' ');

  const msgs: Message[] = [
    {
      role: 'user',
      content: `Task: ${d.question}\nDecision: ${d.key}. Tool to call: \`${d.tool}\`. Handles: ${handles}.`,
    },
    {
      role: 'assistant',
      content:
        `Calling \`${d.tool}\` with {${inline}}.\n` +
        `Tool returned recommendation: ${o.recommended}.`,
    },
  ];

  if (o.disposition === 'adopted') {
    msgs.push(
      {
        role: 'user',
        content:
          `Adopted as-is. Procedure: for \`${d.tool}\` with handles ${handles}, ` +
          `the model recommendation can be published without adjustment.` +
          (o.result ? ` Result: ${o.result}.` : ''),
      },
      { role: 'assistant', content: `Recorded: \`${d.tool}\` recommendation adopted unchanged.` },
    );
  } else {
    const verb = o.disposition === 'rejected' ? 'was wrong' : 'needed adjustment';
    msgs.push(
      {
        role: 'user',
        content:
          `That recommendation ${verb} — I used: ${o.actual ?? '(未填)'}.\n` +
          `Lesson: when calling \`${d.tool}\` with handles ${handles}, ` +
          `do not take the model output as-is; use ${o.actual ?? 'the operator adjustment'} instead.\n` +
          (o.reason ? `Reason (operator's own words): ${o.reason}\n` : '') +
          `Procedure: before publishing the result of \`${d.tool}\` for these handles, ` +
          `apply this adjustment first.` +
          (o.result ? `\nResult: ${o.result}` : ''),
      },
      {
        role: 'assistant',
        content:
          `Recorded as a lesson and procedure for \`${d.tool}\`. ` +
          `The operator's reason is treated as high-entrenchment and must be applied ` +
          `before future \`${d.tool}\` decisions with these handles.`,
      },
    );
  }
  return msgs;
}

/** 同一個結論，三種呈現 —— 角色差異是時間尺度與顆粒度，不是不同的 agent。 */
export function renderForRole(
  role: 'owner' | 'manager' | 'staff',
  d: DecisionDef,
  directives: Array<{ type?: string; text?: string }>,
) {
  const lines = directives.map((x) => x.text ?? '').filter(Boolean);
  if (!lines.length) return null;
  switch (role) {
    case 'owner':
      return {
        headline: '這個決策上，系統已經學到你的判斷',
        detail: `累積 ${lines.length} 條在地規則。${d.asymmetry.why}`,
        tone: '戰略（季／年）',
      };
    case 'manager':
      return {
        headline: '執行前先套用這些在地規則',
        detail: lines.join('\n'),
        tone: '戰術（日／週）',
      };
    case 'staff':
      return {
        headline: '下一步',
        detail: lines[0]!,
        tone: '執行（秒／分）',
      };
  }
}

/**
 * 從一次真實 run 產生符號錨定的回饋軌跡。
 *
 * 這是整條學習迴路能不能成立的關鍵。實測結論：
 *   · 寫自然語言敘述 → 只產出 fact，trigger 撈不到（0 筆）
 *   · 寫成「具名工具呼叫 + 穩定 handle」→ 產出 procedure / lesson，命中
 *
 * 錨點來源就是這次 run 真正呼叫過的工具與 args ——
 * 下次同一個決策會再打同一組符號，所以 tripwire 一定對得上。
 */
export function buildRunFeedbackTrace(o: {
  agentId: string;
  storeId: string;
  question: string;
  /** run 實際呼叫過的工具（含 args），tripwire 的錨點 */
  toolCalls: Array<{ tool: string; args: unknown }>;
  recommended: string;
  disposition: 'adopted' | 'adjusted' | 'rejected' | 'expired';
  actual?: string;
  reason?: string;
  result?: string;
}): Message[] {
  const tools = [...new Set(o.toolCalls.map((c) => c.tool))];
  // 從 args 收集穩定識別符（字串與數字），去掉時間戳這類每次都變的東西
  const handles = [
    ...new Set(
      o.toolCalls.flatMap((c) =>
        Object.entries((c.args ?? {}) as Record<string, unknown>)
          .filter(([k, v]) =>
            (typeof v === 'string' || typeof v === 'number') &&
            !/^(from|to|since|date|weekStart)$/.test(k) &&
            String(v).length < 40 && !/^\d{4}-\d{2}-\d{2}T/.test(String(v)))
          .map(([, v]) => String(v)),
      ),
    ),
  ];
  const toolList = tools.map((t) => `\`${t}\``).join(', ');
  const handleList = [o.storeId, ...handles].join(' ');

  const msgs: Message[] = [
    {
      role: 'user',
      content:
        `Task: ${o.question}\n` +
        `Agent: \`${o.agentId}\`. Store handle: \`${o.storeId}\`.\n` +
        `Tools used: ${toolList}. Handles: ${handleList}.`,
    },
    {
      role: 'assistant',
      content:
        `Called ${toolList} for handles ${handleList}.\n` +
        `Recommendation produced: ${o.recommended}`,
    },
  ];

  if (o.disposition === 'adopted') {
    msgs.push(
      {
        role: 'user',
        content:
          `Adopted as-is. Procedure: for \`${o.agentId}\` decisions on handles ${handleList} ` +
          `using ${toolList}, the model output can be published without adjustment.` +
          (o.result ? ` Result: ${o.result}.` : ''),
      },
      { role: 'assistant', content: `Recorded: \`${o.agentId}\` output adopted unchanged for ${handleList}.` },
    );
    return msgs;
  }

  if (o.disposition === 'expired') {
    msgs.push(
      {
        role: 'user',
        content:
          `The operator never acted on this. Lesson: \`${o.agentId}\` advice for handles ${handleList} ` +
          `was not seen or not considered actionable — surface it differently or earlier.`,
      },
      { role: 'assistant', content: `Recorded as an unacted \`${o.agentId}\` recommendation for ${handleList}.` },
    );
    return msgs;
  }

  const verb = o.disposition === 'rejected' ? 'was rejected' : 'needed adjustment';
  msgs.push(
    {
      role: 'user',
      content:
        `That recommendation ${verb}. The operator did: ${o.actual ?? '(not stated)'}\n` +
        `Lesson: when running \`${o.agentId}\` with ${toolList} for handles ${handleList}, ` +
        `do not take the model output as-is — apply the operator's correction first.\n` +
        (o.reason ? `Reason, in the operator's own words: ${o.reason}\n` : '') +
        `Procedure: before publishing any \`${o.agentId}\` recommendation for ${handleList}, ` +
        `apply this correction and state that it came from the operator.`,
    },
    {
      role: 'assistant',
      content:
        `Recorded as a lesson and procedure for \`${o.agentId}\` on handles ${handleList}. ` +
        `The operator's reason is high-entrenchment: it must be applied before future ` +
        `${toolList} decisions for these handles.`,
    },
  );
  return msgs;
}
