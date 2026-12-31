/**
 * Client half of the judgment-vault bundle.
 *
 * Why this file exists (first-hand finding, not a guess):
 *   The experience notice used to be appended to the session log as a
 *   `form: 'notice'` user message. Every compaction replaces a seq range on the
 *   session surface (`shadowedRange` / `shadowedSeqs`), so a notice row inside
 *   that range disappears from the transcript for good. Measured on one real
 *   session: 45 notice rows, 44 of them shadowed; the only survivor happened to
 *   sit after the snapshot boundary, which is timing luck, not a guarantee.
 *   Gaps between compaction ranges do not survive either: of 8555 events that
 *   sat in such gaps, 6619 were swept by a later range.
 *
 *   Therefore the notice is rendered as a Client Slot entry instead.
 *   A Slot entry is part of the page, has no seq, and is never touched by
 *   compaction. It also never enters the model context, which is fine: this row
 *   exists for the human reader, and the model reaches the library through the
 *   `experience_*` tools.
 *
 * Data comes from the Host through the `experienceNotice` Session projection
 * (registered in lib/index.js), read here with `useProjection` — the same
 * channel dsh-cost-meter uses for `costUsage`. Nothing is hardcoded: a Turn
 * with no experience activity has no entry, and this component then renders
 * nothing at all.
 *
 * Expandable, like the row it replaced:
 *   The `form: 'notice'` message it supersedes was collapsed by the transcript
 *   and opened on click. A one-line row that cannot be opened throws that away:
 *   the counts say "新增 1 条" but never say WHICH entry, so the reader still has
 *   to guess. The projection therefore also carries up to 8 item titles per
 *   Turn, and this row is a real disclosure control (`<details>`): the summary
 *   line is exactly what was there before, and opening it lists the entries.
 */

/** Placement: the completed Turn's tail row — where the notice row used to appear. */
const SLOT = 'conversation.chat.turnTail';
const ENTRY_ID = 'judgment-vault-notice';
const PROJECTION_KEY = 'experienceNotice';

/**
 * Resident block styling. Theme tokens only, so light/dark both follow the host.
 *
 * Deliberately shaped like the host's other turn-tail rows (`本轮费用`, the
 * compaction notice): a quiet single line, not a card. It must read as part of
 * the transcript, because that is exactly where the old notice row sat.
 * Only the expanded list gets a border, so the collapsed state stays one line.
 */
const STYLE_ID = 'dsh-judgment-vault-notice-style';
const CSS = `
.dv-notice {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  margin: 2px 0;
}
.dv-notice > summary {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  cursor: pointer;
  /* 折叠标记交给浏览器，但去掉默认的三角，用一个与宿主一致的细箭头代替。 */
  list-style: none;
  user-select: none;
  border-radius: 4px;
}
.dv-notice > summary::-webkit-details-marker { display: none; }
.dv-notice > summary:hover .dv-notice__text { color: var(--dsw-alias-label-primary); }
.dv-notice > summary:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dv-notice__chevron {
  flex: 0 0 auto;
  width: 10px;
  color: var(--dsw-alias-state-idle-primary);
  transition: transform 0.12s ease;
}
.dv-notice[open] .dv-notice__chevron { transform: rotate(90deg); }
.dv-notice__mark {
  flex: 0 0 auto;
  color: var(--dsw-alias-state-idle-primary);
}
.dv-notice__text {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dv-notice__list {
  margin: 4px 0 2px 16px;
  padding: 0 0 0 10px;
  border-left: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dv-notice__item {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
.dv-notice__kind {
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
  opacity: 0.75;
}
.dv-notice__item[data-kind="helped"] .dv-notice__kind { color: var(--dsw-alias-state-success-primary); opacity: 1; }
.dv-notice__item[data-kind="hurt"] .dv-notice__kind { color: var(--dsw-alias-state-error-primary); opacity: 1; }
.dv-notice__item[data-kind="exists"] .dv-notice__kind { color: var(--dsw-alias-state-warn-primary); opacity: 1; }
.dv-notice__title {
  flex: 0 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary);
}
`;

