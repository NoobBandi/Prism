// What the agent asks the person: an approval, a question, and the answer given.

import { Badge, Button, Card, Row, Stack } from '@yuhuanowo/yunui';
import { CodeBlock } from '@yuhuanowo/yunui/patterns';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { AgentTimeline, ApprovalQuestion } from '@yuhuanowo/yunui/ai';
import { useEffect, useRef, useState } from 'react';
import { useTypedAll } from '../../kit/shapes.jsx';
import { Alert, nothing, part } from './lib.jsx';

// What is asked about: the command or arguments whole, exact and wrapped; a
// file's change is YunUI's code block. What scrolls says that there is more.
// Should any of it fail to draw, there are no answers and Prism shows its own
// box (approval.js).
let diffHidden = false;

/** A box that scrolls, and says so under it: a scroll bar may not be seen until it is used, and what is asked would look
 *  complete when it is not. */
function Scrolls({ says, children }) {
  const box = useRef(null);
  const [at, setAt] = useState('');
  useEffect(() => {
    const el = box.current;
    const look = () => setAt(el.scrollHeight - el.clientHeight <= 4 ? '' : el.scrollHeight - el.clientHeight - el.scrollTop <= 4 ? 'end' : 'more');
    const sizes = new ResizeObserver(look);
    for (const x of [el, ...el.children]) sizes.observe(x);
    el.addEventListener('scroll', look, { passive: true });
    look();
    return () => { sizes.disconnect(); el.removeEventListener('scroll', look); };
  }, []);
  return (
    <>
      <div ref={box} className="max-h-64 overflow-y-auto">{children}</div>
      {at ? <Button size="xs" variant="ghost" className="self-start" disabled={at === 'end'} data-ap-below={at} onClick={() => box.current.scrollBy({ top: box.current.clientHeight * 0.85 })}>{says[at]}</Button> : null}
    </>
  );
}

const lineOf = (r) => ({
  content: r.text,
  kind: r.type === 'add' ? 'add' : r.type === 'del' ? 'remove' : 'context',
  oldNumber: r.old === '' || r.old === undefined ? null : r.old,
  number: r.new === '' || r.new === undefined ? null : r.new,
});
const Counts = ({ add, del }) => <span className="shrink-0 tabular-nums"><span className="text-(--success)">+{add}</span> <span className="text-(--error)">−{del}</span></span>;

function Diff({ file, below, folds = true }) {
  const [folded, setHidden] = useState(diffHidden);
  const hidden = folds && folded;
  if (!file.rows.length) return <Alert variant="neutral" title={file.empty} />;
  // Several files in one request: each one's changes under its own name.
  const parts = file.rows.reduce((out, r) => {
    if (r.type === 'file') out.push({ head: r, rows: [] });
    else (out.at(-1) || out[out.push({ rows: [] }) - 1]).rows.push(r);
    return out;
  }, []);
  return (
    <Stack gap={1}>
      <Row gap={2} align="center" className="min-w-0 text-xs">
        <span className="min-w-0 flex-1 break-all font-mono">{file.path}</span>
        <Counts add={file.add} del={file.del} />
        {folds ? <Button size="xs" variant="ghost" className="shrink-0" aria-expanded={!hidden} data-ap-fold="" onClick={() => setHidden((diffHidden = !hidden))}>{hidden ? file.show : file.hide}</Button> : null}
      </Row>
      {hidden ? null : (
          <Scrolls says={below}>
            {parts.map((x, i) => (
              <YunUIProvider key={i} adapters={{ useT: () => (key) => ({ ...file.labels, ...(x.head && { lineCount: x.head.lines }) })[key.replace('codeBlock.', '')] ?? key }}>
              <div>
                {x.head ? (
                  <Row gap={2} align="center" className="min-w-0 pt-2 pr-2 text-xs" data-ap-file="">
                    <span className="min-w-0 flex-1 break-all font-mono font-medium">{x.head.text}</span>
                    {x.head.note ? <span className="text-muted-foreground">{x.head.note}</span> : null}
                    <Counts add={x.head.add} del={x.head.del} />
                  </Row>
                ) : null}
                {/* Long lines wrap: nothing of a change is off to the side. */}
                {x.rows.length ? <CodeBlock copyable={false} language="diff" showLineNumbers wrap lines={x.rows.map(lineOf)} /> : null}
              </div>
              </YunUIProvider>
            ))}
          </Scrolls>
      )}
    </Stack>
  );
}

