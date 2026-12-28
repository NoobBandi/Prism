// A new conversation (part `home`, js/chat.js): YunUI's empty chat. Prism's
// logo, letter field and glow are its own look: here there is none of them.

import { Button, Kbd } from '@yuhuanowo/yunui';
import { ChatEmptyState } from '@yuhuanowo/yunui/chat';
import { part, Svg } from '../lib.jsx';

/** No provider yet: the same greeting, with the providers to start from. */
const FirstRun = ({ p, act }) => (
  <div className="flex flex-col items-center gap-3">
    <ChatEmptyState title={p.title} subtitle={p.sub && <span className="block">{p.sub}</span>} />
    <div className="flex max-w-lg flex-wrap justify-center gap-2" data-testid="home-presets">
      {p.presets.map((x) => (
        <Button key={x.id} variant="outline" size="sm" data-preset={x.id} onClick={() => act.preset(x.id)}>
          <span className="flex size-4 items-center justify-center [&_svg]:size-4"><Svg markup={x.logo} /></span>
          {x.name}
        </Button>
      ))}
    </div>
    <div className="flex flex-wrap items-center justify-center gap-1">
      <span className="text-xs text-muted-foreground">{p.selfLabel}</span>
      {p.servers.map((x) => <Button key={x.id} variant="ghost" size="xs" onClick={() => act.preset(x.id)}>{x.name}</Button>)}
      <Button variant="ghost" size="xs" onClick={() => act.moreServers()}>{p.moreServers}</Button>
    </div>
    <Button variant="ghost" size="sm" onClick={() => act.moreProviders()}>{p.more}<Kbd>{p.moreKbd}</Kbd></Button>
  </div>
);

const base = part((p, act) => (
  <div data-testid="theme-home">
    {p.firstRun ? <FirstRun p={p.firstRun} act={act} /> : <ChatEmptyState avatar={<img src={p.mark} alt="" className="h-14 w-auto" draggable={false} />} title={p.greeting} subtitle={p.sub && <span className="block">{p.sub}</span>} />}
  </div>
), { inline: true });

export default {
  home: {
    ...base,
    draw(el, props, act) {
      base.draw(el, props, act);
      el.partBody.style.width = '100%';
    },
  },
};
