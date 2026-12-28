// The conversation's small pieces (a whole turn is reply.jsx).

import { GenerationStats, JumpToLatest } from '@yuhuanowo/yunui/chat';
import { CodeBlock } from '@yuhuanowo/yunui/patterns';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { Button, Card, IconButton, Popover, PopoverAnchor, PopoverContent } from '@yuhuanowo/yunui';
import { ArrowDown, ArrowUp, Copy as CopyIcon, TextQuote } from 'lucide-react';
import { part, zh } from './lib.jsx';

// A code block of an answer. Its lines are Prism's, highlighted, in the page (slots
// l0, l1 …): find and a selection across the reply work in them.
const code = part((p, act) => {
  const words = {
    copy: p.labels.copy,
    copied: p.labels.copied,
    'codeBlock.lineCount': p.labels.lines,
    'codeBlock.copyFull': p.labels.copy,
    'codeBlock.copyError': p.labels.failed,
    'codeBlock.scrollHorizontally': p.labels.scroll,
    'codeBlock.scrollRegion': p.name,
    'codeBlock.addedLine': p.labels.added,
    'codeBlock.removedLine': p.labels.removed,
  };
  return (
    <YunUIProvider adapters={{ useT: () => (key) => words[key] ?? key }}>
      <CodeBlock code={p.code} language={p.name} onCopy={act.copied} showLineNumbers={p.numbered} lines={p.lines.map((l, i) => ({ kind: l.kind, content: <slot name={`l${i}`} /> }))} />
    </YunUIProvider>
  );
});

export default {
  // The place `jump` (js/theme-hooks.js): back to the newest message, over the box.
  jump: part((p, act) => (
    <div className="absolute bottom-full left-1/2 mb-2 flex -translate-x-1/2 items-center gap-1.5">
      <Card className="flex h-7 items-center rounded-full px-px">
        {[[-1, <ArrowUp />], [1, <ArrowDown />]].map(([by, icon]) => <IconButton key={by} size="sm" data-turn-step={by} label={by < 0 ? (zh() ? '上一個問題（⌥↑）' : 'Previous question (Alt ↑)') : (zh() ? '下一個問題（⌥↓）' : 'Next question (Alt ↓)')} icon={icon} />)}
      </Card>
      {/* (Its name already says how many are new.) */}
      <JumpToLatest label={p.label} count={p.count} countLabel={() => ''} onClick={() => act.press()} />
    </div>
  ), { inline: true }),
  // Words selected in a reply (js/quote.js).
  selection: part((p, act) => (
    <Popover open={p.open}>
      <PopoverAnchor asChild><span aria-hidden="true" style={{ position: 'fixed', left: p.box.x, top: p.box.y, width: p.box.width, height: p.box.height, pointerEvents: 'none' }} /></PopoverAnchor>
      <PopoverContent side="top" updatePositionStrategy="always" className="flex w-auto min-w-0 gap-0.5 p-1" onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()} onPointerDown={(e) => e.preventDefault()} onEscapeKeyDown={() => act.close()} data-testid="selection-bar">
        <Button variant="ghost" size="sm" onClick={() => act.quote()}><TextQuote size={14} />{p.label}</Button>
        <Button variant="ghost" size="sm" onClick={() => act.copy()}><CopyIcon size={14} />{p.copy}</Button>
      </PopoverContent>
    </Popover>
  )),
  codeBlock: {
    drop: code.drop,
    draw(el, props, act) {
      code.draw(el, props, act);
      el.partBody.innerHTML = props.lines.map((l, i) => `<span slot="l${i}">${l.html || '<br>'}</span>`).join('');
    },
  },
  replyStats: part(
    (p) => (
      <GenerationStats
        variant="inline"
        live={p.live}
        tokensPerSecond={p.rate}
        latencyMs={p.timeMs ?? undefined}
        formatNumber={() => p.rateText}
        formatLatency={() => p.timeText}
        labels={{ speed: '' }}
      />
    ),
    { inline: true },
  ),
};