/** What is asked about, besides the command itself. */
export function About({ p, folds }) {
  const d = p.detail;
  const where = d.host || d.target || d.cwd || d.site;
  return (
    <>
      {p.prod ? <Alert variant="error" title={p.prodTitle}>{p.prodNote}</Alert> : null}
      {d.denied ? <Alert variant="error" title={d.denied.title}><span className="whitespace-pre-wrap break-all font-mono text-xs">{d.denied.text}</span></Alert> : null}
      {d.code ? <div className="rounded-xl bg-tile px-2.5 py-2"><Scrolls says={d.below}><pre className="m-0 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap">{d.code}</pre></Scrolls></div> : null}
      {d.file ? <Diff file={d.file} below={d.below} folds={folds} /> : null}
      {where ? (
        <Row gap={2} align="center" wrap className="text-xs text-muted-foreground">
          {d.host ? <Badge variant={d.host.prod ? 'error' : 'outline'}>{d.host.label}</Badge> : null}
          {d.target ? <span className="break-all font-mono">{d.target}</span> : null}
          {d.site ? <span className="break-all font-mono">{d.site}</span> : null}
          {d.cwd ? <span className="break-all font-mono">{d.cwd}</span> : null}
        </Row>
      ) : null}
      {d.notes.map((n) => <Alert key={n.text} variant={n.warn ? 'warning' : 'neutral'} title={n.text} />)}
    </>
  );
}

// Prism's answers on YunUI's three buttons, in the same order.
const ANSWER = { approve: 'allow', approve_for_session: 'always', deny: 'deny' };

// What Prism's handlers read from a button (approval.js).
const attributes = (o, on) => ({
  'data-decision': o.decision,
  'data-testid': 'approval-option',
  'data-tell': o.tell ? '' : undefined,
  'data-stop': o.stop ? '' : undefined,
  'data-selected': String(on),
});

function Approval({ p }) {
  const choices = p.choices.map((o, i) => ({ ...o, answer: ANSWER[o.decision], attributes: attributes(o, i === p.selected) }));
  const label = (answer) => choices.find((o) => o.answer === answer)?.label;
  const deny = choices.find((o) => o.answer === 'deny');
  return (
    <Card className={`px-1 py-1 ${p.prod ? 'border-(--error)' : ''}`}>
      <AgentTimeline
        blocks={[{
          kind: 'approval',
          id: 'ask',
          title: p.title,
          verb: p.tool,
          message: p.from || undefined,
          content: <About p={p} />,
          allowLabel: label('allow'),
          alwaysLabel: label('always'),
          denyLabel: deny.note ? `${deny.label} (${deny.note})` : deny.label,
          answerAttributes: Object.fromEntries(choices.map((o) => [o.answer, o.attributes])),
          queue: p.more ? { current: 1, total: p.more + 1 } : undefined,
          // Prism's keys: the number, ↵ on the chosen one, Esc for the refusal.
          keyHints: Object.fromEntries(choices.map((o, i) => [o.answer, [i + 1, o.tell ? 'esc' : i === p.selected ? '↵' : ''].join(' ').trim()])),
        }]}
        labels={{ waiting: p.waiting, queue: () => p.queue }}
        onApprove={nothing}
        onApproveAlways={nothing}
        onReject={nothing}
      />
    </Card>
  );
}

