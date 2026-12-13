# MuseKnock LINE fork

Read musenock-line-architecture-spec.md in full before writing any code.
Fork MuseKnock as the base. Do not rewrite upstream modules listed as "reuse".
Implement only the modules, routes, tools and data model defined in this spec,
in the phase order of section 14. After each phase, run the matching checks
in section 15.2 and report which items pass.

- Work branches: branch off `main` for each change (e.g. `line-status-menu-location`); merge back via PR. Remotes: `origin` = fork (michliu/MuseKnock), `upstream` = Code-Hex/MuseKnock.
- Muse protocol reference: ../sdk-ref (facebookincubator/muse-gadget-sdk), esp. linux/src/musegadget/link_client.py and muse_turn.py.
- Checks: `npm run check` and `npm test` must stay green.
