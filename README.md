# Job Application Agent

Chrome extension that fills out job applications on any HR site. A local Node process (the bridge) connects it to Claude Code on your own subscription. No API key. Only you can submit.

**Status:** page reading and filling (`extension/content.js`) done. Panel and bridge next.

Tests: `npm test` (needs Chrome).

```
Side panel  ⇄  WebSocket 127.0.0.1:8787  ⇄  Bridge (Node)  ⇄  Claude Code
    ⇅
Content script on the page
```

## Docs

- [REQUIREMENTS.md](REQUIREMENTS.md): what it must do, scope, done criteria
- [SPEC.md](SPEC.md): how it's built
- [mock-popup.html](mock-popup.html): clickable side panel mock, open in a browser

## Running (once built)

1. Log in to Claude Code
2. `npm install`, then `npm start`
3. Chrome → `chrome://extensions` → Developer mode → Load unpacked → `extension/`
4. Add your resume and other info in the Knowledge tab, or drop files into `knowledge/`
