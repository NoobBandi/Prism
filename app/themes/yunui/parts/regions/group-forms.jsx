// Groups' create form and member dialog (part data: js/groups-view.js).

import { useRef } from 'react';
import { useTyped } from '../../../kit/shapes.jsx';
import { Button, Checkbox, ChoiceCard, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, PaletteSwatches, Picker, Segmented, Textarea, Field, Steps } from '@yuhuanowo/yunui';
import { ChevronRight, Trash2 } from 'lucide-react';
import { useAside } from '../../../kit/aside.js';
import { composing } from '../menu-shell.jsx';
import { Alert, Face, memberColour, palette, part, region, zh } from '../lib.jsx';
import { Models } from '../models.jsx';

const PICKER = {
  'zh-TW': { placeholder: '請選擇', search: '搜尋', noResults: '沒有符合的項目', clearSearch: '清除搜尋' },
  en: { placeholder: 'Select…', search: 'Search', noResults: 'No matches', clearSearch: 'Clear search' },
};

/** A field whose words are written to Prism's as they are typed; what Prism changes wins. */
function Live({ as: As = Input, value, onValue, ...props }) {
  const [text, type] = useTyped(value, onValue);
  return <As {...props} value={text} onChange={(e) => type(e.target.value)} />;
}

const Group = ({ label, note, hint, children }) => <Field label={label} optional={!!note} labels={{ optional: note }} hint={hint}>{children}</Field>;

/** The two steps of making a group, as YunUI's Steps: where one is, by their names. */
export const GroupSteps = ({ p, className }) => (
  <Steps orientation="horizontal" className={className} current={p.current} steps={p.steps.map((title) => ({ title }))} labels={zh() ? { done: '已完成', position: (n, all) => `第 ${n} 步，共 ${all} 步` } : { done: 'Completed', position: (n, all) => `Step ${n} of ${all}` }} />
);

const picks = (options) => options.map((o) => ({ value: o.value, label: o.label, description: o.sub, group: o.group || undefined, disabled: o.disabled }));

function Create({ p, act }) {
  const w = PICKER[zh() ? 'zh-TW' : 'en'];
  const name = useRef(null);
  const chosen = p.folder.options.find((o) => o.value === p.folder.value);
  const submit = (e) => {
    if (e.key === 'Enter' && !composing(e)) act.next();
  };
  return (
    <div className="mx-auto flex w-full max-w-[520px] flex-col gap-5 px-4 py-8" data-testid="group-create">
      <header className="flex flex-col items-start gap-1.5">
        <GroupSteps p={p} className="-mx-1.5 mb-2 w-[calc(100%+0.75rem)]" />
        <h1 className="m-0 text-xl font-semibold">{p.title}</h1>
        <p className="m-0 text-sm text-muted-foreground">{p.sub}</p>
      </header>
      <Field label={p.groupName.label} count>
        <Live ref={name} data-kit-focus="" data-testid="group-name" maxLength={60} autoComplete="off" spellCheck={false} value={p.groupName.value} placeholder={p.groupName.placeholder} onValue={(v) => act.set('name', v)} onKeyDown={submit} />
      </Field>
      <Field label={p.description.label} optional={!!p.description.note} labels={{ optional: p.description.note }} count>
        <Live maxLength={140} autoComplete="off" spellCheck={false} value={p.description.value} placeholder={p.description.placeholder} onValue={(v) => act.set('description', v)} onKeyDown={submit} />
      </Field>
      {/* (The field shows only the folder's name: what it is, under it.) */}
      <Group label={p.folder.label} hint={<>{chosen?.sub ? <span className="block break-all">{chosen.sub}</span> : null}{p.folder.hint}</>}>
        <div data-testid="group-create-folder"><Picker aria-label={p.folder.label} value={p.folder.value} options={picks(p.folder.options)} labels={{ ...w, placeholder: p.folder.options.find((o) => !o.value)?.label || w.placeholder }} onChange={act.folder} /></div>
      </Group>
      <Group label={p.from.label}>
        <div className="grid grid-cols-2 gap-2">
          {p.from.options.map((o) => <ChoiceCard key={o.value} data-from={o.value} selected={p.from.value === o.value} title={o.title} description={o.desc} onClick={() => act.from(o.value)} />)}
        </div>
      </Group>
      {p.error ? <Alert variant="error">{p.error}</Alert> : null}
      <div className="flex justify-end gap-2">
        {p.cancel ? <Button variant="ghost" onClick={() => act.back()}>{p.cancel}</Button> : null}
        <Button data-testid="group-save" disabled={p.busy} onClick={() => act.next()}>{p.next}<ChevronRight size={14} /></Button>
      </div>
    </div>
  );
}

