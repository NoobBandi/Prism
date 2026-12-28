# Theme hooks: every place a theme can reach

For theme authors. How to use them: [app/ui/themes/README.md](../app/ui/themes/README.md)
("Parts" and "Places"). A name is a promised interface; class names are not.
`node scripts/theme-hooks.mjs` checks this table against the code.

- **CSS** (any theme): `[data-ui="<name>"]`, for the names in kebab-case and `list-row` and the like.
- **Part** (bundled themes): a part of that name draws the place.
- The camelCase names are parts with props of their own; they have no `data-ui`.

What a part of a name gets (the last column):

- **own data**: data and actions made for the place, so a theme can arrange it
  as it likes (README, "Parts" and "Places").
- **generic**: the props every place has (its words, states and the pressable
  things inside, `items`). A theme can restyle and redraw it; where another
  place has the whole data, that one is named.
- **CSS only**: no part. Content (a terminal, a web page, a document, a video,
  what an SSH server says) is only ever framed.

| Name | Area | Where (app/ui/js) | What a part gets |
| --- | --- | --- | --- |
| `main` | The window | index.html | none |
| `page` | The window | index.html (`#view-chat`, `#view-images`, `#view-projects`, `#view-groups`) | none |
| `conversation` | The window | index.html | none |
| `message-list` | The window | index.html; chat.js | none |
| `user-message` | The window | chat.js | none |
| `composer-area` | The window | index.html | none |
| `settings-layer` | The window | index.html; settings.js | none |
| `dialog-layer` | The window | dialogs.js, form-modal.js, groups-view.js | none |
| `backdrop` | The window | settings.js, dialogs.js | none |
| `toast-area` | The window | dialogs.js | none (part `toasts`) |
| `toast` | The window | dialogs.js | none (part `toasts`) |
| `context-menu` | The window | contextmenu.js, plus-menu.js, keep-chip.js | none (part `menu`) |
| `context-menu-item` | The window | contextmenu.js, plus-menu.js | none (part `menu`) |
| `title-bar` | Title bar, sidebar | index.html; app.js:renderTitlebar | own data |
| `title-bar-button` | Title bar, sidebar | app.js:renderTitlebar | generic (its data is in `title-bar`) |
| `sidebar` | Title bar, sidebar | index.html; sidebar.js:render | own data |
| `sidebar-rail` | Title bar, sidebar | sidebar.js:miniHtml | generic (its data is in `sidebar`) |
| `sidebar-nav` | Title bar, sidebar | sidebar.js:navHtml | generic (its data is in `sidebar`) |
| `nav-item` | Title bar, sidebar | sidebar.js:navHtml, miniHtml | generic (its data is in `sidebar`) |
| `sidebar-section` | Title bar, sidebar | sidebar.js:sessionsHtml | generic (its data is in `sidebar`) |
| `sidebar-group` | Title bar, sidebar | sidebar.js:sessionsHtml | generic (its data is in `sidebar`) |
| `project-folder` | Title bar, sidebar | sidebar.js:projectHtml | generic (its data is in `sidebar`) |
| `project-row` | Title bar, sidebar | sidebar.js:projectHtml | generic (its data is in `sidebar`) |
| `project-menu` | Title bar, sidebar | sidebar.js:projectHtml | generic (its data is in `sidebar`) |
| `conversation-row` | Title bar, sidebar | sidebar.js:rowHtml, imageRowHtml | generic (its data is in `sidebar`) |
| `sidebar-footer` | Title bar, sidebar | sidebar.js:footHtml | generic (its data is in `sidebar`) |
| `update-card` | Title bar, sidebar | sidebar.js:updateCardHtml | generic (its data is in `sidebar`) |
| `select-bar` | Title bar, sidebar | sidebar.js:selectBarHtml | generic (its data is in `sidebar`) |
| `image-home` | Images | images.js | own data |
| `home` | Home, first run | chat.js:homeHtml; images.js | own data |
| `home-greeting` | Home, first run | chat.js:homeHtml; images.js | generic (its data is in `home`) |
| `suggestions` | Home, first run | images.js:renderFeed | generic (its data is in `image-home`) |
| `suggestion` | Home, first run | images.js:renderFeed | generic (its data is in `image-home`) |
| `first-run` | Home, first run | providers/onboard.js:cardHtml | own data |
| `first-run-tile` | Home, first run | providers/onboard.js:cardHtml; providers/page.js:emptyHtml | generic (its data is in `first-run`) |
| `onboarding-card` | Home, first run | providers/chatgpt.js:chatgptDetailHtml, maybeWelcome | own data |
| `earlier` | Home, first run | chat.js:syncEarlier; group-room.js:roomFeedHtml | generic |
| `projects-page` | Projects | projects-view.js:listModel | own data |
| `project-page` | Projects | projects-view.js:detailModel | own data |
| `project-card` | Projects | projects-view.js:listHtml | generic (its data is in `projects-page`) |
| `project-header` | Projects | projects-view.js:detailHtml | generic (its data is in `project-page`) |
| `project-chat-row` | Projects | projects-view.js:chatHtml | generic (its data is in `project-page`) |
| `groups-list` | Groups | groups-view.js:listModel | own data |
| `group-row` | Groups | groups-view.js:rowHtml | generic (its data is in `groups-list`) |
| `group-create` | Groups | groups-view.js:createModel | own data |
| `group-member` | Groups | groups-view.js:memberDialog | own data |
| `group-page` | Groups | groups-view.js:render | generic |
| `group-pick` | Groups | groups-view.js:pickHtml | own data |
| `group-step2` | Groups | groups-view.js:step2Html | own data |
| `room-header` | Groups | groups-view.js:headerModel | own data |
| `room-rail` | Groups | groups-view.js:railModel | own data |
| `feed-row` | Groups | group-room.js:meHtml, markHtml, dayHtml, noteHtml, roomFeedHtml | own data |
| `feed-working` | Groups | group-room.js:typingHtml | own data |
| `room-composer` | Groups | groups-view.js:composerHtml | CSS only: a `<form>`; the box is the `composer` part |
| `images-page` | Images | index.html; images.js | generic |
| `image-composer` | Images | images.js:composerModel | own data |
| `image-batch` | Images | images.js:batchNode | own data |
| `image-card` | Images | images.js; images-video.js | CSS only: a `<figure>`; its picture and buttons are in `image-batch` |
| `image-work` | Images | images-works.js:cellHtml | own data |
| `works-grid` | Images | images-works.js:drawWall | own data |
| `image-style` | Images | images.js:renderFeed | generic (its data is in `image-home`) |
| `works-bar` | Images | images-works.js:initWorks | own data |
| `image-menu` | Images | images.js:sizePopHtml | own data |
| `image-viewer` | Images | images-viewer.js:openViewer | own data |
| `docs-start` | Documents | docs-view.js:startHtml | own data |
| `docs-head` | Documents | docs-view.js:listHtml | own data |
| `docs-search` | Documents | docs-view.js:listHtml; docs/map.js | own data |
| `docs-rows` | Documents | docs-view.js:listHtml | own data |
| `docs-bar` | Documents | docs-view.js:mainHtml | own data |
| `docs-alert` | Documents | docs-view.js:drawState | own data |
| `docs-empty` | Documents | docs-view.js:mainHtml | own data |
| `docs-links` | Documents | docs-view.js:drawLinks | own data |
| `docs-side-tabs` | Documents | docs/side.js:createSide | own data |
| `docs-outline` | Documents | docs/side.js:createSide | own data |
| `docs-near` | Documents | docs/side.js:createSide | own data |
| `docs-map-foot` | Documents | docs/map.js:createMap | own data |
| `workbench` | Workbench | index.html; workbench.js | generic |
| `workbench-resize` | Workbench | workbench.js:resizeModel | own data |
| `workbench-header` | Workbench | workbench.js:headModel | own data |
| `workbench-tab` | Workbench | workbench.js:tabsHtml; docview.js:mountSheet | generic (its data is in `workbench-header`) |
| `tabs` | Workbench | workbench.js:headHtml; docview.js:mountSheet | generic (its data is in `workbench-header`) |
| `workbench-tool` | Workbench | workbench.js:headHtml; browser.js:mountBrowser | generic (its data is in `workbench-header`) |
| `file-header` | Workbench | workbench.js:ensureView | own data |
| `workbench-note` | Workbench | workbench.js:fileBodyHtml; docview.js | own data |
| `diff-view` | Workbench | workbench.js:diffBodyHtml | own data |
| `job-row` | Workbench | workbench.js:jobView | generic |
| `job-header` | Workbench | workbench.js:jobView | own data |
| `job-output` | Workbench | workbench.js:outputModel | own data |
| `browser-bar` | Workbench | browser.js:mountBrowser | own data |
| `browser-frame` | Workbench | browser.js:mountBrowser | CSS only: content |
| `document-bar` | Workbench | docview.js:mountPdf, mountSheet | own data |
| `quick-open` | Workbench | workbench.js:quickOpen | own data |
| `settings-dialog` | Settings, dialogs | settings.js:initSettings | own data |
| `settings-header` | Settings, dialogs | settings.js:initSettings | generic (its data is in `settings-dialog`) |
| `settings-nav` | Settings, dialogs | settings.js:initSettings | own data |
| `settings-nav-item` | Settings, dialogs | settings.js:navHtml | generic (its data is in `settings-nav`) |
| `settings-search` | Settings, dialogs | settings.js:navHtml | CSS only: a `<label>`; `settings-nav` searches |
| `settings-card` | Settings, dialogs | settings.js, features.js:featuresPageHtml, hosts-page.js | own data |
| `settings-row` | Settings, dialogs | settings.js:row, features.js:featuresPageHtml | own data |
| `about-hero` | Settings, dialogs | settings.js:aboutModel | own data |
| `provider-page` | Settings, dialogs | providers/page.js:providersPageHtml | generic |
| `provider-head` | Settings, dialogs | providers/page.js:headModel | own data |
| `provider-connection` | Settings, dialogs | providers/page.js:connectionModel | own data |
| `provider-alert` | Settings, dialogs | providers/page.js:alertModel | own data |
| `provider-models` | Settings, dialogs | providers/page.js:modelsModel | own data |
| `provider-advanced` | Settings, dialogs | providers/page.js:advancedModel | own data |
| `provider-row` | Settings, dialogs | providers/page.js, providers/chatgpt.js:subscriptionRowsHtml | own data |
| `connector-page` | Settings, dialogs | connectors-page.js:detailModel | own data |
| `connector-card` | Settings, dialogs | connectors-page.js:cardHtml | own data |
| `mcp-card` | Settings, dialogs | mcp-page.js:serverHtml | own data |
| `host-card` | Settings, dialogs | hosts-page.js:hostCardHtml | own data |
| `host-row` | Settings, dialogs | hosts-page.js:hostCardHtml | own data |
| `skill-roots` | Settings, dialogs | skills-page.js | own data |
| `skill-row` | Settings, dialogs | skills-page.js:rowHtml | own data |
| `theme-card` | Settings, dialogs | look-page.js:themeCard | own data |
| `policy-card` | Settings, dialogs | settings.js:generalHtml | own data |
| `form-dialog` | Settings, dialogs | form-modal.js:formModal | CSS only: a `<form>`; drawn by `form-layer` |
| `add-provider` | Settings, dialogs | providers/palette.js:paletteModel, form-data.js | own data |
| `provider-list-head` | Settings, dialogs | providers/page.js:listHtml | generic |
| `provider-search` | Settings, dialogs | providers/page.js:listHtml | generic |
| `provider-add` | Settings, dialogs | providers/page.js:listHtml | generic |
| `form-layer` | Settings, dialogs | form-data.js:formData | own data |
| `ssh-prompt` | Settings, dialogs | ssh-prompt.js:render | own data |
| `tooltip` | Settings, dialogs | tooltip.js:ensure | own data |
| `inspector` | Inspector | inspector.js:render | own data |
| `inspector-section` | Inspector | inspector.js (plan, usage, checkpoints) | generic |
| `group-meter` | Inspector | groups.js:meter | own data |
| `group-budget` | Inspector | groups.js:groupTabHtml | own data |
| `group-plan` | Inspector | groups.js:groupTabHtml | own data |
| `inspector-close` | Inspector | inspector.js:render | generic (its data is in `inspector`) |
| `group-tab-head` | Inspector | groups.js:groupTabHtml | own data |
| `group-tab-members` | Inspector | groups.js:groupTabHtml | own data |
| `group-tab-member` | Inspector | groups.js:groupTabHtml | CSS only: an `<li>`; in `group-tab-members` |
| `keep-menu` | Keep working | persist-rows.js:kwMenuHtml | own data |
| `room-menu` | Groups | groups-view.js:popHtml | own data |
| `keep-chip` | Keep working | keep-chip.js, groups-view.js:pillHtml | own data |
| `keep-popover` | Keep working | keep-chip.js:openKeepPop | own data |
| `jump` | Conversation, room | chat.js, groups-view.js:composerHtml | own data |
| `composer-box` | Composer | composer.js (also the box inside the `composer` part's place) | generic (its data is in `composer`) |
| `composer-meta` | Composer | composer.js | generic (its data is in `composer`) |
| `context-meter` | Composer | vial.js | own data |
| `mention-menu` | Composer | editor.js:renderSlash (`/`, `$`, `@`) | own data |
| `composer-menu` | Composer | composer.js (folder, host and branch pop-overs) | generic |
| `message-actions` | Conversation | chat.js | own data |
| `message-edit` | Conversation | chat.js | generic |
| `agent-row` | Conversation | agents.js:agentHtml | own data |
| `agent-group` | Conversation | agents.js:agentsHtml | own data |
| `handoff-row` | Conversation | groups.js:rowHtml | own data |
| `switch` | Primitives | settings.js, mcp-page.js, connectors-page.js:toolsHtml | generic |
| `icon-button` | Primitives | form-modal.js:formHead, app.js:renderTitlebar, providers/page.js, … | generic |
| `button` | Primitives | dialogs.js, settings and providers pages, … | generic |
| `checkbox` | Primitives | groups-view.js (member form), providers/page.js | generic |
| `radio` | Primitives | groups-view.js forms, providers/palette.js | generic |
| `slider` | Primitives | images.js (length), group-icon.js (zoom) | generic |
| `text-area` | Primitives | hosts-page.js:openRules, mcp-page.js, projects-view.js, groups-view.js | generic |
| `text-field` | Primitives | settings, providers, projects, groups forms; search fields | generic |
| `badge` | Primitives | providers/page.js:headHtml, approval.js:hostBadge, workbench.js:fileHeadHtml, projects-view.js | own data |
| `chip` | Primitives | composer.js (model, branch, host chips), app.js:renderTitlebar | generic |
| `card` | Primitives | providers/page.js:connectionHtml, projects-view.js:detailHtml, connectors-page.js | generic |
| `notice` | Primitives | chat.js:noticeHtml, providers/chatgpt.js:errorHtml, hosts-page.js:errHtml, docview.js:noteHtml | generic |
| `empty-state` | Primitives | workbench.js:emptyHtml, providers/page.js:emptyHtml, projects-view.js, sidebar.js, background.js | generic |
| `progress` | Primitives | sidebar.js:updateCardHtml, browser.js, groups.js:meter | generic |
| `spinner` | Primitives | `.pr-spin`, everywhere | generic |
| `avatar` | Primitives | groups-view.js:panelHtml, memberDialog; providers logos | generic |
| `kbd` | Primitives | sidebar.js:navHtml, approval.js:boxHtml | generic |
| `list-row` | Primitives | workbench.js:quickOpen, search.js:rowHtml, settings.js:agentsCardHtml, providers/page.js:modelRow | generic |
| `page-heading` | Settings, dialogs | hosts-page.js, mcp-page.js, skills-page.js, connectors-page.js | own data |
| `list-label` | Settings, dialogs | look-page.js, providers/page.js, skills-page.js, themes-page.js | own data |
| `page-note` | Settings, dialogs | prompts.js, settings.js, themes-page.js | own data |
| `section-header` | Primitives | sidebar.js, hosts-page.js, connectors-page.js, groups-view.js, projects-view.js | generic |
| `code-block` | Primitives | markdown.js:codeCard | generic |
| `table` | Primitives | tables.js:decorateTables | generic |
| `reasoning` | Conversation | chat.js:reasoningProps | own data (part, no `data-ui`) |
| `tool` | Conversation | chat.js:toolProps | own data (part, no `data-ui`) |
| `checkpoint` | Conversation | chat.js:checkpointProps | own data (part, no `data-ui`) |
| `replyStats` | Conversation | chat.js, reply-stats.js:replyStatsProps | own data (part, no `data-ui`) |
| `versions` | Conversation | chat.js, regen.js:versionsProps | own data (part, no `data-ui`) |
| `runStatus` | Conversation | chat.js | own data (part, no `data-ui`) |
| `steps` | Conversation | chat.js | own data (part, no `data-ui`) |
| `plan` | Composer dock | chat.js | own data (part, no `data-ui`) |
| `approval` | Composer dock | approval.js | own data (part, no `data-ui`) |
| `askCard` | Conversation | ask-card.js | own data (part, no `data-ui`) |
| `askAnswered` | Conversation | ask-card.js | own data (part, no `data-ui`) |
| `request` | Conversation, room | persist-rows.js, groups.js | own data (part, no `data-ui`) |
| `webSources` | Conversation | tools.js | own data (part, no `data-ui`) |
| `changes` | Conversation | changes.js | own data (part, no `data-ui`) |
| `rowHead` | Conversation | agents.js:headSlot, groups.js | own data (part, no `data-ui`) |
| `keepLine` | Keep working | persist-rows.js | own data (part, no `data-ui`) |
| `keepBlocker` | Keep working | persist-rows.js | own data (part, no `data-ui`) |
| `keepAway` | Keep working | persist-rows.js | own data (part, no `data-ui`) |
| `keepRow` | Keep working | persist-rows.js | own data (part, no `data-ui`) |
| `planHistory` | Inspector | inspector.js | own data (part, no `data-ui`) |
| `checkpoints` | Inspector | inspector.js | own data (part, no `data-ui`) |
| `backgroundJobs` | Inspector | background.js | own data (part, no `data-ui`) |
| `modeSwitch` | Composer | composer.js | own data (part, no `data-ui`) |
| `effort` | Composer | effort.js | own data (part, no `data-ui`) |
| `contextUsage` | Composer | vial.js | own data (part, no `data-ui`) |
| `modelMenu` | Composer | picker.js | own data (part, no `data-ui`) |
| `modelPicker` | Composer | picker.js | own data (part, no `data-ui`) |
| `plusMenu` | Composer | plus-menu.js | own data (part, no `data-ui`) |
| `attachment` | Composer, messages | part-controls.js:partChips | own data (part, no `data-ui`) |
| `lightbox` | Messages | attachments.js | own data (part, no `data-ui`) |
| `menu` | Everywhere (right-click, share and export, permission mode) | contextmenu.js | own data (part, no `data-ui`) |
| `dialog` | Everywhere | dialogs.js | own data (part, no `data-ui`) |
| `toasts` | Everywhere | dialogs.js | own data (part, no `data-ui`) |
| `search` | ⌘K | search.js | own data (part, no `data-ui`) |
| `select` | Settings controls | part-controls.js | own data (part, no `data-ui`) |
| `segmented` | Settings controls | part-controls.js | own data (part, no `data-ui`) |
| `number` | Settings controls | part-controls.js | own data (part, no `data-ui`) |
| `icon` | Line icons, everywhere | icons.js:icon | `markup(who)` instead of `draw`: `name` `size` `cls` (part, no `data-ui`) |
| `logo` | Makers' and providers' logos, everywhere | icons.js:modelLogo | `markup(who)` instead of `draw`: `kind` `names` `size` (part, no `data-ui`) |
| `selection` | Over words selected in a reply | quote.js | own data (part, no `data-ui`) |
| `press` | Buttons and links of Settings and Groups | part-controls.js | own data (part, no `data-ui`) |
| `toggle` | Settings controls (switches) | part-controls.js | own data (part, no `data-ui`) |
| `message` | Conversation | chat.js:messageProps | own data (part, no `data-ui`) |
| `reply` | Conversation | chat.js (a whole turn) | own data (part, no `data-ui`) |
| `composer` | Composer, group room | composer.js, groups-view.js | own data (part, no `data-ui`) |
| `codeBlock` | Markdown | markdown.js | own data (part, no `data-ui`) |
| `usagePanel` | Inspector | inspector.js | own data (part, no `data-ui`) |
| `inspectorTabs` | Inspector | inspector.js | own data (part, no `data-ui`) |
| `emptyState` | Inspector, background | inspector.js, background.js | own data (part, no `data-ui`) |
| `verification` | Keep working | persist-rows.js | own data (part, no `data-ui`) |
| `swatches` | Settings, appearance | look-page.js | own data (part, no `data-ui`) |

## Without a name

The find highlight a search result leaves is not an element (there is no find
bar). Approvals and confirmations take no parts inside them.

## Not places

Terminal and job output, web pages in the browser, documents, videos and the
mascot are content: a theme reaches their frames (`job-output`, `browser-frame`,
`document-bar`), not what is in them. Approvals and confirmations take no parts
inside them; an SSH prompt may be framed, with all of Prism's words shown.

## What is promised

From Prism 0.4 on, inside a major version:

- **Names** in the table above keep meaning the same place. A new version may add
  names. One may stop being drawn when the feature itself goes.
- **Common props and actions** of a place (README, "Drawing one") stay.
- **The props listed below** stay, with their meaning, as do their actions. A new
  version may add props, and values to a list such as `status`; draw what you
  don't know as something neutral. A prop that isn't listed here (inside a
  list's entries, say) is documented in the README and may still change in a
  minor version, with a note in the release.
- **Not promised:** class names, the DOM inside a place, variables other than the
  ones a `theme.json` colour sets, and what Prism's own drawing looks like.

`node scripts/theme-hooks.mjs` fails when a listed prop is no longer in the file
that makes it.

| Name | Made in (app/ui/js) | Stable props |
| --- | --- | --- |
| `sidebar` | sidebar.js | `collapsed` `title` `mark` `query` `newChat` `places` `settings` `pinned` `projects` `chats` `images` `works` `select` `update` `empty` `labels` |
| `title-bar` | app.js | `collapsed` `toggleSidebar` `search` `workbench` `inspector` `project` `title` `conversationId` `running` `pills` `panels` `cost` |
| `home` | chat.js | `greeting` `sub` `mark` `firstRun` |
| `first-run` | providers/onboard.js | `title` `sub` `presets` `selfLabel` `servers` `moreServers` `more` `moreKbd` |
| `projects-page` | projects-view.js | `title` `search` `sort` `projects` `recent` `empty` `noMatch` `labels` |
| `project-page` | projects-view.js | `id` `title` `description` `path` `tip` `branch` `pinned` `instructions` `active` `chats` `preview` `showAll` `hosts` `labels` |
| `groups-list` | groups-view.js | `title` `groups` `pauseAll` `labels` |
| `group-create` | groups-view.js | `step` `steps` `current` `title` `sub` `groupName` `description` `folder` `from` `error` `cancel` `next` `busy` |
| `group-member` | groups-view.js | `title` `intro` `seed` `member` `color` `roles` `position` `kind` `model` `perm` `persona` `lead` `leadNote` `error` `busy` `remove` `cancel` `close` `save` |
| `room-header` | groups-view.js | `title` `sub` `live` `avatar` `members` `keep` `panelOpen` `canExport` `labels` |
| `room-rail` | groups-view.js | `title` `description` `avatar` `hasIcon` `peek` `canAdd` `members` `settings` `labels` |
| `image-composer` | images.js | `mode` `modes` `prompt` `placeholder` `busy` `canSend` `models` `options` `seed` `negative` `sound` `refs` `canAddRef` `problem` `labels` |
| `image-viewer` | images-viewer.js | `src` `prompt` `meta` `video` `index` `total` `buttons` `labels` |
| `image-batch` | theme-hooks.js | `id` `prompt` `meta` `facts` `model` `refs` `pending` `error` `cards` |
| `image-work` | theme-hooks.js | `gen` `path` `src` `prompt` `starred` `picking` `selected` `mark` `video` |
| `works-bar` | theme-hooks.js | `picking` `count` `shows` `query` |
| `works-grid` | images-works.js | `note` `picking` `days` `labels` |
| `image-menu` | theme-hooks.js | `title` `sections` `notes` `groups` |
| `image-home` | theme-hooks.js | `heading` `sub` `styles` `ideas` |
| `workbench-header` | workbench.js | `tabs` `maximized` `labels` |
| `file-header` | workbench.js | `kind` `path` `parts` `dirty` `readonly` `markdown` `added` `removed` `canSave` `canOpen` `canReload` `labels` |
| `diff-view` | workbench.js | `path` `added` `removed` `edits` |
| `job-header` | workbench.js | `command` `cwd` `status` `text` `tone` `url` `stopping` `follow` `labels` |
| `quick-open` | workbench.js | `query` `root` `placeholder` `rows` `loading` `empty` `labels` |
| `browser-bar` | browser.js | `url` `loading` `labels` |
| `document-bar` | theme-hooks.js | `kind` `page` `pages` `zoom` `ref` `cell` |
| `inspector` | inspector.js | `value` `tabs` `closeLabel` |
| `group-tab-head` | theme-hooks.js | `heading` `desc` `paused` `why` |
| `group-tab-members` | theme-hooks.js | `heading` `members` |
| `group-meter` | theme-hooks.js | `heading` `amount` `at` `warn` |
| `group-budget` | theme-hooks.js | `heading` `run` `meters` |
| `group-plan` | theme-hooks.js | `heading` `revision` `empty` |
| `agent-row` | agents.js | `id` `status` `word` `title` `type` `tags` `now` `badge` `added` `removed` `time` `tip` `open` `prompt` `model` `readOnly` `report` `labels` |
| `agent-group` | agents.js | `id` `status` `title` `state` `total` `running` `failed` `done` `time` `open` |
| `handoff-row` | groups.js | `id` `member` `status` `word` `who` `tags` `now` `time` `tip` `open` `brief` `images` `labels` |
| `keep-chip` | keep-chip.js | `kind` `label` `done` `limits` `open` `offLabel` `tip` `state` `text` `icon` |
| `keep-popover` | keep-chip.js | `label` `value` `placeholder` `rows` `notes` `hint` `editLabel` `offLabel` |
| `keep-menu` | theme-hooks.js | `title` `revised` `checks` `choices` |
| `room-menu` | theme-hooks.js | `label` `foot` `entries` |
| `mention-menu` | theme-hooks.js | `title` `rows` |
| `message-actions` | theme-hooks.js | `side` `version` `note` `zh` |
| `context-meter` | vial.js | `used` `limit` `percent` `warn` `label` |
| `jump` | theme-hooks.js | `shown` `count` |
| `tooltip` | tooltip.js | `shown` `title` `desc` `rows` `side` `box` |
| `about-hero` | settings.js | `app` `tagline` `logo` `version` `status` `update` `releases` |
| `settings-nav` | settings.js | `query` `groups` `empty` `links` `labels` |
| `settings-dialog` | settings.js | `title` `open` `tab` `tabLabel` `closeLabel` `clearLabel` `nav` |
| `settings-card` | theme-hooks.js | `id` `label` `sub` `icon` `hit` |
| `settings-row` | theme-hooks.js | `label` `desc` `hidden` `icon` `plain` |
| `page-heading` | theme-hooks.js | `heading` `desc` `page` `plain` |
| `list-label` | theme-hooks.js | `heading` `sub` `icon` |
| `page-note` | theme-hooks.js | `words` `plain` |
| `notice` | theme-hooks.js | `level` `title` `lines` `rich` |
| `provider-head` | providers/page.js | `pid` `name` `logo` `tone` `status` `bits` `badges` `model` `checking` |
| `provider-connection` | providers/page.js | `pid` `self` `location` `host` `url` `urlError` `warnings` `key` `format` `baseUrl` `variant` `endpoint` |
| `provider-alert` | providers/page.js | `pid` `code` `title` `hint` `link` `detail` |
| `provider-models` | providers/page.js | `pid` `filter` `query` `check` `columns` `groups` `empty` `showAll` `preview` `low` |
| `provider-advanced` | providers/page.js | `pid` `open` `display` `headers` `webTools` `env` `overrides` `remove` |
| `provider-row` | theme-hooks.js | `heading` `line` `tone` `busy` `logo` |
| `connector-page` | connectors-page.js | `logo` `heading` `desc` `back` `disconnect` `on` `useLabel` `access` `paused` `sections` |
| `connector-card` | theme-hooks.js | `heading` `state` `at` `busy` `logo` |
| `mcp-card` | theme-hooks.js | `heading` `state` `target` `about` `tone` `busy` `mark` |
| `host-card` | theme-hooks.js | `heading` `state` `target` `about` `tone` `busy` `mark` |
| `host-row` | theme-hooks.js | `offer` `heading` `line` `notes` `mono` `mark` |
| `skill-row` | theme-hooks.js | `heading` `desc` |
| `theme-card` | theme-hooks.js | `heading` `page` `colours` |
| `policy-card` | theme-hooks.js | `heading` `desc` `tone` |
| `onboarding-card` | theme-hooks.js | `heading` `body` `sub` `points` `fine` `account` `mark` |
| `ssh-prompt` | theme-hooks.js | `kind` |
| `group-pick` | theme-hooks.js | `heading` `sub` |
| `job-output` | workbench.js | `text` `skipped` `running` `exitCode` `command` `follow` |
| `workbench-resize` | workbench.js | `width` `min` `max` `rest` `label` |
| `group-step2` | theme-hooks.js | `step` `steps` `current` `heading` `sub` |
| `feed-row` | theme-hooks.js | `kind` `first` `who` `color` `author` `role` `to` `time` `body` `level` |
| `feed-working` | theme-hooks.js | `members` `more` `words` `elapsed` `waiting` |
| `workbench-note` | theme-hooks.js | `words` `busy` `bad` |
| `badge` | theme-hooks.js | `tone` |
| `skill-roots` | theme-hooks.js | `title` `open` `roots` `desc` |
| `add-provider` | providers/palette.js | `step` `query` `items` `loading` `empty` `title` `placeholder` `close` `keys` |
| `form-layer` | form-data.js | `title` `closeLabel` `wide` `blocks` `error` `footnote` `footer` `stamp` `caret` `turn` |
