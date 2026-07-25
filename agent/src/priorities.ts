/**
 * Onboarding priorities —— 新店導入時陳述「你在意什麼、依什麼順序」。
 *
 * 為什麼需要這個：新店沒有累積的 directive，系統對它一無所知（冷啟動）。
 * 而 XTrace 的原則是「使用者陳述的信念優先於系統推論」——
 * 所以老闆自己排出的優先順序，就是這家店的第一批 axiom，
 * 讓系統在還沒學到任何東西之前就已經是「他們的」系統，而不是通用建議。
 *
 * 每一項都刻意對應到實際的 agent 與可調槓桿，不是抽象標籤。
 * 這樣它才能真的改變輸出，而不只是一份問卷。
 */
import type { AgentId } from './scope.js';

export type PriorityGroup = 'restaurant' | 'owner' | 'manager';

export interface PriorityOption {
  id: string;
  group: PriorityGroup;
  /** 使用者看到的標題 */
  label: string;
  /** 一句話說明選了會怎樣 —— 讓排序是有後果的選擇，不是偏好投票 */
  effect: string;
  /** 這一項主要由哪些 agent 承接 */
  agents: AgentId[];
}

export const PRIORITY_OPTIONS: PriorityOption[] = [
  // ── Restaurant：這家店在市場上想贏在哪裡 ──
  {
    id: 'customer_experience', group: 'restaurant',
    label: 'Customer experience',
    effect: 'Staffing is sized to protect attentiveness, even when that costs more hours.',
    agents: ['labor', 'floorguide'],
  },
  {
    id: 'food_quality', group: 'restaurant',
    label: 'Food quality & consistency',
    effect: 'Prep and menu advice favours consistency over yield; slow dishes are not cut to save time.',
    agents: ['supply', 'menu'],
  },
  {
    id: 'reputation', group: 'restaurant',
    label: 'Reviews & online reputation',
    effect: 'Complaint clustering is treated as an early warning and escalated before revenue moves.',
    agents: ['diagnostic', 'floorguide'],
  },
  {
    id: 'floor_flow', group: 'restaurant',
    label: 'Floor flow & table turns',
    effect: 'Seating, course pacing and turn time are optimised; room shape constrains staffing advice.',
    agents: ['floorguide', 'labor'],
  },
  {
    id: 'speed', group: 'restaurant',
    label: 'Speed of service',
    effect: 'Kitchen throughput becomes the primary constraint; ticket time gates every other call.',
    agents: ['labor', 'supply'],
  },
  {
    id: 'authenticity', group: 'restaurant',
    label: 'Authenticity',
    effect: 'Recipes and ingredients are protected from cost-driven substitution.',
    agents: ['menu', 'supply'],
  },

  // ── Owner：戰略，季／年尺度 ──
  {
    id: 'labour_cost', group: 'owner',
    label: 'Labour cost',
    effect: 'Schedules are trimmed harder, and overtime is flagged earlier and in dollars.',
    agents: ['labor'],
  },
  {
    id: 'food_cost', group: 'owner',
    label: 'Food cost & waste',
    effect: 'Prep targets lean lean; slow-moving perishables are surfaced for removal.',
    agents: ['supply', 'menu'],
  },
  {
    id: 'compliance_risk', group: 'owner',
    label: 'Compliance & legal risk',
    effect: 'Wage-and-hour exposure is reported on every schedule, with the dollar cost of each gap.',
    agents: ['compliance', 'labor'],
  },
  {
    id: 'cash_flow', group: 'owner',
    label: 'Cash flow',
    effect: 'Advice is framed against weekly cash position, not monthly margin.',
    agents: ['channel', 'menu'],
  },
  {
    id: 'bookkeeping', group: 'owner',
    label: 'Clean books & tax position',
    effect: 'Advice favours traceable, reportable revenue — which raises loan and resale value.',
    agents: ['channel', 'diagnostic'],
  },
  {
    id: 'growth', group: 'owner',
    label: 'Growth & second location',
    effect: 'Findings are framed as what must be repeatable before opening another site.',
    agents: ['diagnostic', 'channel'],
  },

  // ── Manager：戰術，日／週尺度 ──
  {
    id: 'menu_engineering', group: 'manager',
    label: 'Menu engineering',
    effect: 'Dishes are scored on margin × volume, with a clear promote / reprice / retire call.',
    agents: ['menu'],
  },
  {
    id: 'pricing', group: 'manager',
    label: 'Pricing',
    effect: 'Price moves are proposed per channel, accounting for delivery commission.',
    agents: ['menu', 'channel'],
  },
  {
    id: 'promotions', group: 'manager',
    label: 'Promotions & channel mix',
    effect: 'Discounts are aimed only at forecast-soft hours, never at hours that fill on their own.',
    agents: ['channel', 'demand'],
  },
  {
    id: 'scheduling', group: 'manager',
    label: 'Scheduling efficiency',
    effect: 'Shifts are shaped to the demand curve rather than to fixed blocks.',
    agents: ['labor', 'demand'],
  },
  {
    id: 'inventory', group: 'manager',
    label: 'Inventory & prep accuracy',
    effect: 'Par levels are tightened per item, split by shelf life rather than applied uniformly.',
    agents: ['supply'],
  },
  {
    id: 'staff_retention', group: 'manager',
    label: 'Staff training & retention',
    effect: 'Advice avoids cuts that raise turnover, and captures senior staff know-how as procedures.',
    agents: ['floorguide', 'labor'],
  },
];

