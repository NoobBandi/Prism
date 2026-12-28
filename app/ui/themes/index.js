// Themes that come as a folder of their own (themes/<id>/theme.js), beside
// Prism's own (js/theme.js). To add one: put its folder here and list it.
//
// A theme.js exports one theme (themes/README.md, "A theme that comes with
// Prism"): its id and name, style sheets and parts, and the colour styles and
// accent colours it offers.

import heroui from './heroui/theme.js';
import onceUi from './once-ui/theme.js';
import shadcn from './shadcn/theme.js';
import yunui from './yunui/theme.js';

export default [yunui, shadcn, heroui, onceUi];