window.__ModuleLoader__.load({
  id: 'dsh-judgment-vault',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /**
     * Build the single-line copy from one Turn's counts.
     *
     * 口径由用户定死：只讲「沉淀了」和「用了」两件事。
     *  - 读取（experience_get / neutral 反馈）一律不出现：查看不等于使用。
     *  - 沉淀只报新增；全部是重复写入时说"均已存在"，不谎报成新增。
     *  - 采用只报 helped；hurt 单独列出，因为"没帮上忙"也是结论。
     *
     * 返回 null 表示这一轮什么都没发生——调用方据此不渲染。
     */
    function formatCounts(counts) {
      if (!counts || typeof counts !== 'object') return null;
      const inserted = Number(counts.inserted) || 0;
      const superseded = Number(counts.superseded) || 0;
      const helped = Number(counts.helped) || 0;
      const hurt = Number(counts.hurt) || 0;
      const segments = [];
      if (inserted > 0) {
        let seg = '经验沉淀：新增 ' + inserted + ' 条';
        if (superseded > 0) seg += '，覆盖 ' + superseded + ' 条旧条目';
        segments.push(seg);
      } else if (inserted === 0) {
        // 只有重复写入时三个数字都是 0，但轮尾仍要说「已存在，未新增」。
        const items = Array.isArray(counts.items) ? counts.items : [];
        let exists = 0;
        for (const it of items) {
          if (it && typeof it === 'object' && it.kind === 'exists') exists += 1;
        }
        if (exists === 1) segments.push('经验沉淀：该条已存在，未新增');
        else if (exists > 1) segments.push('经验沉淀：' + exists + ' 条均已存在，未新增');
      }
      if (helped > 0 || hurt > 0) {
        const bits = [];
        if (helped > 0) bits.push('采用 ' + helped + ' 条');
        if (hurt > 0) bits.push('无效 ' + hurt + ' 条');
        segments.push('经验使用：' + bits.join('，'));
      }
      return segments.length ? segments.join('｜') : null;
    }

    /** 展开层每一类动作的名称。顺序即展示顺序，与顶层两段一致：先沉淀，后使用。 */
    const KIND_LABEL = {
      inserted: '新增',
      exists: '已存在',
      helped: '采用',
      hurt: '无效',
    };

    /** 把投影里的 items 整理成可渲染的行；坏数据直接丢掉，不留空行。 */
    function itemRows(counts) {
      const list = counts && Array.isArray(counts.items) ? counts.items : [];
      const rows = [];
      for (const it of list) {
        if (!it || typeof it !== 'object') continue;
        const kind = typeof it.kind === 'string' ? it.kind : '';
        const label = KIND_LABEL[kind];
        if (!label) continue;
        const title = typeof it.title === 'string' ? it.title.trim() : '';
        // 没有标题也留一行：至少让人知道"有一条"，比凭空少一条更诚实。
        rows.push({ kind, label, title });
      }
      return rows;
    }

    /**
     * Resident notice row in the completed Turn's tail.
     *
     * The owner passes `{ turn, seq, openFile }`; `turn.turn` is the Turn
     * number the projection is bucketed by. When the projection has no entry
     * for that Turn — or the channel is not there yet — this returns null,
     * which is exactly the "only show it when something actually happened"
     * requirement: no counts, no row.
     */
    function VaultNotice(props) {
      const useProjection = props && props.useProjection;
      const turnNo = props && props.turn && props.turn.turn;
      // hooks 不能条件调用：useProjection 缺失时也要走同一个调用位。
      const projected = typeof useProjection === 'function'
        ? useProjection(PROJECTION_KEY)
        : undefined;
      if (typeof turnNo !== 'number') return null;
      const turns = projected && projected.turns;
      const counts = turns && turns[String(turnNo)];
      const text = formatCounts(counts);
      if (!text) return null;

      const rows = itemRows(counts);
      // 没有明细时退化成纯文本：不可点，也不显示箭头。
      // 旧会话（ver:1 的 checkpoint）就是这种情况——那一行照旧显示，只是点不开。
      if (rows.length === 0) {
        return h(
          'div',
          { className: 'dv-notice', role: 'status' },
          h('span', { className: 'dv-notice__mark', 'aria-hidden': true }, '\u25C6'),
          h('span', { className: 'dv-notice__text' }, text),
        );
      }

      // <details>/<summary> 而不是自绘开关：它自带键盘操作、屏幕阅读器语义
      // 和"折叠时只显示一行"的行为，正是这里要的。
      //
      // 刻意不传 open、也不用 state（非受控）：传了 open 就是受控属性，
      // 每次重渲染都会把用户刚点开的状态按 prop 覆盖回去——点开又自动合上，
      // 表现为"点不动"。折叠状态本来就属于 DOM，不需要 React 管。
      return h(
        'details',
        { className: 'dv-notice' },
        h(
          'summary',
          null,
          h('span', { className: 'dv-notice__chevron', 'aria-hidden': true }, '\u203A'),
          h('span', { className: 'dv-notice__mark', 'aria-hidden': true }, '\u25C6'),
          h('span', { className: 'dv-notice__text' }, text),
        ),
        h(
          'div',
          { className: 'dv-notice__list' },
          rows.map((row, i) => h(
            'div',
            { className: 'dv-notice__item', 'data-kind': row.kind, key: i },
            h('span', { className: 'dv-notice__kind' }, row.label),
            row.title
              ? h('span', { className: 'dv-notice__title' }, row.title)
              // 只有 id 前缀或标题被清空时，明确说"未记录标题"而不是留白。
              : h('span', { className: 'dv-notice__title' }, '（未记录标题）'),
          )),
        ),
      );
    }

    return {
      // `slots` is the only hard dependency; the owner key is the conversation
      // package, declared in package.json dsh.client.inject.
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const el = document.createElement('style');
          el.id = STYLE_ID;
          el.textContent = CSS;
          document.head.appendChild(el);
          return () => el.remove();
        }, 'judgment-vault: notice styles');

        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            { name: SLOT, id: ENTRY_ID, order: 30 },
            VaultNotice,
          ),
        );
      },
    };
  },
});
