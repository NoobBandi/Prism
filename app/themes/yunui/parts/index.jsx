// Prism's parts drawn by YunUI's own React components. Only props are
// translated here; how they look and move is all YunUI's. `npm run build:parts`
// bundles this, React and YunUI's styles into app/ui/themes/yunui/parts.js.
// One file for each area of the app.

import { parts } from '../../kit/parts.jsx';
import { part, region } from './lib.jsx';
import * as ui from './ui.jsx';
import logo from './logo.js';
import chat from './chat.jsx';
import reply from './reply.jsx';
import composer from './composer.jsx';
import float from './float.jsx';
import picker from './picker.jsx';
import attach from './attach.jsx';
import look from './look.jsx';
import settings from './settings.jsx';
import agent from './agent.jsx';
import decide from './decide.jsx';
import rows from './rows.jsx';
import box from './box.jsx';
import sidebar from './regions/sidebar.jsx';
import home from './regions/home.jsx';
import titlebar from './regions/titlebar.jsx';
import settingsFrame from './regions/settings-frame.jsx';
import projects from './regions/projects.jsx';
import groups from './regions/groups.jsx';
import images from './regions/images.jsx';
import settingsPages from './regions/settings-pages.jsx';
import workbench from './regions/workbench.jsx';
import settingsCards from './regions/settings-cards.jsx';
import providers from './regions/providers.jsx';
import connector from './regions/connector.jsx';
import addProvider from './regions/add-provider.jsx';
import tooltip from './regions/tooltip.jsx';
import forms from './regions/forms.jsx';
import groupTab from './regions/group-tab.jsx';
import onboard from './regions/onboard.jsx';
import viewer from './regions/viewer.jsx';
import about from './regions/about.jsx';
import groupForms from './regions/group-forms.jsx';
import agents from './regions/agents.jsx';
import keep from './regions/keep.jsx';
import panels from './regions/panels.jsx';

// What is written for YunUI comes first; anything else the kit has is drawn with YunUI's components (ui.jsx).
export default { ...parts(ui, { part, region }), ...logo, ...chat, ...reply, ...composer, ...float, ...picker, ...attach, ...look, ...settings, ...agent, ...decide, ...rows, ...box, ...sidebar, ...home, ...titlebar, ...settingsFrame, ...projects, ...groups, ...images, ...settingsPages, ...workbench, ...settingsCards, ...providers, ...groupForms, ...about, ...viewer, ...onboard, ...groupTab, ...forms, ...connector, ...addProvider, ...tooltip, ...agents, ...keep, ...panels };