// Several decisions, one note, send or take the defaults: YunUI's questionnaire.
// Prism keeps the picks; this only translates them.
function AskCard({ p, act }) {
  const it = p.items[p.tab];
  const last = p.items.length - 1;
  // Typed words show at once: Prism's redraw comes a moment later (an IME must not wait for it).
  const [shown, type] = useTypedAll({ note: p.note, ...Object.fromEntries(p.items.map((x) => [x.i, x.text])) });
  const note = shown('note');
  const textOf = (x) => shown(x.i);

  const questions = p.items.map((x) => ({
    id: String(x.i),
    title: x.question,
    message: (
      <Row gap={2} align="center">
        <Badge variant="secondary">{x.header}</Badge>
        {x.multi ? <span>{p.labels.many}</span> : null}
      </Row>
    ),
    type: x.multi ? 'multiple' : 'single',
    // Nothing picked is an answer too.
    required: false,
    options: x.options.map((o) => ({
      id: o.value,
      label: <>{o.label}{o.rec ? <Badge variant="info" className="ml-2">{p.labels.rec}</Badge> : null}</>,
      detail: o.description || undefined,
    })),
    other: { id: x.otherValue, label: p.labels.other, placeholder: x.missing ? p.labels.needOther : p.labels.otherPh },
    // One note for the whole card, asked with the last question.
    notes: x.i === last ? { label: p.labels.noteLabel, placeholder: p.labels.note } : false,
  }));
  const ids = (x) => [...x.on, ...(x.otherOn ? [x.otherValue] : [])];
  const answers = Object.fromEntries(p.items.map((x) => [String(x.i), { optionIds: ids(x), otherText: textOf(x), notes: note }]));

  const change = (next) => {
    const a = next[String(it.i)];
    const was = ids(it);
    const changed = [...a.optionIds.filter((v) => !was.includes(v)), ...was.filter((v) => !a.optionIds.includes(v))];
    if ((a.notes ?? '') !== note) {
      type('note', a.notes);
      act.note(a.notes);
    } else if (changed.length) {
      // (YunUI moves on by itself: Prism is told not to.)
      if (it.multi) changed.forEach((v) => act.check(it.i, v, a.optionIds.includes(v)));
      else act.pick(it.i, a.optionIds[0], true);
    } else if ((a.otherText ?? '') !== textOf(it)) {
      type(it.i, a.otherText);
      act.text(it.i, a.otherText);
    }
  };

  return (
    <div data-testid="ask-card">
      <ApprovalQuestion
        className="max-w-full"
        questions={questions}
        activeQuestionId={String(it.i)}
        answers={answers}
        onAnswersChange={change}
        onActiveQuestionChange={(id) => act.tab(+id)}
        onSubmit={act.send}
        submitting={p.sent}
        pageMarks
        canSubmitAnytime
        keyHints
        footer={<Button size="sm" variant="ghost" disabled={p.sent} data-testid="ask-defaults" onClick={act.defaults}>{p.labels.defaults}</Button>}
        labels={{
          back: p.labels.back,
          next: p.labels.next,
          submit: p.labels.send,
          submitting: p.labels.send,
          notes: p.labels.noteLabel,
          pages: p.labels.tabs,
          page: (n, title) => `${n}. ${title}`,
          progress: (n, total) => `${n} / ${total}`,
        }}
      />
    </div>
  );
}

const askAnswered = (p) => (
  <Card className="p-3" data-testid="group-answered">
    <Stack gap={2}>
      <Row gap={2} align="center">
        <Badge variant="success">{p.title}</Badge>
        {p.when ? <time className="ml-auto text-xs text-muted-foreground">{p.when}</time> : null}
      </Row>
      <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5">
        {p.rows.map((r, i) => [
          <span key={`h${i}`} className="text-xs text-muted-foreground">{r.head}</span>,
          <span key={`v${i}`} className="min-w-0 text-sm break-words">{r.val}</span>,
          <span key={`m${i}`} className="flex gap-1">{r.marks.map((m) => <Badge key={m} variant="outline">{m}</Badge>)}</span>,
        ])}
      </div>
    </Stack>
  </Card>
);

export default {
  approval: part((p) => <Approval p={p} />),
  askCard: part((p, act) => <AskCard p={p} act={act} />),
  askAnswered: part(askAnswered),
};
