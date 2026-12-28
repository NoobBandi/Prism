// The workbench's header (part `workbench-header`, js/workbench.js): its tabs as
// YunUI's closable NavTabs, and the tools at the end. In place of a file
// (`workbench-note`), YunUI's StateMessage.

import { IconButton, NavTabs, Spinner, StateMessage, StatusIndicator } from '@yuhuanowo/yunui';
import { FileText, Globe, Maximize2, Minimize2, PanelRightClose, Search } from 'lucide-react';
import { fill, region, Svg, zh } from '../lib.jsx';
import { output } from '../words.js';
import { CommandOutput } from '@yuhuanowo/yunui/ai';
import { SplitHandle } from '@yuhuanowo/yunui/patterns';

const Head = ({ p, act }) => (
  <div className="flex h-full w-full min-w-0 items-center gap-1 py-1">
    <NavTabs
      className="min-w-0 flex-1"
      ariaLabel={zh() ? '分頁' : 'Tabs'}
      tabs={p.tabs.map((x) => ({
        key: x.id,
        label: (
          <span className="flex max-w-48 items-center gap-1.5" data-tab={x.id} title={x.title || undefined}>
            <Svg markup={x.icon} />
            <span className="min-w-0 truncate">{x.name}</span>
            {x.running && <Spinner aria-hidden size="xs" />}
            {x.dirty && <StatusIndicator status="away" />}
          </span>
        ),
      }))}
      activeKey={p.tabs.find((x) => x.active)?.id || ''}
      onChange={act.select}
      onClose={act.close}
      closeLabel={(key) => `${p.labels.close} ${p.tabs.find((x) => x.id === key)?.name || ''}`}
    />
    <IconButton size="sm" label={p.labels.quickOpen} icon={<Search />} onClick={() => act.quickOpen()} />
    <IconButton size="sm" label={p.labels.newBrowser} icon={<Globe />} onClick={() => act.newBrowser()} />
    <IconButton size="sm" label={p.labels.maximize} pressed={p.maximized} icon={p.maximized ? <Minimize2 /> : <Maximize2 />} onClick={() => act.maximize()} />
    <IconButton size="sm" label={p.labels.hide} icon={<PanelRightClose />} onClick={() => act.hide()} />
  </div>
);

// A file that is being read, can't be shown, or is gone. (Its place centres it.)
const Note = ({ p }) => <StateMessage data-testid="workbench-note" status={p.busy ? 'loading' : p.bad ? 'error' : 'empty'} size="panel" icon={p.busy || p.bad ? undefined : <FileText />} title={p.words || undefined} />;

// What a background program writes: YunUI's CommandOutput, filling Prism's box (which then has nothing to scroll).
// 「跟隨輸出」 and it are one switch: scrolling up lets go, and says so to Prism.
const Output = ({ p, act }) => (
  <div className="flex h-full min-h-0 flex-col gap-1">
    {p.skipped ? <p className="m-0 shrink-0 text-xs text-muted-foreground">{p.skipped}</p> : null}
    <CommandOutput output={p.text} running={p.running} exitCode={p.exitCode} follow={p.follow} onFollowChange={(on) => act.follow(on)} labels={output()} className="flex min-h-0 flex-1 flex-col" heightClass="min-h-0 max-h-none flex-1" />
  </div>
);

export default {
  'job-output': (() => {
    const base = region((p, act) => (p.text === undefined ? null : <Output p={p} act={act} />), [], 'width:100%;height:100%;min-width:0');
    return { ...base, draw(el, props, act) { base.draw(el, props, act); fill(el); } };
  })(),
  // The edge between the conversation and the workbench, by pointer and by keys.
  'workbench-resize': (() => {
    const base = region((p, act) => (
      <SplitHandle value={p.width} min={p.min} max={p.max} rest={p.rest} grow={-1} label={p.label} onLive={act.live} onCommit={act.keep} className="h-full" />
    ), [], 'width:100%;height:100%');
    return { ...base, draw(el, props, act) { base.draw(el, props, act); fill(el); } };
  })(),
  'workbench-note': region((p) => <Note p={p} />, [], 'width:100%;min-width:0'),
  'workbench-header': region((p, act) => <Head p={p} act={act} />, [], 'width:100%;min-width:0'),
};