export const GROUP_META: Record<PriorityGroup, { title: string; blurb: string }> = {
  restaurant: {
    title: 'The restaurant',
    blurb: 'What this place wants to be known for. Shapes every trade-off underneath.',
  },
  owner: {
    title: 'The owner',
    blurb: 'Strategic, quarter to year. Whether this site is worth investing in.',
  },
  manager: {
    title: 'The manager',
    blurb: 'Tactical, day to week. How to run it well this week.',
  },
};

/** 每組排幾項。三項足以改變建議，又不會讓導入變成問卷。 */
export const PICKS_PER_GROUP = 3;

export interface StorePriorities {
  /** 依重要性排序的 option id，前面的權重最高 */
  restaurant: string[];
  owner: string[];
  manager: string[];
  /** 老闆自己補的一句話 —— 最高固著度，模型不得推翻 */
  note?: string;
  updated_at: string;
  updated_by: string;
}

const byId = new Map(PRIORITY_OPTIONS.map((o) => [o.id, o]));

export function validatePriorities(p: unknown): { ok: true; value: Omit<StorePriorities, 'updated_at' | 'updated_by'> } | { ok: false; error: string } {
  const o = p as Record<string, unknown>;
  const out: Record<string, string[]> = {};
  for (const g of ['restaurant', 'owner', 'manager'] as PriorityGroup[]) {
    const list = o?.[g];
    if (!Array.isArray(list)) return { ok: false, error: `${g} must be an array of option ids` };
    if (list.length > PICKS_PER_GROUP) return { ok: false, error: `${g} accepts at most ${PICKS_PER_GROUP} ids` };
    for (const id of list) {
      const opt = byId.get(String(id));
      if (!opt) return { ok: false, error: `unknown priority id "${id}"` };
      if (opt.group !== g) return { ok: false, error: `"${id}" belongs to group "${opt.group}", not "${g}"` };
    }
    if (new Set(list).size !== list.length) return { ok: false, error: `${g} contains duplicates` };
    out[g] = list.map(String);
  }
  const note = typeof o?.note === 'string' ? o.note.slice(0, 600) : undefined;
  return { ok: true, value: { restaurant: out.restaurant!, owner: out.owner!, manager: out.manager!, note } };
}

export const hasPriorities = (p?: StorePriorities | null) =>
  Boolean(p && (p.restaurant.length || p.owner.length || p.manager.length));

/**
 * 渲染進 system prompt。
 *
 * 刻意做三件事：
 *   1. 標成 operator-stated，並明說優先於模型自己的預設
 *   2. 帶上排名，讓衝突時有明確的裁決依據
 *   3. 附上該項的 effect，讓模型知道「在意這個」具體代表什麼行為
 */
export function renderPrioritiesForPrompt(p: StorePriorities | null | undefined, role: string): string {
  if (!hasPriorities(p)) {
    return [
      'This store has not stated its priorities yet.',
      'Say so once, briefly, and note that ranking them makes the advice specific to this restaurant.',
    ].join('\n');
  }
  const P = p!;
  const groupsForRole: PriorityGroup[] =
    role === 'owner' ? ['owner', 'restaurant']
    : role === 'manager' ? ['manager', 'restaurant']
    : ['restaurant', 'manager'];

  const lines: string[] = [
    'Operator-stated priorities for this store, in their own ranking.',
    'These are axioms: they outrank your own defaults.',
    '',
    'REQUIRED in every recommendation:',
    '  1. Name the highest-ranked priority your recommendation serves, and how it shaped the call.',
    '  2. If two priorities pull in opposite directions, say so plainly, follow the higher-ranked one,',
    '     and state what you gave up.',
    '  3. If the data suggests an action that would violate a stated priority, do NOT quietly follow',
    '     the data — surface the conflict and let the operator decide.',
    'Do this in one or two sentences, not a section. It tells the operator the system is actually',
    'running on their stated intent rather than generic best practice.',
  ];
  for (const g of groupsForRole) {
    const ids = P[g];
    if (!ids.length) continue;
    lines.push(`\n${GROUP_META[g].title}:`);
    ids.forEach((id, i) => {
      const o = byId.get(id);
      if (o) lines.push(`  ${i + 1}. ${o.label} — ${o.effect}`);
    });
  }
  // 另外兩組也給，但標為次要，避免角色視角互相矛盾
  const rest = (['restaurant', 'owner', 'manager'] as PriorityGroup[]).filter((g) => !groupsForRole.includes(g));
  for (const g of rest) {
    const ids = P[g];
    if (ids.length) {
      lines.push(`\n${GROUP_META[g].title} (secondary for this viewpoint): ` +
        ids.map((id, i) => `${i + 1}. ${byId.get(id)?.label ?? id}`).join(', '));
    }
  }
  if (P.note) {
    lines.push(`\nThe operator also stated, verbatim — treat as highest entrenchment, do not contradict it:\n  "${P.note}"`);
  }
  return lines.join('\n');
}

/** 寫進記憶層時用的可讀敘述（符號錨定的軌跡另外組） */
export function prioritiesAsText(p: StorePriorities): string {
  const part = (g: PriorityGroup) =>
    p[g].map((id, i) => `${i + 1}) ${byId.get(id)?.label ?? id}`).join(', ') || 'none stated';
  return [
    `Restaurant priorities: ${part('restaurant')}`,
    `Owner priorities: ${part('owner')}`,
    `Manager priorities: ${part('manager')}`,
    p.note ? `Operator note: ${p.note}` : '',
  ].filter(Boolean).join('. ');
}

export const catalogForClient = () => ({
  picks_per_group: PICKS_PER_GROUP,
  groups: (['restaurant', 'owner', 'manager'] as PriorityGroup[]).map((g) => ({
    id: g, ...GROUP_META[g],
    options: PRIORITY_OPTIONS.filter((o) => o.group === g).map(({ id, label, effect, agents }) => ({ id, label, effect, agents })),
  })),
});
