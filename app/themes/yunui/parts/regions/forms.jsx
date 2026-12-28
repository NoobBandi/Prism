// A form dialog (part data: js/form-data.js): an SSH host, an MCP server, a
// project, a skill. The words and fields are the form's; no value comes with
// them, each field is asked for its own.

import { useEffect, useLayoutEffect, useRef } from 'react';
import { Button, Checkbox, Chip, Collapsible, CollapsibleContent, CollapsibleTrigger, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, IconButton, InlineCode, Input, ListItem, PasswordInput, Picker, Spinner, Textarea } from '@yuhuanowo/yunui';
import { ChevronDown, Folder, Plus, X } from 'lucide-react';
import { useAside } from '../../../kit/aside.js';
import { composing } from '../menu-shell.jsx';
import { Alert, region, Svg, zh } from '../lib.jsx';

const EYE = { 'zh-TW': { show: '顯示', hide: '隱藏' }, en: { show: 'Show', hide: 'Hide' } };

/**
 * One of the form's fields. React is never given its value (it would write it
 * into an attribute, or a text area's content): it is put into the box.
 */
function Control({ f, act, caret, turn, grow }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const value = act.value(f.id);
    if (ref.current && ref.current.value !== value) ref.current.value = value;
  });
  useEffect(() => {
    if (caret === f.id) ref.current?.focus();
  }, [turn]);
  const covered = f.secret || f.covered;
  const As = f.area ? Textarea : covered ? PasswordInput : Input;
  return (
    <As
      ref={ref}
      {...(As === PasswordInput ? { labels: EYE[zh() ? 'zh-TW' : 'en'] } : {})}
      rows={f.area ? Math.max(f.rows, grow || 1) : undefined}
      className={f.mono ? 'font-mono' : undefined}
      placeholder={f.placeholder}
      aria-label={f.label || undefined}
      maxLength={f.max || undefined}
      readOnly={f.readOnly}
      autoComplete="off"
      autoCapitalize="off"
      spellCheck={false}
      data-field={f.name || f.id}
      onChange={(e) => act.set(f.id, e.target.value)}
      // (After the text is in: the form reads what was pasted from its own box.)
      onPaste={(e) => {
        const text = e.clipboardData.getData('text');
        const box = e.target;
        if (act.paste(f.id, text)) e.preventDefault();
        else setTimeout(() => { act.set(f.id, box.value); act.paste(f.id, text); });
      }}
      onBlur={() => act.blur(f.id)}
      onKeyDown={(e) => {
        if (composing(e) || !['Enter', 'Escape', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
        if (act.key(f.id, e.key, e.shiftKey)) e.preventDefault();
      }}
    />
  );
}

const TONE = { warn: 'text-warning', off: 'text-error', bad: 'text-error', ok: 'text-success', dim: 'text-muted-foreground opacity-70' };

const PICKER = {
  'zh-TW': { placeholder: '請選擇', search: '搜尋', noResults: '沒有符合的項目', clearSearch: '清除搜尋' },
  en: { placeholder: 'Select…', search: 'Search', noResults: 'No matches', clearSearch: 'Clear search' },
};

const Note = ({ b, act }) => (
  <div className={`text-xs break-words ${TONE[b.tone] || 'text-muted-foreground'}`} data-tone={b.tone || undefined}>
    {b.segments.map((x, i) => (x.code ? <InlineCode key={i} className="break-all">{x.text}</InlineCode> : x.text))}
    {b.actions.map((a) => <Button key={a.id} variant="link" size="xs" onClick={() => act.press(a.id)}>{a.text}</Button>)}
  </div>
);

function Press({ b, act, variant = 'secondary', size = 'sm', ...rest }) {
  return <Button variant={variant} size={size} disabled={b.disabled} onClick={() => act.press(b.id)} {...rest}>{b.text}</Button>;
}

/** The form's blocks, in its order. */
function Blocks({ list, act, p }) {
  return list.map((b, i) => <Block key={b.name || b.id || `${b.t}-${i}`} b={b} act={act} p={p} />);
}

function Block({ b, act, p }) {
  switch (b.t) {
    case 'field': {
      // (A label around a group of controls would press the first of them.)
      const As = b.blocks.filter((x) => x.t !== 'note').length === 1 && b.blocks[0].t === 'text' && !b.blocks[0].suggests ? 'label' : 'div';
      return (
        <As className="flex min-w-0 flex-col gap-1.5">
          {b.label ? <span className={`text-xs font-medium ${b.mono ? 'font-mono' : ''}`}>{b.label}{b.note ? <span className="ml-1.5 font-normal text-muted-foreground">{b.note}</span> : null}</span> : null}
          <Blocks list={b.blocks} act={act} p={p} />
        </As>
      );
    }
    case 'text':
      // (What the MCP server is: a line or a pasted config.)
      return <Control f={b} act={act} caret={p.caret} turn={p.turn} grow={b.name === 'target' && b.area ? 3 : 0} />;
    case 'note':
      return <Note b={b} act={act} />;
    case 'row':
      return <div className="flex flex-wrap items-center gap-2 [&>:first-child]:min-w-40 [&>:first-child]:flex-1"><Blocks list={b.blocks} act={act} p={p} /></div>;
    case 'label':
      return <span className="text-xs font-medium">{b.text}</span>;
    case 'select':
      return <Picker aria-label={b.name} value={b.value} options={b.options} searchable={b.options.length > 8} labels={PICKER[zh() ? 'zh-TW' : 'en']} onChange={(v) => act.set(b.id, v)} />;
    case 'check':
      return (
        <label className="flex cursor-pointer items-start gap-2" data-testid="form-check">
          <Checkbox checked={b.checked} onCheckedChange={() => act.press(b.id)} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-ui font-medium">{b.label}</span>
            <span className="truncate font-mono text-2xs text-muted-foreground">{b.line}</span>
            {b.warn ? <span className="text-xs text-warning">{b.warn}</span> : null}
          </span>
        </label>
      );
    case 'seg':
      // (Not Segmented: the choice is read back from the form, which a press only asks.)
      return (
        <div role="group" className="flex flex-wrap gap-1.5">
          {b.options.map((o) => <Chip key={o.id} pressed={o.on} onClick={() => act.press(o.id)}>{o.label}</Chip>)}
        </div>
      );
    case 'suggest':
      return b.items.length ? (
        <ul role="listbox" className="m-0 flex list-none flex-col gap-0.5 p-0" data-testid="form-suggestions">
          {b.items.map((o) => (
            <li key={o.id}>
              <ListItem role="option" aria-selected={o.on} className={o.on ? 'active' : undefined} onMouseDown={(e) => { e.preventDefault(); act.down(o.id); }}>
                <span className="shrink-0 text-ui font-medium">{o.name}</span>
                <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">{o.line}</span>
              </ListItem>
            </li>
          ))}
        </ul>
      ) : null;
    case 'pairs':
      return (
        <div className="flex flex-col gap-1.5" data-testid="form-pairs">
          {b.rows.map((r) => (
            <div key={r.name.id} className="flex items-start gap-1.5" data-testid="form-pair">
              <div className="w-2/5 min-w-0"><Control f={r.name} act={act} caret={p.caret} turn={p.turn} /></div>
              <div className="min-w-0 flex-1"><Control f={r.value} act={act} caret={p.caret} turn={p.turn} /></div>
              <IconButton size="sm" label={r.remove.label} icon={<X />} onClick={() => act.press(r.remove.id)} />
            </div>
          ))}
          <div><Button variant="ghost" size="xs" data-testid="form-pair-add" onClick={() => act.press(b.add.id)}><Plus size={13} />{b.add.text}</Button></div>
        </div>
      );
    case 'more':
      return (
        <Collapsible open={b.open} onOpenChange={() => act.press(b.id)}>
          <CollapsibleTrigger asChild><Button variant="ghost" size="xs" data-testid="form-more">{b.label}<ChevronDown size={13} className={b.open ? 'rotate-180' : ''} /></Button></CollapsibleTrigger>
          <CollapsibleContent>
            {b.pre ? <pre className="m-0 mt-2 max-h-40 overflow-auto font-mono text-2xs whitespace-pre-wrap break-all text-muted-foreground">{b.pre}</pre> : null}
            {b.blocks.length ? <div className="flex flex-col gap-4 pt-3"><Blocks list={b.blocks} act={act} p={p} /></div> : null}
          </CollapsibleContent>
        </Collapsible>
      );
    case 'result':
      return b.tone === 'busy'
        ? <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="form-result"><Spinner size="sm" label={b.title} />{b.title}</div>
        : (
          <Alert variant={b.tone} title={b.title} data-testid="form-result" data-code={b.code}>
            {b.lines.map((l) => <div key={l} className="break-words">{l}</div>)}
          </Alert>
        );
    case 'chips':
      return (
        <div role="group" aria-label={b.label} className="flex flex-wrap gap-1.5">
          {b.chips.map((c) => <Chip key={c.id} pressed={c.pressed} title={c.label} onClick={() => act.press(c.id)}>{c.text}</Chip>)}
        </div>
      );
    case 'button':
      if (b.link) return <div><Press b={b} act={act} variant="link" size="xs" /></div>;
      if (!b.folder) return <div className="shrink-0"><Press b={b} act={act} data-testid="form-button" /></div>;
      // (The folder of a project: its name, where it is, "change".)
      return (
        <Button variant="outline" className="justify-start gap-2" title={b.label || undefined} data-testid="form-pick" onClick={() => act.press(b.id)}>
          <Folder size={14} />
          <span className="shrink-0 truncate">{b.words[0] || b.text}</span>
          <span className="min-w-0 flex-1 truncate text-left font-mono text-2xs text-muted-foreground">{b.words[1]}</span>
          {b.words[2] ? <span className="shrink-0 text-xs text-muted-foreground">{b.words[2]}</span> : null}
        </Button>
      );
    default:
      return null;
  }
}

export function Form({ p, act }) {
  const body = useRef(null);
  const listed = p.blocks.some((b) => b.t === 'field' && b.blocks.some((x) => x.t === 'suggest' && x.items.length));
  const lead = p.footer.filter((b) => !b.primary && !b.cancel);
  const aside = useAside();
  return (
    <Dialog open={!aside} onOpenChange={(open) => !open && !aside && act.close()}>
      <DialogContent
        ref={body}
        className={p.wide ? 'max-w-2xl' : undefined}
        closeLabel={p.closeLabel}
        data-testid="theme-form"
        onCloseAutoFocus={(e) => e.preventDefault()}
        aria-describedby={undefined}
        // (The caret goes where Prism puts it, else the first box.)
        onOpenAutoFocus={(e) => { e.preventDefault(); if (!p.caret) body.current?.querySelector('input, textarea')?.focus(); }}
        // Esc closes a list of suggestions first: the field has told Prism.
        // (A form reached from a list goes back to it.)
        onEscapeKeyDown={(e) => {
          if (p.back) act.escape();
          if (p.back || listed) e.preventDefault();
        }}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{p.logo ? <span className="mr-2 inline-flex align-middle [&_svg]:size-5" aria-hidden="true"><Svg markup={p.logo} /></span> : null}{p.title}</DialogTitle>
          {p.sub ? <Note b={p.sub} act={act} /> : null}
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <Blocks list={p.blocks} act={act} p={p} />
          {p.error ? <Alert variant="error"><span className="whitespace-pre-line" data-testid="form-error">{p.error}</span></Alert> : null}
        </div>
        <DialogFooter>
          {p.footnote ? <span className="mr-auto text-xs text-muted-foreground">{p.footnote}</span> : null}
          {lead.map((b) => <Press key={b.id} b={b} act={act} className={p.footnote ? undefined : 'mr-auto'} data-testid="form-lead" />)}
          {p.footer.filter((b) => b.cancel).map((b) => <Press key={b.id} b={b} act={act} variant="ghost" />)}
          {p.footer.filter((b) => b.primary).map((b) => <Press key={b.id} b={b} act={act} variant="default" data-testid="form-save" />)}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// (A form with something this doesn't know stays Prism's, shown as it is.)
export default {
  'form-layer': region((p, act) => (p.blocks ? <Form p={p} act={act} /> : <slot name="rest" />), [''], 'display:contents'),
};
