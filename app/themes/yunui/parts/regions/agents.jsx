// A subagent, a group of them and a hand-off (parts `agent-row`, `agent-group`,
// `handoff-row`, js/agents.js and groups.js): rows of YunUI's AgentTimeline,
// with Prism's own task, steps and report inside them.

import { AgentHandoff, AgentTimeline } from '@yuhuanowo/yunui/ai';
import { Bot, Users } from 'lucide-react';
import { ink, region } from '../lib.jsx';

const STATUS = { running: 'running', done: 'done', failed: 'error', stopped: 'cancelled', awaiting: 'waiting', asking: 'waiting', queued: 'waiting' };

/** One row: its words after the title, its state, and Prism's `body` inside. */
function Row({ p, act, verb, said, icon, body = true }) {
  const word = p.word || p.state;
  return (
    // Its icon begins where a tool's does (reply.jsx).
    <div className="-ml-3"><AgentTimeline
      defaultOpen
      blocks={[{
        kind: 'tool',
        id: String(p.id),
        verb,
        summary: said.filter(Boolean).join(' · ') || undefined,
        status: STATUS[p.status] || 'done',
        duration: p.time || undefined,
        iconNode: icon,
        open: !!p.open,
        outputContent: body ? <slot name="body" /> : undefined,
      }]}
      onToggleRow={() => act.toggle()}
      labels={{ running: word, completed: word, error: word, failed: word, cancelled: word, waiting: word, toolOutput: (v) => v }}
    /></div>
  );
}

/** Who hands on and who takes over, as AgentHandoff knows an agent. */
const handed = (who) => ({ id: who.seed || who.name, color: ink(who.color) });

const nowText = (now) => (now ? [now.verb, now.text].filter(Boolean).join(' ') : '');
const lines = (p) => (p.added || p.removed ? `+${p.added} −${p.removed}` : '');

export default {
  'agent-row': region((p, act) => (
    <div title={p.tip || undefined}>
      <Row p={p} act={act} verb={p.title} said={[...(p.tags || []), nowText(p.now), lines(p)]} icon={<Bot aria-hidden className="size-3.5" />} />
    </div>
  ), ['body']),
  'agent-group': region((p, act) => <Row p={p} act={act} verb={p.title} said={[p.state]} icon={<Users aria-hidden className="size-3.5" />} />, ['body']),
  'handoff-row': region((p, act) => (
    <div title={p.tip || undefined}>
      <Row
        p={p}
        act={act}
        verb={`${p.who.from.name} → ${p.who.to.name}`}
        said={[...(p.tags || []).slice(1), nowText(p.now)]}
        icon={<AgentHandoff size={20} active={!!p.who.to.working} from={handed(p.who.from)} to={handed(p.who.to)} />}
      />
      <slot name="peek" />
    </div>
  ), ['peek', 'body']),
};