function Member({ p, act }) {
  const w = PICKER[zh() ? 'zh-TW' : 'en'];
  const name = useRef(null);
  const toggle = (e) => {
    // ⌘↩ saves from the expertise box too (Prism's own listener sees the box as ours).
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !composing(e)) act.save();
  };
  const enter = (e) => {
    if (e.key === 'Enter' && !composing(e)) act.save();
  };
  const aside = useAside();
  return (
    <Dialog open={!aside} onOpenChange={(open) => !open && !aside && act.close()}>
      <DialogContent onCloseAutoFocus={(e) => e.preventDefault()} closeLabel={p.close} data-testid="group-member-dialog" onKeyDown={toggle} onOpenAutoFocus={(e) => { e.preventDefault(); name.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>{p.title}</DialogTitle>
          {p.intro ? <DialogDescription>{p.intro}</DialogDescription> : null}
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <Face id={p.seed} color={p.color.value} size={40} />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Field label={p.member.label} count>
                <Live ref={name} data-testid="group-member-name" maxLength={40} autoComplete="off" spellCheck={false} value={p.member.value} placeholder={p.member.placeholder} onValue={(v) => act.set('name', v)} onKeyDown={enter} />
              </Field>
              <PaletteSwatches label={p.color.label} size="sm" palettes={p.color.options.map(palette)} value={palette(p.color.value)} onChange={(c) => act.set('color', memberColour(c))} />
            </div>
          </div>
          {p.roles ? (
            <Group label={p.roles.label} note={p.roles.note}>
              <div className="flex flex-wrap gap-1.5">
                {p.roles.options.map((r) => <Button key={r.value} variant={p.roles.value === r.value ? 'secondary' : 'outline'} size="sm" aria-pressed={p.roles.value === r.value} data-testid={`group-role-${r.value}`} onClick={() => act.role(r.value)}>{r.label}</Button>)}
              </div>
            </Group>
          ) : null}
          <Field label={p.position.label} hint={p.position.hint} count>
            <Live data-testid="group-member-title" maxLength={60} autoComplete="off" spellCheck={false} value={p.position.value} placeholder={p.position.placeholder} onValue={(v) => act.set('title', v)} onKeyDown={enter} />
          </Field>
          <Group label={p.model.label}>
            <div className="flex flex-wrap items-center gap-2">
              {p.kind ? <Segmented aria-label={p.kind.label} value={p.kind.value} options={p.kind.options} onChange={(v) => act.set('kind', v)} /> : null}
              <div className="min-w-40 flex-1" data-testid="group-member-modelsel"><Models aria-label={p.model.label} value={p.model.value} options={p.model.options} labels={w} onChange={(v) => act.set('model', v)} /></div>
            </div>
          </Group>
          {p.perm ? (
            <Group label={p.perm.label} hint={p.perm.hint}>
              <Segmented aria-label={p.perm.label} value={p.perm.value} options={p.perm.options} onChange={(v) => act.set('perm', v)} />
            </Group>
          ) : null}
          <Field label={p.persona.label} optional={!!p.persona.note} labels={{ optional: p.persona.note }} hint={p.persona.hint}>
            <Live as={Textarea} rows={3} data-testid="group-member-persona" value={p.persona.value} placeholder={p.persona.placeholder} onValue={(v) => act.set('persona', v)} />
          </Field>
          {p.lead ? (
            <label className="flex cursor-pointer items-start gap-2">
              <Checkbox checked={p.lead.checked} onCheckedChange={(v) => act.set('lead', v)} />
              <span className="flex flex-col"><span className="text-ui font-medium">{p.lead.label}</span><span className="text-xs text-muted-foreground">{p.lead.desc}</span></span>
            </label>
          ) : null}
          {p.leadNote ? <Alert variant="neutral">{p.leadNote}</Alert> : null}
          {p.error ? <Alert variant="error">{p.error}</Alert> : null}
        </div>
        <DialogFooter>
          {p.remove ? <Button variant="destructive" size="sm" className="mr-auto" disabled={p.remove.disabled} onClick={() => act.remove()}><Trash2 size={14} />{p.remove.label}</Button> : null}
          <Button variant="ghost" size="sm" onClick={() => act.close()}>{p.cancel}</Button>
          <Button size="sm" disabled={p.busy} data-testid="group-member-save" onClick={() => act.save()}>{p.save}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default {
  // (Between the form's closing and its removal there is nothing of its own to draw.)
  'group-create': region((p, act) => (p.groupName ? <Create p={p} act={act} /> : null)),
  'group-member': part((p, act) => (p.member ? <Member p={p} act={act} /> : null)),
};
